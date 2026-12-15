import XCTest
import SharedProtocol
@testable import MyApp

/// A sink that records what the connection tells it.
@MainActor
private final class RecordingSink: HostEventSink {
    var resets = 0, errors: [String?] = [], clears = 0, events = 0
    func handle(_ event: HostEvent) { events += 1 }
    func handleChatError(commandId: String?) { errors.append(commandId) }
    func clearPendingPrompts() { clears += 1 }
    func resetForNewDevice() { resets += 1 }
}

@MainActor
final class AppWiringTests: XCTestCase {
    func testConnectionRoutesToEverySink() {
        let connection = ConnectionService()
        let a = RecordingSink(), b = RecordingSink()
        connection.registerSink(a); connection.registerSink(b)
        connection.resetStoresForNewDevice()
        XCTAssertEqual(a.resets, 1); XCTAssertEqual(b.resets, 1)
        connection.disconnect()
        XCTAssertEqual(a.errors.count, 1); XCTAssertNil(a.errors[0] ?? nil, "a dropped connection ends every turn")
        XCTAssertEqual(b.errors.count, 1)
    }

    func testReleasedSinksAreDropped() {
        let connection = ConnectionService()
        var kept: RecordingSink? = RecordingSink()
        connection.registerSink(kept!)
        let live = RecordingSink()
        connection.registerSink(live)
        kept = nil
        connection.resetStoresForNewDevice() // must not crash on the released sink
        XCTAssertEqual(live.resets, 1)
    }

    func testAppModelWiresBothChatsToTheConnection() {
        let model = AppModel()
        model.llmIdeStore.llmIdeMessages = [ChatMessage(role: .user, text: "ask")]
        model.executeStore.llmIdeMessages = [ChatMessage(role: .user, text: "run")]
        model.duetStore.llmIdeMessages = [ChatMessage(role: .user, text: "brief")]
        model.connection.resetStoresForNewDevice()
        XCTAssertTrue(model.llmIdeStore.llmIdeMessages.isEmpty, "the Ask chat is registered as a sink")
        XCTAssertTrue(model.executeStore.llmIdeMessages.isEmpty, "the Execute chat is registered as a sink")
        XCTAssertTrue(model.duetStore.llmIdeMessages.isEmpty, "the Duet chat is registered as a sink")
        XCTAssertEqual(model.executeStore.surface, "execute")
        XCTAssertEqual(model.duetStore.surface, "duet")
        XCTAssertEqual(model.llmIdeStore.surface, "ask")
    }

    func testStoreContextReportsOfflineByDefault() async {
        let connection = ConnectionService()
        XCTAssertFalse(connection.isConnected)
        let project = await connection.scopedProjectId()
        XCTAssertNil(project, "no picker, no project")
    }

    // MARK: — Two pairings (desktop + Talk server, ADR 0024)

    /// A throwaway UserDefaults suite, removed after the test.
    private func makeSuite() -> UserDefaults {
        let name = "AppWiringTests.\(UUID().uuidString)"
        addTeardownBlock { UserDefaults.standard.removePersistentDomain(forName: name) }
        return UserDefaults(suiteName: name)!
    }

    /// The suite's keys that start with `prefix` (the suite also sees global keys, so filter).
    private func keys(_ suite: UserDefaults, prefix: String) -> Set<String> {
        Set(suite.dictionaryRepresentation().keys.filter { $0.hasPrefix(prefix) })
    }

    func testDesktopStoreKeysAreUnchanged() {
        let suite = makeSuite()
        suite.set(["10.0.0.5", "10.0.0.6"], forKey: "agent_ips")
        suite.set("Dinesh's Mac", forKey: "agent_device_name")
        suite.set(3006, forKey: "agent_port")   // retired v2 key: removed on init
        let store = ConnectionStore(defaults: suite)
        XCTAssertEqual(store.deviceAddresses, ["10.0.0.5", "10.0.0.6"], "read from agent_ips")
        XCTAssertEqual(store.deviceName, "Dinesh's Mac", "read from agent_device_name")
        XCTAssertNil(suite.object(forKey: "agent_port"), "retired key removed")
        store.updateDeviceName("Studio")
        XCTAssertEqual(suite.string(forKey: "agent_device_name"), "Studio", "written to agent_device_name")
        XCTAssertEqual(keys(suite, prefix: "agent_"), ["agent_ips", "agent_device_name"])
    }

