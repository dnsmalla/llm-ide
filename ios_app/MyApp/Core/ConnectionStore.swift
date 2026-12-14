import Foundation
import Security
import SharedProtocol

/// Persists one paired host. The address, v1 port and host name live in UserDefaults; the secrets —
/// the PIN while pairing, then the device token the host issues for it, and the host's certificate pin —
/// live in the Keychain.
///
/// Credential lifecycle: the user scans the desktop's pairing QR → `save(ip:pin:hostApiOffer:source:)`
/// stores the address, PIN and certificate pin → `host.auth.pair` returns a token → `saveHostApiToken`
/// stores it and drops the PIN, which the host rotated. From then on the phone reconnects with the token
/// alone. `clearCredentials` (removed on the host) returns the phone to the pairing screen.
///
/// `keyPrefix` namespaces every UserDefaults key and Keychain account this store touches, so a second
/// pairing (the Talk server) lives beside the desktop's. The default `""` is the desktop's own keys, byte for
/// byte what existing installs already store; only that prefix runs the legacy migrations.
@MainActor
final class ConnectionStore: ObservableObject {
    private let defaults: UserDefaults
    private let keyPrefix: String
    private let keychain: CredentialKeychain

    /// Every address the desktop's QR listed, in preference order (the one that last worked first). Never holds
    /// duplicates; empty until paired.
    @Published private(set) var deviceAddresses: [String]
    /// The preferred address (first of `deviceAddresses`); what the UI shows and a single dial uses.
    var deviceIP: String { deviceAddresses.first ?? "" }
    @Published var devicePIN: String
    /// Host API v1 device token (spec "Security": in Keychain on iOS). Empty until paired.
    @Published private(set) var hostApiToken: String
    /// The host's certificate fingerprint learned from the pairing QR, Keychain-held next to the token, and
    /// its TLS port (UserDefaults). Empty/0 until a QR pairing.
    private(set) var hostApiPin: String
    private(set) var hostApiPort: Int
    /// When this phone received its Host API token (ms), for the C5 90-day client check. 0 = unknown (a pairing
    /// from before the field existed); the host still enforces the lifetime, so old pairings keep working.
    private(set) var hostApiPairedAt: Int
    /// Friendly host name from `host.hello` (e.g. "Dinesh's MacBook").
    @Published private(set) var deviceName: String = ""

    /// Either credential lets the phone connect: a token after pairing, or a
    /// PIN the user just entered and has not yet exchanged.
    var hasDevice: Bool { !deviceIP.isEmpty && (!hostApiToken.isEmpty || !devicePIN.isEmpty) }

    /// C5: the saved token is past the shared 90-day device lifetime, so the phone can show the re-pair path
    /// before dialling. Unknown pairing time (0) is left to the host, which checks `paired_at` on every frame.
    var hostApiTokenExpired: Bool {
        !hostApiToken.isEmpty && hostApiPairedAt > 0
            && SyncPolicy.deviceTokenState(pairedAt: hostApiPairedAt, nowMs: Int(Date().timeIntervalSince1970 * 1000)) == .expired
    }

    /// Title for the paired home screen — prefers the host name over raw IP.
    var displayName: String { deviceName.isEmpty ? deviceIP : deviceName }

    init(keyPrefix: String = "", defaults: UserDefaults = .standard) {
        self.keyPrefix = keyPrefix
        self.defaults = defaults
        let keychain = CredentialKeychain(prefix: keyPrefix)
        self.keychain = keychain
        let key = { (name: String) in keyPrefix + name }
        // Only the desktop's keys have legacy data to migrate; a new prefix starts empty.
        let isDesktop = keyPrefix.isEmpty
        // Migration: builds before multi-address stored one `agent_ip`; it becomes a one-element list.
        let storedList = defaults.stringArray(forKey: key("agent_ips")) ?? []
        let legacyIP = isDesktop ? (defaults.string(forKey: "agent_ip") ?? "") : ""
        deviceAddresses = !storedList.isEmpty ? storedList : (legacyIP.isEmpty ? [] : [legacyIP])
        deviceName = defaults.string(forKey: key("agent_device_name")) ?? ""
        if isDesktop {
            // Leftovers of the retired MobileProtocol v2 Mac link: its port, device id and token.
            defaults.removeObject(forKey: "agent_port")
            defaults.removeObject(forKey: "agent_device_id")
            defaults.removeObject(forKey: "agent_pin")
            keychain.delete(account: .legacyV2Token)
        }
        devicePIN   = keychain.load(account: .pin) ?? ""
        hostApiToken = keychain.load(account: .hostApiToken) ?? ""
        hostApiPin = keychain.load(account: .hostApiPin) ?? ""
        hostApiPort = defaults.integer(forKey: key("agent_h1port"))
        hostApiPairedAt = defaults.integer(forKey: key("agent_h1paired_at"))
    }

