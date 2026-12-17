import Foundation
import Network
import UIKit
import SharedProtocol

// MARK: — ConnectionService

/// Owns the Host API v1 connection to the paired desktop (TLS-pinned `wss://`): connect, backoff,
/// reconnect, and routing the client's `HostEvent`s to the chat store and the read screens.
@MainActor
final class ConnectionService: ObservableObject {
    @Published var connectionStatus: ConnectionStatus = .disconnected {
        didSet {
            // The host cancels a phone's turns when its connection drops, so a question or tool prompt
            // raised on the old connection can never be answered — a card left up would accept a tap
            // and look approved when nothing was.
            if connectionStatus != .connected, oldValue == .connected {
                liveSinks.forEach { $0.clearPendingPrompts() }
            }
        }
    }
    @Published var errorMessage: String?
    /// The saved device token expired (90-day limit) or the host revoked it. The pairing screen shows a direct
    /// re-pair path; cleared once a new pairing reaches `ready`.
    @Published private(set) var requiresRepair = false
    /// What the paired host serves (`host.hello` / `host.auth.*` / `host.capabilities`), or nil before the
    /// first connect of this pairing.
    @Published private(set) var hostCapabilities: Set<String>?
    /// The transport the chat + approvals slice speaks. While nothing is connected it is a client that was
    /// never connected, whose `send` throws `host_unreachable`.
    var host: HostConnection { v1Client ?? idleHost }
    /// Only the desktop's service drives the app-wide `PushRegistrar`; a second pairing (Talk) must not re-register it.
    private let drivesPush: Bool
    /// The chat surface this connection's session list is limited to (Talk: "talk"); nil is the default list.
    private let readSurface: String?
    init(drivesPush: Bool = true, readSurface: String? = nil) {
        self.drivesPush = drivesPush
        self.readSurface = readSurface
    }
    private lazy var idleHost = HostApiV1Client(config: .init(clientName: "", clientVersion: ""),
                                                makeSocket: { preconditionFailure("the idle host never connects") })
    private var v1Client: HostApiV1Client?
    /// The client still in hello/auth, so a Disconnect, Forget or new connect can close it (final review I3).
    private var connectingV1: HostApiV1Client?

    /// Host API v1 `read` (chat list + one chat, read-only).
    @Published private(set) var readState = HostApiReadState()
    private(set) lazy var reads: HostApiReadController = {
        // The History screen (Settings → Talk history) follows the Chat tab's project (API 128): the same selectedId the picker persists.
        let r = HostApiReadController(host: { [weak self] in self?.v1Client },
                                      projectId: { [weak self] in self?.projectsStore?.selectedId },
                                      surface: { [weak self] in self?.readSurface })
        r.onChange = { [weak self] in self?.readState = $0 }
        return r
    }()
    /// True only on a connection whose host granted `read`. Not optimistic, unlike `supports`.
    var servesV1Read: Bool { HostApiReadGate.isOn(apiVersion: v1Client?.apiVersion ?? 0, capabilities: hostCapabilities) }

    /// Whether to offer a feature. Optimistic until the first handshake so the UI doesn't flicker
    /// after launch; after it, exactly what the host advertised.
    func supports(_ capability: String) -> Bool {
        hostCapabilities?.contains(capability) ?? true
    }

    enum ConnectionStatus {
        case disconnected, connecting, connected
    }

    /// Event consumers (the Ask and Execute chats register themselves). Weak: the app owns the stores.
    private struct WeakSink { weak var value: HostEventSink? }
    private var sinks: [WeakSink] = []
    private var liveSinks: [HostEventSink] { sinks.compactMap(\.value) }
    func registerSink(_ sink: HostEventSink) {
        sinks.removeAll { $0.value == nil }
        sinks.append(WeakSink(value: sink))
    }
    weak var usageStore: UsageStore?
    weak var projectsStore: ProjectsStore?
    weak var tasksStore: TasksStore?
    weak var loopStore: LoopStore?
    /// Set at app launch: the pairing (address, pin, token) and the host name.
    weak var connectionStore: ConnectionStore?
    /// Called once when a PIN pairing earns its first token (not on a reconnect). AppModel uses it to copy the new
    /// pairing into the other connection, so one QR scan pairs both the desktop and Talk.
    var onNewPairing: (() -> Void)?