    func testSourceRefreshKeepsTheSignInOnlyForTransientErrors() {
        XCTAssertTrue(SourceReadStore.isTransient(SourceOAuthError.unreachable), "no connection: keep the sign-in")
        XCTAssertTrue(SourceReadStore.isTransient(SourceOAuthError.providerError), "429/5xx: keep the sign-in")
        XCTAssertFalse(SourceReadStore.isTransient(SourceOAuthError.grantExpired), "invalid_grant ends it")
        XCTAssertFalse(SourceReadStore.isTransient(SourceOAuthError.clientRefused))
        XCTAssertFalse(SourceReadStore.isTransient(SourceOAuthError.badTokenResponse))
    }

    func testRefreshAddressesLearnsTheHostsCurrentList() {
        let suite = makeSuite()
        suite.set(["192.168.0.64"], forKey: "agent_ips")
        let store = ConnectionStore(defaults: suite)
        store.refreshAddresses(connected: "192.168.0.64", reported: [])
        XCTAssertEqual(store.deviceAddresses, ["192.168.0.64"], "an empty answer (hub, older host) changes nothing")
        store.refreshAddresses(connected: "192.168.0.64", reported: ["100.101.102.103", "192.168.0.64", "8.8.8.8"])
        XCTAssertEqual(store.deviceAddresses, ["192.168.0.64", "100.101.102.103"], "connected leads; public dropped")
        XCTAssertEqual(ConnectionStore(defaults: suite).deviceAddresses, ["192.168.0.64", "100.101.102.103"], "persisted")
        store.refreshAddresses(connected: "100.101.102.103", reported: ["100.101.102.103", "10.0.0.7"])
        XCTAssertEqual(store.deviceAddresses, ["100.101.102.103", "10.0.0.7"], "a stale Wi-Fi address is replaced")
    }

    func testDesktopStoreMigratesLegacySingleAddress() {
        let suite = makeSuite()
        suite.set("192.168.1.9", forKey: "agent_ip")
        let store = ConnectionStore(defaults: suite)
        XCTAssertEqual(store.deviceAddresses, ["192.168.1.9"], "agent_ip becomes a one-element list")
    }

    func testTalkStoreWritesOnlyTalkKeys() {
        let suite = makeSuite()
        // A unique prefix: the empty-PIN save deletes the Keychain item under this prefix, which must never be the real talk_ one.
        let prefix = "talk_test_\(UUID().uuidString.prefix(8))_"
        let store = ConnectionStore(keyPrefix: prefix, defaults: suite)
        defer { store.clear() }
        store.updateDeviceName("Talk Box")
        store.save(ip: "100.64.0.2", pin: "", source: .typedPin)   // empty PIN: no Keychain write
        XCTAssertEqual(keys(suite, prefix: prefix), [prefix + "agent_ips", prefix + "agent_ip", prefix + "agent_device_name"])
        XCTAssertTrue(keys(suite, prefix: "agent_").isEmpty, "no desktop key is touched")
        let reloaded = ConnectionStore(keyPrefix: prefix, defaults: suite)
        XCTAssertEqual(reloaded.deviceAddresses, ["100.64.0.2"])
        XCTAssertEqual(reloaded.deviceName, "Talk Box")
    }

    /// Skips the test when the Keychain does not keep a value (the unsigned Simulator test host refuses writes).
    /// Writes one throwaway item under a unique prefix, reads it back through a fresh store, and cleans it up.
    private func requireKeychain() throws {
        let suite = makeSuite()
        let prefix = "probe_\(UUID().uuidString.prefix(8))_"
        let writer = ConnectionStore(keyPrefix: prefix, defaults: suite)
        defer { writer.clear() }
        writer.save(ip: "100.64.0.9", pin: "424242", source: .typedPin)
        guard ConnectionStore(keyPrefix: prefix, defaults: suite).devicePIN == "424242" else {
            throw XCTSkip("Keychain not writable in this test host (unsigned build)")
        }
    }

    func testClearingOneStoreLeavesTheOtherIntact() throws {
        try requireKeychain()
        let suite = makeSuite()
        let a = ConnectionStore(keyPrefix: "wiretest_a_", defaults: suite)
        let b = ConnectionStore(keyPrefix: "wiretest_b_", defaults: suite)
        defer { a.clear(); b.clear() }
        a.save(ip: "100.64.0.2", pin: "111111", source: .typedPin)
        b.save(ip: "100.64.0.3", pin: "222222", source: .typedPin)
        a.clearCredentials()
        XCTAssertEqual(a.devicePIN, "")
        XCTAssertEqual(b.devicePIN, "222222")
        XCTAssertEqual(ConnectionStore(keyPrefix: "wiretest_b_", defaults: suite).devicePIN, "222222",
                       "b's Keychain item survives a's clear")
        let reloadedA = ConnectionStore(keyPrefix: "wiretest_a_", defaults: suite)
        XCTAssertEqual(reloadedA.devicePIN, "", "a's PIN is gone from the Keychain")
        XCTAssertEqual(reloadedA.deviceIP, "100.64.0.2", "clearCredentials keeps the address")
    }