    /// A fresh PIN means a fresh pairing: any token from a previous pairing is
    /// for a registry entry that is about to be replaced, so drop it, or the
    /// connect path would keep presenting a token the host may have revoked.
    ///
    /// `hostApiOffer` is what the QR offered. Pinning is QR-only (`HostApiPinning.pinAfterOffer`): a typed
    /// PIN keeps the same host's pin and port.
    ///
    /// `addresses` is the QR's address list (preference order). A typed PIN names one `ip`; the other addresses are
    /// kept only when it is already one of this pairing's.
    func save(ip: String, pin: String, hostApiOffer: HostApiPairingOffer? = nil, source: HostApiPairingSource,
              addresses: [String]? = nil) {
        var list: [String] = []
        // A typed PIN for an address this pairing already lists keeps the other addresses.
        let base = addresses ?? (deviceAddresses.contains(ip) ? deviceAddresses : [])
        for address in base + [ip] where !address.isEmpty && !list.contains(address) { list.append(address) }
        // `ip` leads: it is the address the caller is about to dial.
        if let index = list.firstIndex(of: ip), index != 0 { list.remove(at: index); list.insert(ip, at: 0) }
        let sameHost = list.contains { deviceAddresses.contains($0) }
        setAddresses(list)
        devicePIN  = pin
        keychain.save(pin, account: .pin)
        guard !pin.isEmpty else { return }
        clearToken()
        let newPin = HostApiPinning.pinAfterOffer(stored: hostApiPin.isEmpty ? nil : hostApiPin,
                                                  offered: hostApiOffer?.fingerprint, source: source, sameHost: sameHost)
        if source != .qrScan, newPin != nil { return }
        // A pin the Keychain refused is dropped: v1 is then not dialled, never dialled unpinned.
        if let newPin, keychain.save(newPin, account: .hostApiPin) { hostApiPin = newPin } else {
            hostApiPin = ""
            keychain.delete(account: .hostApiPin)
        }
        hostApiPort = hostApiPin.isEmpty ? 0 : hostApiOffer?.port ?? 0
        defaults.set(hostApiPort, forKey: key("agent_h1port"))
    }

    private func key(_ name: String) -> String { keyPrefix + name }

    private func setAddresses(_ list: [String]) {
        deviceAddresses = list
        defaults.set(list, forKey: key("agent_ips"))
        // Kept in step so a downgrade (or anything still reading the old key) sees the preferred address.
        if let first = list.first { defaults.set(first, forKey: key("agent_ip")) } else { defaults.removeObject(forKey: key("agent_ip")) }
    }

    /// The host's current addresses (`host.addresses`, asked after auth): the address that answered leads, then the
    /// host's list, replacing the saved one, so a host that gained Tailscale after pairing is reachable from any network.
    /// Only private addresses, as a QR may offer; an empty answer (hub, older host) changes nothing.
    func refreshAddresses(connected: String, reported: [String]) {
        let usable = reported.filter(PairingInfo.isPrivateHost)
        guard !usable.isEmpty else { return }
        var list: [String] = []
        for address in [connected] + usable where !list.contains(address) { list.append(address) }
        if list != deviceAddresses { setAddresses(Array(list.prefix(8))) }
    }

    /// An address connected: try it first next time. No-op for an unknown or already-first address.
    func promoteAddress(_ address: String) {
        guard let index = deviceAddresses.firstIndex(of: address), index != 0 else { return }
        var list = deviceAddresses
        list.remove(at: index)
        list.insert(address, at: 0)
        setAddresses(list)
    }

    /// The host accepted the PIN and issued a token. Keep the token, drop the PIN, which the host rotated.
    /// Returns false when the Keychain refused the token — the caller must say so, because the phone is
    /// then connected now but holds no credential for the next reconnect.
    @discardableResult
    func saveHostApiToken(_ token: String) -> Bool {
        guard !token.isEmpty, keychain.save(token, account: .hostApiToken) else { return false }
        hostApiToken = token
        devicePIN = ""
        keychain.delete(account: .pin)
        // A token is issued at pairing, so this is the pairing time the host records in `paired_at`.
        hostApiPairedAt = Int(Date().timeIntervalSince1970 * 1000)
        defaults.set(hostApiPairedAt, forKey: key("agent_h1paired_at"))
        return true
    }

    /// Copies a pairing that just finished in `other` into this empty store, so one QR scan pairs both the desktop
    /// connection (Type, Work) and the Talk connection. Both then present the same device token, as two browser tabs
    /// do (the host allows several sessions per device). A store already paired with the SAME desktop (same certificate
    /// pin) takes the new token too: after a revoke or the 90-day expiry both stores hold the same dead token, and a
    /// re-scan must fix both. Changes nothing and returns false when this store is paired with another desktop,
    /// `other` holds no complete pinned pairing, or the Keychain refuses a secret.
    @discardableResult
    func adoptPairing(from other: ConnectionStore) -> Bool {
        guard !other.hostApiToken.isEmpty, !other.hostApiPin.isEmpty, other.hostApiPort > 0,
              !other.deviceAddresses.isEmpty, hostApiToken != other.hostApiToken else { return false }
        guard !hasDevice || hostApiPin == other.hostApiPin else { return false }
        // save() deletes the old item before adding, so a refused write puts this store's own secrets back: a failed
        // adoption must leave a working pairing as it was (memory is not touched until both writes succeeded).
        let restore = { [keychain, hostApiPin, hostApiToken] in
            keychain.save(hostApiPin, account: .hostApiPin)
            keychain.save(hostApiToken, account: .hostApiToken)
        }
        guard keychain.save(other.hostApiPin, account: .hostApiPin),
              keychain.save(other.hostApiToken, account: .hostApiToken) else { restore(); return false }
        hostApiPin = other.hostApiPin
        hostApiPort = other.hostApiPort
        defaults.set(hostApiPort, forKey: key("agent_h1port"))
        hostApiToken = other.hostApiToken
        // The token's age is the original pairing's, for the same 90-day check.
        hostApiPairedAt = other.hostApiPairedAt
        defaults.set(hostApiPairedAt, forKey: key("agent_h1paired_at"))
        devicePIN = ""
        keychain.delete(account: .pin)
        setAddresses(other.deviceAddresses)
        updateDeviceName(other.deviceName)
        return true
    }

