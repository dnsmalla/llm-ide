import Foundation
import Combine
import SharedProtocol

/// The Talk server's pairing, connection and turn loop, built once by `AppModel` and handed to the Talk tab.
@MainActor
final class TalkService: ObservableObject {
    let store: ConnectionStore
    let connection: ConnectionService
    let sender: HostTalkSender
    let controller: TalkController
    /// Languages Talk can hear and speak; empty until computed once, off the main thread.
    @Published private(set) var languages: [TalkLanguage] = []
    @Published private(set) var language = TalkLanguages.defaultId

    init(store: ConnectionStore, connection: ConnectionService) {
        self.store = store
        self.connection = connection
        let sender = HostTalkSender(store: store, connection: connection)
        self.sender = sender
        controller = TalkController(listener: SpeechTalkListener(), sender: sender,
                                    speaker: SpeechTalkSpeaker(), timer: TaskTalkTimer())
        let stored = UserDefaults.standard.string(forKey: TalkLanguages.storageKey) ?? TalkLanguages.defaultId
        applyLanguage(stored)
        Task { @MainActor in
            let found = await Task.detached { TalkLanguages.supported() }.value
            languages = found
            // A stored language that is no longer supported falls back to English.
            if !found.isEmpty, !found.contains(where: { $0.id == language }) { setLanguage(TalkLanguages.defaultId) }
        }
    }

    /// The user's pick: stored, and applied to the listener, voice and sender (a running turn stops).
    func setLanguage(_ identifier: String) {
        UserDefaults.standard.set(identifier, forKey: TalkLanguages.storageKey)
        applyLanguage(identifier)
    }

    private func applyLanguage(_ identifier: String) {
        controller.setLanguage(identifier)
        language = controller.language
    }

    /// Refreshes the Talk session list (surface "talk") over the Talk connection, dialling it if needed.
    func refreshSessions() async {
        guard !store.hostApiToken.isEmpty, (try? await sender.connectIfNeeded()) != nil else { return }
        // The host's capability list can land a moment after the connection reports ready: wait for it, briefly.
        var waits = 0
        while connection.hostCapabilities == nil, waits < 30 {
            try? await Task.sleep(nanoseconds: 50_000_000)
            waits += 1
        }
        // A host that does not serve reads has nothing to list; the sessions screen says so.
        if connection.hostCapabilities != nil, !connection.servesV1Read { return }
        await connection.reads.refresh()
    }

    /// The earlier lines of the current Talk session (the one the host marks `phoneChat`): empty when there is
    /// none, nil when it could not be read, so a failed read never wipes what is on screen.
    func loadCurrentMessages() async -> [TalkMessage]? {
        await refreshSessions()
        let reads = connection.reads
        guard connection.servesV1Read, reads.state.error == nil else { return nil }
        guard let current = reads.state.sessions.first(where: { $0.phoneChat == true }) else { return [] }
        await reads.open(id: current.id, title: current.title)
        defer { reads.close() }
        guard let open = reads.state.open, open.id == current.id else { return nil }
        return open.messages.compactMap {
            switch $0.role {
            case "user": return TalkMessage(role: .learner, text: $0.content)
            case "assistant": return TalkMessage(role: .partner, text: $0.content)
            default: return nil
            }
        }
    }

    /// `chat.new` for Talk: the host starts a fresh Talk session and the screen's conversation is cleared.
    func startNewSession() async {
        controller.stop()
        guard !store.hostApiToken.isEmpty else { return controller.report(TalkError.notPaired.errorDescription ?? "") }
        do {
            try await sender.connectIfNeeded()
            _ = try await connection.host.send(.chatNew, HostApiChatNewRequest(surface: "talk"), as: HostApiChatNewResult.self)
            controller.clearConversation()
        } catch is CancellationError {
            return
        } catch let rejection as HostApiRejection {
            controller.report(rejection.message)
        } catch {
            controller.report(error.localizedDescription)
        }
    }
}

/// Talk's turns over the Talk pairing's own connection. It makes the same Host API v1 calls the Ask chat makes
/// (`chat.send`, `chat.resume`, `chat.cancel`) with no project id, so it is the global phone chat. The reply
/// arrives as `chat.delta` events named by the command id, ended by `chat.done` (see `handle`).
@MainActor
final class HostTalkSender: TalkSending, HostEventSink {
    /// One reply in flight. `outcome` is set once and the waiter is resumed once, whichever arrives first:
    /// the events, the send's own reply, a drop, or Stop.
    private final class Turn {
        let id: String
        var reply = ""
        var outcome: Result<String, Error>?
        var waiter: CheckedContinuation<String, Error>?
        /// Ends the turn if the host goes quiet; re-armed on every delta.
        var watchdog: Task<Void, Never>?
        /// Receives each streamed delta; dropped when the turn ends so a late event speaks nothing.
        var onDelta: (@MainActor (String) -> Void)?
        /// UTF-16 length of the reply text already handed to `onDelta` (additive across deltas).
        var delivered = 0
        init(id: String) { self.id = id }
    }