    /// One QR scan pairs both connections: a finished pairing fills an empty store or refreshes the same desktop's,
    /// never another desktop's.
    func testAdoptPairingFillsAnEmptyStoreAndRefreshesTheSameDesktopOnly() throws {
        try requireKeychain()
        let suite = makeSuite()
        let tag = UUID().uuidString.prefix(8)
        let source = ConnectionStore(keyPrefix: "adopt_src_\(tag)_", defaults: suite)
        let target = ConnectionStore(keyPrefix: "adopt_dst_\(tag)_", defaults: suite)
        defer { source.clear(); target.clear() }
        let fp = "sha256:" + String(repeating: "A", count: 43)

        XCTAssertFalse(target.adoptPairing(from: source), "nothing to copy before the source is paired")
        source.save(ip: "192.168.0.64", pin: "123456", hostApiOffer: HostApiPairingOffer(port: 3016, fingerprint: fp),
                    source: .qrScan, addresses: ["192.168.0.64", "100.101.102.103"])
        XCTAssertFalse(target.adoptPairing(from: source), "a PIN not yet exchanged for a token is not copied")
        XCTAssertTrue(source.saveHostApiToken("device-token-1"))
        source.updateDeviceName("Studio")

        XCTAssertTrue(target.adoptPairing(from: source))
        XCTAssertEqual(target.hostApiToken, "device-token-1")
        XCTAssertEqual(target.deviceAddresses, ["192.168.0.64", "100.101.102.103"])
        XCTAssertEqual(target.hostApiEndpoint, source.hostApiEndpoint, "same pinned endpoint")
        XCTAssertEqual(target.deviceName, "Studio")
        XCTAssertEqual(target.devicePIN, "")
        let reloaded = ConnectionStore(keyPrefix: "adopt_dst_\(tag)_", defaults: suite)
        XCTAssertEqual(reloaded.hostApiToken, "device-token-1", "persisted in the target's own Keychain items")

        XCTAssertFalse(target.adoptPairing(from: source), "the same token again changes nothing")
        // A re-scan of the same desktop (after a revoke or the 90-day expiry) replaces the stale token in both stores.
        XCTAssertTrue(source.saveHostApiToken("device-token-2"))
        XCTAssertTrue(target.adoptPairing(from: source))
        XCTAssertEqual(target.hostApiToken, "device-token-2")

        // A store paired with ANOTHER desktop (different certificate pin) is never overwritten.
        let other = ConnectionStore(keyPrefix: "adopt_oth_\(tag)_", defaults: suite)
        defer { other.clear() }
        let otherFp = "sha256:" + String(repeating: "B", count: 43)
        other.save(ip: "10.0.0.9", pin: "654321", hostApiOffer: HostApiPairingOffer(port: 3016, fingerprint: otherFp),
                   source: .qrScan, addresses: ["10.0.0.9"])
        XCTAssertTrue(other.saveHostApiToken("other-desktop-token"))
        XCTAssertFalse(other.adoptPairing(from: source), "a different desktop's pairing is kept")
        XCTAssertEqual(other.hostApiToken, "other-desktop-token")
    }

    func testAppModelExposesTwoDistinctPairings() async {
        let model = AppModel()
        XCTAssertFalse(model.talkConnectionStore === model.connectionStore)
        XCTAssertFalse(model.talkConnection === model.connection)
        XCTAssertTrue(model.talkConnection.connectionStore === model.talkConnectionStore)
        XCTAssertNil(model.talkConnection.projectsStore, "the Talk connection has no projects store, so it never sends a project id")
    }

    /// The Keychain item names are the on-device contract: renaming one orphans a paired phone's secrets.
    /// Builds the query dictionaries only; never touches the Keychain.
    func testKeychainNamesAreUnchanged() {
        let expected: [(CredentialKeychain.Account, String)] = [
            (.pin, "saved-mac"), (.legacyV2Token, "device-token"),
            (.hostApiToken, "host-api-token"), (.hostApiPin, "host-api-pin"),
        ]
        for (account, name) in expected {
            let desktop = CredentialKeychain(prefix: "").baseQuery(account)
            XCTAssertEqual(desktop[kSecAttrService as String] as? String, "com.llmide.device-pin")
            XCTAssertEqual(desktop[kSecAttrAccount as String] as? String, name)
            let talk = CredentialKeychain(prefix: "talk_").baseQuery(account)
            XCTAssertEqual(talk[kSecAttrService as String] as? String, "com.llmide.device-pin")
            XCTAssertEqual(talk[kSecAttrAccount as String] as? String, "talk_" + name)
        }
    }
}
