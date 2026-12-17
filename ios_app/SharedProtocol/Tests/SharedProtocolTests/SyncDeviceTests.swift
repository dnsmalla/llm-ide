import Testing
import Foundation
@testable import SharedProtocol

@MainActor
@Suite("SyncDevice: enrollment, snapshot, queue and reply (device contract 4-6)")
struct SyncDeviceTests {
    static func enrolled() async throws -> (SyncDevice, SyncTestDesktop, SyncDictionaryStore, SyncClaimFields) {
        let store = SyncDictionaryStore()
        let desk = SyncTestDesktop()
        let qr = desk.openSlot(store)
        let device = try await SyncDevice.begin(pair: try SyncEnroll.parsePair(qr), name: "Test iPhone", keys: SoftwareSyncDeviceKeys(),
                                                store: store, nowMs: 1_762_300_000_100)
        #expect(try await device.readAck(store) == nil, "no ack yet")
        let c = try desk.pinClaim(store)
        let desktopSas = try desk.writeAck(store, for: c)
        #expect(try await device.readAck(store) == desktopSas, "both screens show the same code")
        #expect(try await device.readWrap(store, nowMs: 1) == false, "no wrap until the user confirms")
        try desk.confirm(store, c)
        #expect(try await device.readWrap(store, nowMs: 1))
        return (device, desk, store, c)
    }

    @Test("happy path: enrolled device erases es, reads all four kinds, and the freshness is current")
    func happy() async throws {
        let (device, _, store, _) = try await Self.enrolled()
        #expect(device.state.pair.es == "" && device.state.epoch == 1 && device.state.isEnrolled)
        let s = try #require(await device.readSnapshot(store, nowMs: 1_762_300_060_000))
        #expect(s.chats.map(\.id) == ["c1", "c2"])
        #expect(s.chats[0].messages.map(\.content) == ["hi", "hello"])
        #expect(s.meetings.first?.notes.count == 2 && s.truncated == ["meetings"])
        #expect(s.plans.first?.tasks.first?.status == "doing")
        #expect(s.usageState?.models.first?.name == "claude-sonnet")
        #expect(SyncFreshness(s.manifest, nowMs: 1_762_300_060_000) == .current(lastUpdatedMs: 1_762_300_000_000))
        #expect(SyncFreshness(s.manifest, nowMs: 1_762_300_000_000 + 2_700_001) == .withheld(lastUpdatedMs: 1_762_300_000_000))
    }

    @Test("queue: a chat.send request the desktop can open; the reply comes back to this device")
    func queue() async throws {
        let (device, desk, store, c) = try await Self.enrolled()
        let id = try await device.sendRequest(store, text: "What changed today?", nowMs: 1_762_300_000_123)
        let reqs = try desk.readRequests(store, c)
        #expect(reqs.count == 1)
        #expect(reqs[0].name == "1762300000123-\(id).bin")
        #expect(Set(reqs[0].plain.keys) == ["v", "requestId", "class", "text"])
        #expect(reqs[0].plain["class"] as? String == "chat.send" && reqs[0].plain["text"] as? String == "What changed today?")
        let raw = store.files.first { $0.key.contains("/in/") }!.value
        #expect(raw.range(of: Data("What changed".utf8)) == nil, "the store never sees the prompt")
        #expect(try await device.readReply(store, requestId: id, nowMs: 1) == nil)
        try desk.writeReply(store, c, requestId: id, ["ok": true, "text": "Two PRs merged.", "finishedAt": 5])
        #expect(try await device.readReply(store, requestId: id, nowMs: 1) == .answered(text: "Two PRs merged.", finishedAt: 5))
    }