    private var reconnectAttempt = 0
    /// Bumped whenever the active connection is replaced or torn down. A connect captures it and ignores
    /// its outcome when it changed, so a cancelled attempt cannot kill a newer one.
    private var connectionGeneration = 0
    private var reconnectTask: Task<Void, Never>?
    /// Earliest time a host-imposed retry delay (throttle `retryAfterMs`) allows another dial. `reconnectNow()`
    /// (path updates, foregrounding) must not bypass it; the scheduled retry still fires on its own.
    private var retryNotBefore: Date?

    /// True after `closeConnection()` until the next `connect(...)` call.
    /// Distinguishes an intentional close (don't auto-reconnect) from an
    /// unexpected drop (auto-reconnect is correct) — `ContentView`'s
    /// launch/appear check reads this before reconnecting.
    private(set) var userClosed = false

    private var directIP: String?
    /// The host this app last pointed at. Unlike `directIP` it survives `disconnect(clearDirect: true)`
    /// (revoke / auth_failed), so re-pairing with a different computer still resets the stores.
    private var lastConnectedIP: String?
    private var directPIN: String?

    // MARK: — Connection

    func connect(ip: String, pin: String) {
        userClosed = false
        if connectionStatus == .connected, directIP == ip { return }
        // Re-pointing at a DIFFERENT host: the stores still hold the previous one's transcript and usage.
        // An address this pairing lists is the same desktop (a failover moves `lastConnectedIP` between them).
        if let previous = lastConnectedIP, previous != ip, connectionStore?.deviceAddresses.contains(previous) != true {
            resetStoresForNewDevice()
        }
        lastConnectedIP = ip
        directIP  = ip
        directPIN = pin
        startPathMonitor()
        // Clear the previous attempt's reason so an unchanged message still re-triggers the banner.
        errorMessage = nil
        reconnectTask?.cancel()
        reconnectTask = nil
        invalidateSocket()
        if !pin.isEmpty { requiresRepair = false }
        // C5: a token past 90 days would be refused by the host anyway; surface the re-pair path without a dial.
        if connectionStore?.hostApiTokenExpired == true {
            connectionStore?.clearCredentials()
            requiresRepair = true
            errorMessage = HostApiNegotiation.rePairMessage
            connectionStatus = .disconnected
            return
        }
        // Addresses to try, in order: the pairing's list with the requested one first.
        let known = connectionStore?.deviceAddresses ?? []
        let candidates = known.contains(ip) ? [ip] + known.filter { $0 != ip } : [ip] + known
        // The endpoint exists only after a QR scan stored the host's pin (or a DEBUG dev URL).
        guard let firstEndpoint = connectionStore?.hostApiEndpoint(for: ip) else {
            errorMessage = "Scan the pairing QR code in the desktop's Settings → Phone and browser → Live Chat pairing. This iPhone learns the desktop's security identity from the QR only."
            requiresRepair = true   // the Type tab then shows the scanner, not a chat that can never connect
            connectionStatus = .disconnected
            return
        }
        connectionStatus = .connecting
        let generation = connectionGeneration
        // wss without a stored pin is refused here, before any socket opens.
        do { _ = try HostApiPinning.trust(for: firstEndpoint, pin: connectionStore?.hostApiPin) } catch {
            return handleRefusal(HostApiPinning.missingPin)
        }
        let token = connectionStore?.hostApiToken ?? ""
        let credential: HostCredential = token.isEmpty ? .pin(pin) : .token(token)
        let clientName = UIDevice.current.name
        let clientVersion = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
        // A shorter hello wait per address when there are others to fall back to.
        let helloTimeout: TimeInterval = candidates.count > 1 ? 8 : 10
        Task { @MainActor [weak self] in
            var result: (client: HostApiV1Client, outcome: HostApiV1Client.ConnectOutcome, address: String)?
            for address in candidates {
                guard let self, generation == self.connectionGeneration else { return }
                guard let endpoint = self.connectionStore?.hostApiEndpoint(for: address) else { continue }
                // nil trust is legitimate (loopback ws://), so this is not a `try?`.
                let trust: HostApiTrustEvaluating?
                do { trust = try HostApiPinning.trust(for: endpoint, pin: self.connectionStore?.hostApiPin) } catch { continue }
                let client = HostApiV1Client(
                    config: .init(clientName: clientName, clientVersion: clientVersion, helloTimeout: helloTimeout),
                    makeSocket: { URLSessionHostApiSocket(url: endpoint.url, trust: trust) })
                client.onEvent = { [weak self] in self?.route($0) }
                self.connectingV1 = client
                let outcome = await client.connect(credential)
                if self.connectingV1 === client { self.connectingV1 = nil }
                guard generation == self.connectionGeneration else { client.close(); return }
                result = (client, outcome, address)
                // Only silence moves on to the next address. A refusal (including a pin_mismatch: another
                // address must be the same desktop identity) came from a host that answered, so it is final.
                guard case .unreachable = outcome else { break }
                client.close()
            }
            guard let self else { return }
            guard let result else {
                return self.handleRefusal(HostApiRejection(replyTo: nil, code: "host_unreachable",
                                                           message: "Couldn't reach the desktop. Retrying…", retryable: true))
            }
            let client = result.client
            switch result.outcome {
            case .ready(let hello, let newToken):
                self.v1Client = client
                self.hostCapabilities = client.capabilities
                self.errorMessage = nil
                self.requiresRepair = false
                // The attempt counter resets only once the link has held for 30 s: a host that authenticates the
                // phone and then drops it must still get backoff, not an immediate redial every cycle.
                self.resetBackoffWhenStable(generation)
                self.retryNotBefore = nil
                // The address that answered leads next time.
                self.directIP = result.address
                self.lastConnectedIP = result.address
                self.connectionStore?.promoteAddress(result.address)
                self.connectionStore?.updateDeviceName(hello.hostName)
                if let newToken {
                    self.directPIN = nil
                    if self.connectionStore?.saveHostApiToken(newToken) == false {
                        self.errorMessage = "Connected, but the pairing token could not be saved to the Keychain — you will need to pair again next time."
                    } else {
                        self.onNewPairing?()
                    }
                }
                self.connectionStatus = .connected
                self.refreshHostAddresses(client, connected: result.address, generation: generation)
                if drivesPush { PushRegistrar.shared.hostReady() }
                self.liveSinks.forEach { $0.connectionReady() }
            case .unreachable:
                var message = "Couldn't reach the desktop. Check it's awake and on the same network (or Tailscale). Retrying…"
                // Repeated silence on a LAN address is the classic signature of a denied Local Network permission.
                if self.reconnectAttempt >= 2, Self.isLanAddress(result.address) {
                    message += " If this keeps happening, make sure iOS Settings → LLM-IDE → Local Network is on."
                }
                self.handleRefusal(HostApiRejection(replyTo: nil, code: "host_unreachable", message: message, retryable: true))
            case .refused(let r):
                self.handleRefusal(r)
            }
        }
    }