    /// How long a send or resume waits for the handshake before the turn fails as unreachable.
    private static let connectTimeoutNanos: UInt64 = 12_000_000_000
    /// How long a turn may go without a delta or done before it is given up and cancelled on the host.
    private static let replyIdleNanos: UInt64 = 90_000_000_000

    var language = "en-US"
    private let store: ConnectionStore
    private let connection: ConnectionService
    private var current: Turn?
    /// The last turn started by `send`, kept after it ends so `resume` knows how much of it the caller already got.
    private var lastSent: Turn?

    init(store: ConnectionStore, connection: ConnectionService) {
        self.store = store
        self.connection = connection
        // Events from the Talk connection reach this sink; the Ask chat's sinks are on the desktop connection.
        connection.registerSink(self)
    }

    // MARK: — TalkSending

    func send(_ text: String, onDelta: @escaping @MainActor (String) -> Void) async throws -> String {
        guard !store.hostApiToken.isEmpty else { throw TalkError.notPaired }
        try await connectIfNeeded()
        // Stop during the dial must not send chat.send afterwards.
        try Task.checkCancellation()
        // The command id is the requestId the host names in every event, so a dropped turn can be resumed by it.
        let turn = Turn(id: UUID().uuidString)
        turn.onDelta = onDelta
        current = turn
        lastSent = turn
        Task { @MainActor in
            do {
                // Surface "talk": the host answers with its fast conversation profile and needs no compose grant.
                let result = try await self.connection.host.send(
                    .chatSend, HostApiChatSendRequest(language: language, surface: "talk", text: text), id: turn.id, as: HostApiChatSendResult.self)
                if result.accepted { self.armWatchdog(turn) } else { self.finish(turn, .failure(TalkError.noAnswer)) }
            } catch let rejection as HostApiRejection where rejection.code == "host_unreachable" {
                // The host may or may not have the turn; the caller resumes it by id.
                self.finish(turn, .failure(TalkError.connectionDropped(requestId: turn.id)))
            } catch let rejection as HostApiRejection where rejection.code == "busy" {
                // The previous turn is still being cancelled on the host.
                self.finish(turn, .failure(TalkError.busy))
            } catch {
                self.finish(turn, .failure(TalkError.noAnswer))
            }
        }
        return try await wait(turn)
    }

    /// `chat.resume`: the host's kept outcome. `running` means the turn is still streaming, so the rest of the
    /// reply is awaited from the events. Any other state, or a failure, is no answer.
    func resume(requestId: String, onDelta: @escaping @MainActor (String) -> Void) async throws -> String {
        guard !store.hostApiToken.isEmpty else { throw TalkError.notPaired }
        try await connectIfNeeded()
        // Stop during the dial must not send chat.resume afterwards.
        try Task.checkCancellation()
        let turn = Turn(id: requestId)
        turn.onDelta = onDelta
        turn.delivered = lastSent?.id == requestId ? lastSent?.delivered ?? 0 : 0
        current = turn
        do {
            let result = try await connection.host.send(
                .chatResume, HostApiChatResumeRequest(requestId: requestId), as: HostApiChatResumeResult.self)
            switch result.state {
            case "done": finish(turn, .success(result.text ?? turn.reply))
            // `text` is the full reply so far. The part the caller has not seen (the gap while the link was down)
            // goes out as one delta, so the caller's stream stays contiguous; later deltas append.
            case "running":
                turn.reply = result.text ?? turn.reply
                deliverMissing(turn)
                armWatchdog(turn)
            default: finish(turn, .failure(TalkError.noAnswer))
            }
        } catch {
            finish(turn, .failure(TalkError.noAnswer))
        }
        return try await wait(turn)
    }

    /// Stop: frees the caller at once and asks the host to cancel the turn. The host's answering error arrives
    /// with no open turn and is dropped.
    func cancel() {
        guard let turn = current else { return }
        finish(turn, .failure(CancellationError()))
        sendCancel()
    }

    // MARK: — HostEventSink (routed by ConnectionService)

    func handle(_ event: HostEvent) {
        guard case .event(let kind, let payload, let replyTo) = event, let turn = current else { return }
        let decoder = JSONDecoder()
        switch kind {
        case .chatDelta:
            guard replyTo == turn.id, let delta = try? decoder.decode(HostApiChatDeltaEvent.self, from: payload) else { return }
            turn.reply += delta.text
            turn.delivered += delta.text.utf16.count
            turn.onDelta?(delta.text)
            armWatchdog(turn)
        case .chatDone:
            guard let done = try? decoder.decode(HostApiChatDoneEvent.self, from: payload), done.requestId == turn.id else { return }
            finish(turn, .success(turn.reply))
        case .chatError:
            guard replyTo == turn.id else { return }
            finish(turn, .failure(TalkError.noAnswer))
        default:
            return
        }
    }