    /// Where to reach the host; nil until a QR pairing stored a pin. A pinned pairing dials
    /// `wss://<ip>:<h1port>/host-api/v1`. Development only: a DEBUG build lets `LLMIDE_HOST_API_URL` from the
    /// Xcode scheme (Run → Environment) override it, e.g. `ws://127.0.0.1:3016/host-api/v1` for the Simulator
    /// against a desktop host started with `LLMIDE_HOST_API_DEV=1`.
    var hostApiEndpoint: HostApiEndpoint? { hostApiEndpoint(for: deviceIP) }

    /// The endpoint at one specific address of this pairing (the connect loop dials each in turn).
    func hostApiEndpoint(for address: String) -> HostApiEndpoint? {
        #if DEBUG
        // Desktop pairing only: the dev URL must never redirect the Talk server's pairing.
        if keyPrefix.isEmpty, let dev = ProcessInfo.processInfo.environment["LLMIDE_HOST_API_URL"].flatMap(HostApiEndpoint.init) { return dev }
        #endif
        guard !hostApiPin.isEmpty, !address.isEmpty, hostApiPort > 0 else { return nil }
        return HostApiPairingOffer(port: hostApiPort, fingerprint: hostApiPin).endpoint(host: address)
    }

    private func clearToken() {
        hostApiToken = ""
        hostApiPairedAt = 0
        defaults.removeObject(forKey: key("agent_h1paired_at"))
        keychain.delete(account: .hostApiToken)
    }

    /// PIN and token gone; the address, pin and name stay so the host is still recognized. Used when the
    /// host removed this device.
    func clearCredentials() {
        devicePIN = ""
        keychain.delete(account: .pin)
        clearToken()
    }

    func updateDeviceName(_ name: String) {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        deviceName = trimmed
        defaults.set(trimmed, forKey: key("agent_device_name"))
    }

    func clear() {
        deviceAddresses = []
        devicePIN   = ""
        hostApiToken = ""
        hostApiPin = ""
        hostApiPort = 0
        hostApiPairedAt = 0
        deviceName  = ""
        defaults.removeObject(forKey: key("agent_ip"))
        defaults.removeObject(forKey: key("agent_ips"))
        defaults.removeObject(forKey: key("agent_device_name"))
        defaults.removeObject(forKey: key("agent_h1port"))
        defaults.removeObject(forKey: key("agent_h1paired_at"))
        keychain.delete(account: .hostApiPin)
        keychain.delete(account: .pin)
        keychain.delete(account: .hostApiToken)
    }
}

// MARK: — Keychain wrapper for the pairing secrets

/// Internal (not private) so the tests can pin the Keychain item names; behaviour is unchanged.
struct CredentialKeychain {
    /// Prepended to every account name, so two pairings never share an item.
    let prefix: String

    /// One Keychain item per secret. `.pin` keeps the account name older
    /// builds used ("saved-mac"). `.legacyV2Token` is only ever deleted.
    enum Account: String {
        case pin = "saved-mac"
        case legacyV2Token = "device-token"
        case hostApiToken = "host-api-token"
        case hostApiPin = "host-api-pin"
    }

    func baseQuery(_ account: Account) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "com.llmide.device-pin",
         kSecAttrAccount as String: prefix + account.rawValue]
    }

    /// Returns true when the secret is stored. `ThisDeviceOnly` is the
    /// load-bearing half (`AfterFirstUnlock` matches the Mac's own policy and
    /// avoids failing to read while the device is locked): without it the
    /// pairing secret is included in encrypted device backups and RESTORES
    /// onto a different phone. A pairing secret must never leave the handset —
    /// doubly so for the token, which is the long-lived credential.
    @discardableResult
    func save(_ secret: String, account: Account) -> Bool {
        delete(account: account)
        guard !secret.isEmpty else { return false }
        var query = baseQuery(account)
        query[kSecValueData as String] = Data(secret.utf8)
        query[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        return SecItemAdd(query as CFDictionary, nil) == errSecSuccess
    }

    func load(account: Account) -> String? {
        var query = baseQuery(account)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: AnyObject?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
              let data = result as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    func delete(account: Account) {
        SecItemDelete(baseQuery(account) as CFDictionary)
    }
}