    /// Learns the host's current addresses over the pinned, authenticated link. Best effort: an older host answers
    /// an unknown-command error and the saved list stays as the QR left it.
    private func refreshHostAddresses(_ client: HostApiV1Client, connected: String, generation: Int) {
        Task { @MainActor [weak self] in
            guard let data = try? await client.send(.hostAddresses, payload: JSONEncoder().encode(HostApiHostAddressesRequest()), id: nil),
                  let result = try? JSONDecoder().decode(HostApiHostAddressesResult.self, from: data),
                  let self, generation == self.connectionGeneration else { return }
            self.connectionStore?.refreshAddresses(connected: connected, reported: result.addresses)
        }
    }

    /// A private LAN host (not Tailscale), where iOS's Local Network permission applies.
    private static func isLanAddress(_ address: String) -> Bool {
        PairingInfo.isPrivateHost(address) && !address.hasPrefix("100.") && !address.lowercased().hasSuffix(".ts.net")
    }

    /// The host refused. Retryable (throttle, busy, unreachable) keeps the pairing and backs off. Only a
    /// non-retryable `auth_failed` (the device is not paired) clears the credentials and returns to pairing;
    /// any other refusal keeps the pairing and stops, showing the host's message.
    private func handleRefusal(_ r: HostApiRejection) {
        // A token-auth refusal is the 90-day/revoke case; a wrong PIN is also non-retryable `auth_failed`, but
        // there is no old session to repair, so it must not claim the pairing expired.
        let wasTokenAuth = !(connectionStore?.hostApiToken.isEmpty ?? true)
        let expiredSession = wasTokenAuth && HostApiNegotiation.isExpiredSession(r)
        errorMessage = !r.message.isEmpty ? r.message : expiredSession ? HostApiNegotiation.rePairMessage : "The desktop refused the connection."
        if r.retryable {
            reconnectAttempt = max(reconnectAttempt, 1)
            invalidateSocket()
            connectionStatus = .disconnected
            scheduleReconnect(retryAfterMs: r.retryAfterMs)
            return
        }
        // The desktop's identity changed (or was never learned): only a new QR can fix it. The token stays (it is
        // not deleted automatically), but the pairing screen must offer the scanner.
        if r.code == HostApiPinning.mismatch.code || r.code == HostApiPinning.missingPin.code { requiresRepair = true }
        guard HostApiNegotiation.clearsCredentials(r) else { return closeConnection() }
        directPIN = nil
        connectionStore?.clearCredentials()
        requiresRepair = expiredSession
        disconnect(clearDirect: true)
    }