    /// The link dropped with a turn in flight: the host keeps it, so the caller resumes it by id.
    func connectionDropped() {
        guard let turn = current else { return }
        finish(turn, .failure(TalkError.connectionDropped(requestId: turn.id)))
    }

    /// Nil is a whole-connection teardown (disconnect or a refusal): the same resume-by-id path applies.
    func handleChatError(commandId: String?) {
        guard let turn = current, commandId == nil || commandId == turn.id else { return }
        finish(turn, .failure(commandId == nil ? TalkError.connectionDropped(requestId: turn.id) : TalkError.noAnswer))
    }

    func clearPendingPrompts() {}

    func resetForNewDevice() {
        if let turn = current { finish(turn, .failure(TalkError.noAnswer)) }
    }

    // MARK: — Turn bookkeeping

    private func finish(_ turn: Turn, _ outcome: Result<String, Error>) {
        guard turn.outcome == nil else { return }
        turn.outcome = outcome
        turn.onDelta = nil
        if current === turn { current = nil }
        turn.watchdog?.cancel()
        turn.watchdog = nil
        turn.waiter?.resume(with: outcome)
        turn.waiter = nil
    }

    /// (Re)starts the idle timer: a turn with no delta or done for `replyIdleNanos` is given up and cancelled on the host.
    private func armWatchdog(_ turn: Turn) {
        guard turn.outcome == nil else { return }
        turn.watchdog?.cancel()
        turn.watchdog = Task { @MainActor in
            try? await Task.sleep(nanoseconds: Self.replyIdleNanos)
            guard !Task.isCancelled, turn.outcome == nil else { return }
            self.finish(turn, .failure(TalkError.noAnswer))
            self.sendCancel()
        }
    }

    /// Hands `onDelta` whatever part of `turn.reply` it has not received yet.
    private func deliverMissing(_ turn: Turn) {
        let total = turn.reply.utf16.count
        guard total > turn.delivered else { return }
        let start = turn.reply.utf16.index(turn.reply.utf16.startIndex, offsetBy: turn.delivered)
        let missing = String(turn.reply[start...])
        turn.delivered = total
        turn.onDelta?(missing)
    }

    /// Asks the host to stop the turn. Its answer arrives with no open turn and is dropped.
    private func sendCancel() {
        Task { @MainActor in
            _ = try? await self.connection.host.send(.chatCancel, HostApiChatCancelRequest(), as: HostApiChatCancelResult.self)
        }
    }

    private func wait(_ turn: Turn) async throws -> String {
        if let outcome = turn.outcome { return try outcome.get() }
        return try await withCheckedThrowingContinuation { turn.waiter = $0 }
    }

    // MARK: — Connection

    /// Dials the Talk server if it is not live and waits for the handshake; a failed or slow dial throws
    /// `unreachable`. Stop (task cancellation) ends the wait at once, closes the dial and throws `CancellationError`.
    /// This does not retry the turn. The connection may redial after a drop while paired, and Unpair disconnects it.
    func connectIfNeeded() async throws {
        if connection.connectionStatus == .connected { return }
        connection.connect(ip: store.deviceIP, pin: store.devicePIN)
        let gate = DialGate()
        let ready = await withTaskCancellationHandler {
            await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
                gate.begin(continuation)
                gate.subscription = connection.$connectionStatus.sink { status in
                    switch status {
                    case .connected: gate.settle(true)
                    case .disconnected: gate.settle(false)
                    case .connecting: break
                    }
                }
                Task { @MainActor in
                    try? await Task.sleep(nanoseconds: Self.connectTimeoutNanos)
                    gate.settle(false)
                }
            }
        } onCancel: {
            Task { @MainActor in gate.settle(false) }
        }
        if Task.isCancelled {
            if !ready { connection.closeConnection() }
            throw CancellationError()
        }
        guard ready else {
            connection.closeConnection()
            throw TalkError.unreachable
        }
    }
}

/// One dial's wait: resumed once, by the first of connected, disconnected, the timeout or Stop. A settle that comes
/// before `begin` (Stop already pressed) is kept and resumes the waiter as soon as it begins.
@MainActor
final class DialGate {
    /// A sink that settles while it is being attached (the dial already failed) is cancelled as soon as it is stored.
    var subscription: AnyCancellable? { didSet { if result != nil { subscription?.cancel() } } }
    private var continuation: CheckedContinuation<Bool, Never>?
    private var result: Bool?

    func begin(_ continuation: CheckedContinuation<Bool, Never>) {
        if let result { continuation.resume(returning: result) } else { self.continuation = continuation }
    }

    func settle(_ value: Bool) {
        guard result == nil else { return }
        result = value
        subscription?.cancel()
        subscription = nil
        continuation?.resume(returning: value)
        continuation = nil
    }
}