    @Test("a retry after a lost answer reuses the id and path for two minutes; other text and a later send get a new id")
    func retryReusesRequestId() async throws {
        let (device, desk, inner, c) = try await Self.enrolled()
        let store = CountingStore(inner)
        let t = 1_762_300_000_123
        store.loseNextAnswer = true
        await #expect(throws: URLError.self) { _ = try await device.sendRequest(store, text: "Run it", nowMs: t) }
        let id = try await device.sendRequest(store, text: "Run it", nowMs: t + 5_000)
        #expect(store.puts.count == 2 && store.puts[0] == store.puts[1], "the retry overwrites the same file")
        #expect(try desk.readRequests(inner, c).map(\.name) == ["\(t)-\(id).bin"], "the desktop sees one request")
        #expect(try await device.sendRequest(store, text: "Run it", nowMs: t + 6_000) != id, "a sent request is never reused")

        store.loseNextAnswer = true
        await #expect(throws: URLError.self) { _ = try await device.sendRequest(store, text: "A", nowMs: t + 10_000) }
        _ = try await device.sendRequest(store, text: "B", nowMs: t + 11_000)
        #expect(Set(store.puts.suffix(2)).count == 2)
        store.loseNextAnswer = true
        await #expect(throws: URLError.self) { _ = try await device.sendRequest(store, text: "C", nowMs: t + 20_000) }
        _ = try await device.sendRequest(store, text: "C", nowMs: t + 20_000 + 120_001)
        #expect(Set(store.puts.suffix(2)).count == 2, "past two minutes it is a new request")
    }

    @Test("project request: v2 has exactly class/projectId/requestId/text/v; no project stays v1")
    func projectRequest() async throws {
        let (device, desk, store, c) = try await Self.enrolled()
        _ = try await device.sendRequest(store, text: "hi", nowMs: 1_762_300_000_123, projectId: "proj_A-1")
        let reqs = try desk.readRequests(store, c)
        #expect(Set(reqs[0].plain.keys) == ["v", "requestId", "class", "text", "projectId"])
        #expect(reqs[0].plain["v"] as? Int == 2 && reqs[0].plain["projectId"] as? String == "proj_A-1")
        let enc = JSONEncoder(); enc.outputFormatting = .sortedKeys
        let v2 = String(decoding: try enc.encode(SyncRequestPlain(requestId: "r", text: "t", projectId: "p1")), as: UTF8.self)
        #expect(v2 == #"{"class":"chat.send","projectId":"p1","requestId":"r","text":"t","v":2}"#)
        let v1 = String(decoding: try enc.encode(SyncRequestPlain(requestId: "r", text: "t")), as: UTF8.self)
        #expect(v1 == #"{"class":"chat.send","requestId":"r","text":"t","v":1}"#)
        await #expect(throws: SyncCryptoError("bad_project")) { _ = try await device.sendRequest(store, text: "x", nowMs: 2, projectId: "a/b") }
    }

    @Test("project choices: invalid and duplicate ids dropped, bounded")
    func projectChoices() {
        let many = (0..<80).map { (id: "p\($0)", name: "n") }
        #expect(SyncProjectChoice.bounded(many).count == 50)
        let out = SyncProjectChoice.bounded([(id: "a", name: "A"), (id: "a", name: "dup"), (id: "bad id", name: "x"), (id: "", name: "y")])
        #expect(out == [SyncProjectChoice(id: "a", name: "A")])
        #expect(!SyncProjectChoice.isValidId(String(repeating: "a", count: 129)) && SyncProjectChoice.isValidId("A_-9"))
    }

    @Test("prompt limits: empty and over 4,000 UTF-16 units are refused before anything is written")
    func limits() async throws {
        let (device, _, store, _) = try await Self.enrolled()
        await #expect(throws: SyncCryptoError("empty")) { _ = try await device.sendRequest(store, text: "", nowMs: 1) }
        await #expect(throws: SyncCryptoError("too_long")) { _ = try await device.sendRequest(store, text: String(repeating: "a", count: 4001), nowMs: 1) }
        await #expect(throws: SyncCryptoError("too_long")) { _ = try await device.sendRequest(store, text: String(repeating: "\u{1}", count: 4000), nowMs: 1) }
        #expect(!store.files.keys.contains { $0.contains("/in/") })
    }