    /// Transport events → app state and the chat store.
    private func route(_ event: HostEvent) {
        switch event {
        case .capabilities(let caps):
            let hadPush = HostApiPush.isOn(capabilities: hostCapabilities)
            hostCapabilities = caps
            // `read` revoked: clear what is on screen now. An event that arrives before `v1Client` is set is the
            // connect's own announcement, not a revoke.
            if v1Client != nil, !servesV1Read { reads.reset() }
            liveSinks.forEach { $0.handle(event) }
            // `.ready` already registered for push; only a host that turns push on later needs another one.
            if drivesPush, !hadPush { PushRegistrar.shared.hostReady() }
        case .disconnected(let reason):
            if !reason.retryable { return handleRefusal(reason) }
            if errorMessage == nil { errorMessage = "Disconnected from the desktop. Retrying…" }
            // The core detaches a dropped turn instead of cancelling it: sinks keep it waiting and resume on ready.
            liveSinks.forEach { $0.connectionDropped() }
            invalidateSocket()
            connectionStatus = .disconnected
            scheduleReconnect(retryAfterMs: reason.retryAfterMs)
        case .resync:
            liveSinks.forEach { $0.handle(event) }
            projectsStore?.refresh()
            if servesV1Read { Task { await reads.refresh() } }
        case .event:
            liveSinks.forEach { $0.handle(event) }
        }
    }

    /// Wipe every mirrored surface so a newly paired host starts from a blank
    /// slate. Also the single place the "Forget" call sites use.
    func resetStoresForNewDevice() {
        liveSinks.forEach { $0.resetForNewDevice() }
        usageStore?.resetForNewDevice()
        projectsStore?.resetForNewDevice()
        // Otherwise the old desktop's runs stay on screen and their polls keep going.
        tasksStore?.reset()
        loopStore?.reset()
        reads.reset()
        // The next host may serve a different feature set; forget this one's until it says.
        hostCapabilities = nil
    }

    /// Best-effort, before "Forget": ask the desktop to drop this phone's push target and device token so
    /// neither outlives the pairing. Offline or slow (3 s cap) just means the host keeps them until it expires.
    func revokeOnHost(token: String) async {
        guard connectionStatus == .connected, !token.isEmpty else { return }
        let h = host
        let pushOn = HostApiPush.isOn(capabilities: hostCapabilities)
        await withTaskGroup(of: Void.self) { group in
            group.addTask { @MainActor in
                if pushOn { _ = try? await h.send(.pushUnregister, HostApiPushUnregisterRequest(), as: HostApiPushUnregisterResult.self) }
                _ = try? await h.send(.hostAuthRevoke, HostApiHostAuthRevokeRequest(token: token), as: HostApiHostAuthRevokeResult.self)
            }
            // Cancelling a pending send does nothing, so the timer closes the client to unblock it.
            group.addTask { @MainActor in
                guard (try? await Task.sleep(nanoseconds: 3_000_000_000)) != nil else { return }
                h.close()
            }
            _ = await group.next()
            group.cancelAll()
        }
    }

    func disconnect() {
        // An explicit Forget must not land on the "pairing removed" screen the host's revoke close can raise.
        requiresRepair = false
        errorMessage = nil
        stopPathMonitor()
        disconnect(clearDirect: true)
    }

    /// Close the connection but keep the saved pairing (`directIP`/`directPIN`) so a later `connect`
    /// call — e.g. from a Reconnect action within this session — can re-establish the link without
    /// re-pairing. Sets `userClosed` so `ContentView`'s auto-reconnect does not immediately undo this.
    /// Callers must NOT pair this with `connectionStore.clear()` the way `disconnect()`'s UI call sites
    /// do — that would defeat the point of keeping the pairing.
    func closeConnection() {
        userClosed = true
        // An intentional close shouldn't make the next manual Reconnect inherit a climbed backoff.
        reconnectAttempt = 0
        disconnect(clearDirect: false)
    }

    private func disconnect(clearDirect: Bool) {
        reconnectTask?.cancel()
        reconnectTask = nil
        retryNotBefore = nil
        if clearDirect { directIP = nil; directPIN = nil }
        liveSinks.forEach { $0.handleChatError(commandId: nil) }
        invalidateSocket()
        connectionStatus = .disconnected
    }

    /// Close the clients and invalidate in-flight connects.
    private func invalidateSocket() {
        connectionGeneration += 1
        v1Client?.close()
        v1Client = nil
        connectingV1?.close()
        connectingV1 = nil
        reads.reset()
    }

    // MARK: — Foreground / network-change trigger

    private var pathMonitor: NWPathMonitor?
    private var seenFirstPath = false
    /// Bumped by every probe and by every answered one, so a probe's deadline fires only if no answer arrived.
    private var pingProbe = 0