    @Test("rotation: a higher-epoch manifest pulls the new wrap; an old-epoch stale_epoch reply opens under the kept key")
    func rotation() async throws {
        let (device, desk, store, c) = try await Self.enrolled()
        let id = try await device.sendRequest(store, text: "hi", nowMs: 1)
        desk.epoch = 2
        store.files["\(desk.base)/wrap.bin"] = try desk.makeWrap(deviceId: c.deviceId, deviceEcdhSpki: c.ecdhSpki, tier: "ios").data()
        try desk.publish(store, c)
        _ = try await device.readSnapshot(store, nowMs: 10)
        #expect(device.state.epoch == 2 && device.state.prevReply?.epoch == 1)
        try desk.writeReply(store, c, requestId: id, ["ok": false, "code": "stale_epoch"], epoch: 1)
        #expect(try await device.readReply(store, requestId: id, nowMs: 11) == .failed(code: "stale_epoch"))
        await #expect(throws: SyncCryptoError("bad_epoch"), "the old key lives 24 h only") {
            _ = try await device.readReply(store, requestId: id, nowMs: 11 + SyncDevice.prevReplyMs)
        }
    }

    @Test("C5: a manifest more than 7 days past validUntil is stale_manifest; the grace boundary still reads")
    func staleManifest() async throws {
        let (device, desk, store, c) = try await Self.enrolled()
        let generatedAt = 1_762_300_000_000
        try desk.publish(store, c, now: generatedAt, validFor: 2_700_000)
        let boundary = generatedAt + 2_700_000 + SyncPolicy.staleManifestAfterMs
        #expect(try await device.readSnapshot(store, nowMs: boundary) != nil, "exactly 7 days past validUntil is still readable")
        await #expect(throws: SyncCryptoError("stale_manifest")) {
            _ = try await device.readSnapshot(store, nowMs: boundary + 1)
        }
    }

    @Test("a blob deleted between manifest and fetch: one manifest refetch, then 'updating'")
    func blobGone() async throws {
        let (device, _, store, _) = try await Self.enrolled()
        for k in store.files.keys where k.contains("/s/") { store.files[k] = nil }
        await #expect(throws: SyncCryptoError("updating")) { _ = try await device.readSnapshot(store, nowMs: 1) }
    }

    @Test("restore from saved state reads the same snapshot; the recording store captures exactly what was fetched")
    func restore() async throws {
        let (device, _, store, _) = try await Self.enrolled()
        let state = try JSONDecoder().decode(SyncDeviceState.self, from: JSONEncoder().encode(device.state))
        let again = try SyncDevice(state: state, keys: device.keys)
        let rec = SyncRecordingStore(remote: store)
        let s = try #require(await again.readSnapshot(rec, nowMs: 1))
        #expect(rec.fetched.count == 5, "manifest + four blobs")
        let cached = try await SyncDevice(state: again.state, keys: device.keys).readSnapshot(SyncDictionaryStore(files: rec.fetched), nowMs: 1)
        #expect(cached == s)
    }

    @Test("waiting: no manifest.bin while key.bin is there means no snapshot yet; only a missing key.bin is 'removed'")
    func waitingForFirstSnapshot() async throws {
        let (device, desk, store, _) = try await Self.enrolled()
        store.files["\(desk.base)/manifest.bin"] = nil
        #expect(try await device.readSnapshot(store, nowMs: 1) == nil, "the desktop publishes up to 60 s after confirm")
        store.files["\(desk.base)/key.bin"] = nil
        await #expect(throws: SyncCryptoError("removed")) { _ = try await device.readSnapshot(store, nowMs: 1) }
    }

    @Test("a retried enrollment rewrites the same claim: one file, same name and bytes, and the ack still opens (contract 4c)")
    func claimRetry() async throws {
        let store = SyncDictionaryStore(), desk = SyncTestDesktop()
        let pair = try SyncEnroll.parsePair(desk.openSlot(store))
        let device = try await SyncDevice.prepare(pair: pair, name: "Retry", keys: SoftwareSyncDeviceKeys(), store: store, nowMs: 1)
        #expect(!store.files.keys.contains { $0.contains("/e/") }, "prepare writes nothing")
        try await device.writeClaim(store)
        let first = store.files.filter { $0.key.contains("/e/") }
        try await device.writeClaim(store)
        #expect(first.count == 1 && store.files.filter { $0.key.contains("/e/") } == first)
        let c = try desk.pinClaim(store)
        let sas = try desk.writeAck(store, for: c)
        #expect(try await device.readAck(store) == sas)
    }

    @Test("poll: transient errors (no network, 5xx, busy, quota) back off and retry; a refusal stops at once; the window ends it")
    func pollRetry() async throws {
        var now = 0, calls = 0, slept: [Int] = []
        let clock = { now }
        let sleep: (UInt64) async throws -> Void = { slept.append(Int($0 / 1_000_000)); now += Int($0 / 1_000_000) }
        let v = try await SyncRetry.poll(windowMs: 600_000, intervalMs: 2_000, now: clock, sleep: sleep) { () -> Int? in
            calls += 1
            switch calls {
            case 1: throw URLError(.notConnectedToInternet)
            case 2: throw MegaClient.Failure.http(503)
            case 3: throw MegaClient.Failure.rateLimited
            case 4: throw MegaClient.Failure.quota
            case 5: return nil
            default: return 7
            }
        }
        #expect(v == 7 && calls == 6)
        #expect(slept == [4_000, 8_000, 16_000, 30_000, 2_000], "backoff doubles up to 30 s; a plain 'not yet' waits the interval")
        calls = 0
        await #expect(throws: SyncCryptoError("ack_mismatch")) {
            _ = try await SyncRetry.poll(windowMs: 600_000, intervalMs: 2_000, now: clock, sleep: sleep) { () -> Int? in
                calls += 1; throw SyncCryptoError("ack_mismatch")
            }
        }
        #expect(calls == 1)
        await #expect(throws: URLError(.timedOut), "past the window the last transient error is reported") {
            _ = try await SyncRetry.poll(windowMs: 10_000, intervalMs: 2_000, now: clock, sleep: sleep) { () -> Int? in throw URLError(.timedOut) }
        }
        await #expect(throws: SyncCryptoError("timeout")) {
            _ = try await SyncRetry.poll(windowMs: 10_000, intervalMs: 2_000, now: clock, sleep: sleep) { () -> Int? in nil }
        }
    }

    @Test("replies: one that fails to open (old epoch, corrupt, forged) is skipped; the others still arrive")
    func repliesSkipBad() async throws {
        let (device, desk, store, c) = try await Self.enrolled()
        let a = try await device.sendRequest(store, text: "a", nowMs: 1)
        let b = try await device.sendRequest(store, text: "b", nowMs: 2)
        let d = try await device.sendRequest(store, text: "d", nowMs: 3)
        let e = try await device.sendRequest(store, text: "e", nowMs: 4)
        try desk.writeReply(store, c, requestId: a, ["ok": true, "text": "x"], key: SyncCrypto.randomBytes(32))
        store.files["\(desk.base)/out/\(b).bin"] = Data("not an envelope".utf8)
        try desk.writeReply(store, c, requestId: d, ["ok": true, "text": "old"], epoch: 0)
        try desk.writeReply(store, c, requestId: e, ["ok": true, "text": "fine", "finishedAt": 9])
        let missing = SyncB64.newId22()
        let got = try await device.readReplies(store, requestIds: [a, b, d, e, missing], nowMs: 5)
        #expect(got == [e: .answered(text: "fine", finishedAt: 9)])
    }

    @Test("a retried writeClaim with the same bytes puts once: a second claim node would kill the slot")
    func claimNoDuplicate() async throws {
        let inner = SyncDictionaryStore(), desk = SyncTestDesktop()
        let store = CountingStore(inner)
        let pair = try SyncEnroll.parsePair(desk.openSlot(inner))
        let device = try await SyncDevice.prepare(pair: pair, name: "Retry", keys: SoftwareSyncDeviceKeys(), store: store, nowMs: 1)
        try await device.writeClaim(store)
        try await device.writeClaim(store)
        #expect(store.puts.filter { $0.contains("/e/") }.count == 1)
    }
}

/// Records every put (the dictionary store alone would hide a second write to the same path).
@MainActor
final class CountingStore: SyncRemoteStore {
    let inner: SyncDictionaryStore
    var puts: [String] = []
    /// The next put is stored, then reported as failed: the upload arrived and its answer was lost.
    var loseNextAnswer = false
    init(_ inner: SyncDictionaryStore) { self.inner = inner }
    func get(_ path: String) async throws -> Data? { try await inner.get(path) }
    func put(_ path: String, _ bytes: Data, createFolders: Int) async throws {
        puts.append(path)
        try await inner.put(path, bytes, createFolders: createFolders)
        if loseNextAnswer { loseNextAnswer = false; throw URLError(.networkConnectionLost) }
    }
}