    /// One monitor, started with the first connect and stopped by `disconnect()`. A path that becomes
    /// satisfied (Wi-Fi ↔ cellular, coming back online) means a backoff wait is pointless.
    private func startPathMonitor() {
        guard pathMonitor == nil else { return }
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            let satisfied = path.status == .satisfied
            Task { @MainActor [weak self] in self?.pathChanged(satisfied: satisfied) }
        }
        monitor.start(queue: DispatchQueue(label: "com.llmide.connection-path"))
        pathMonitor = monitor
    }

    private func stopPathMonitor() {
        pathMonitor?.cancel()
        pathMonitor = nil
        seenFirstPath = false
    }

    private func pathChanged(satisfied: Bool) {
        // The first update only reports the current path; a connect is already in flight for it.
        guard seenFirstPath else { seenFirstPath = true; return }
        guard satisfied, pathMonitor != nil else { return }
        reconnectNow()
    }

    /// The app became active or the network changed: do not sit out a backoff. Backing off → cancel the wait,
    /// reset the attempt counter and dial now. Connected → one `host.ping`; reconnect if it is not answered.
    func reconnectNow() {
        guard !userClosed else { return }
        if connectionStatus != .connected, let notBefore = retryNotBefore, Date() < notBefore { return }
        switch connectionStatus {
        case .connected:
            probeConnection()
        case .connecting:
            // `reconnectTask` is non-nil only while waiting; a dial already in flight is left alone.
            guard reconnectTask != nil, let ip = directIP else { return }
            reconnectAttempt = 0
            connect(ip: ip, pin: directPIN ?? "")
        case .disconnected:
            guard let store = connectionStore, store.hasDevice else { return }
            reconnectAttempt = 0
            connect(ip: store.deviceIP, pin: store.devicePIN)
        }
    }

    private func resetBackoffWhenStable(_ generation: Int) {
        Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 30_000_000_000)
            guard let self, generation == self.connectionGeneration, self.connectionStatus == .connected else { return }
            self.reconnectAttempt = 0
        }
    }

    private func probeConnection() {
        // A push can run for a minute; a probe queued behind it would time out and close a healthy connection.
        if (host as? HostApiV1Client)?.isWaitingForSlowCommand == true { return }
        pingProbe += 1
        let probe = pingProbe
        let generation = connectionGeneration
        let sender = host
        Task { @MainActor [weak self] in
            do {
                _ = try await sender.send(.hostPing, payload: try JSONEncoder().encode(HostApiHostPingRequest()), id: nil)
                self?.pingProbe += 1
            } catch let rejection as HostApiRejection where rejection.code != "host_unreachable" {
                self?.pingProbe += 1   // a refusal still proves the host is alive
            } catch {
                self?.connectionLost(generation)
            }
        }
        Task { @MainActor [weak self] in
            // 10 s, not 4: the host answers one session's frames in order, so right after connecting the ping can
            // wait behind the startup reads; a shorter wait closed healthy sockets and looped.
            try? await Task.sleep(nanoseconds: 10_000_000_000)
            guard let self, self.pingProbe == probe else { return }
            self.connectionLost(generation)
        }
    }

    /// The socket looks dead (a network switch leaves it half-open): tear it down and dial again now.
    private func connectionLost(_ generation: Int) {
        guard generation == connectionGeneration, connectionStatus == .connected, let ip = directIP else { return }
        liveSinks.forEach { $0.connectionDropped() }
        reconnectAttempt = 0   // probe-driven only (foreground or network change), so this cannot loop
        invalidateSocket()
        connectionStatus = .disconnected
        scheduleReconnect()
    }

    private func scheduleReconnect(retryAfterMs: Int? = nil) {
        // Only the address is required: after the first pairing the PIN is gone (the host rotated it) and
        // the token in `ConnectionStore` is the credential `connect` presents.
        guard let ip = directIP else { return }
        let pin = directPIN ?? ""
        guard reconnectTask == nil else { return }
        if let ms = retryAfterMs, ms > 0 {
            retryNotBefore = Date().addingTimeInterval(Double(ms) / 1000)
        } else {
            retryNotBefore = nil
        }
        // Show "connecting" rather than a false "disconnected" while auto-retrying.
        connectionStatus = .connecting
        // First retry is immediate, then back off.
        let delay = HostApiBackoff.delayMs(attempt: reconnectAttempt, retryAfterMs: retryAfterMs)
        reconnectAttempt += 1
        reconnectTask = Task { @MainActor in
            if delay > 0 {
                try? await Task.sleep(nanoseconds: UInt64(delay) * 1_000_000)
            }
            guard !Task.isCancelled, self.directIP != nil else { return }
            self.reconnectTask = nil
            self.connect(ip: ip, pin: pin)
        }
    }
}

// MARK: — Store context

extension ConnectionService: ChatHostContext {
    var isConnected: Bool { connectionStatus == .connected }
    var selectedProjectId: String? { projectsStore?.selectedId }

    /// The project a scoped frame should name, waiting for the first `projects.list` reply when the picker is
    /// still loading. Without this the first snapshot/send went out with no project and ran under the team
    /// grant even though a project was remembered. Offline keeps the seeded choice.
    func scopedProjectId() async -> String? {
        guard isConnected, let projects = projectsStore else { return selectedProjectId }
        if !projects.state.loaded { projects.refresh() }
        return await projects.projectIdForScopedFrame()
    }

    func noteProjectRefusal(_ error: Error) -> Bool { projectsStore?.noteRefusal(error) == true }
}
