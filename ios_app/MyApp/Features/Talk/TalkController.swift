import Foundation

/// Talk's turn states. The microphone is on only in `.listening`.
enum TalkState: Equatable { case idle, listening, sending, speaking }

/// Talk's failures. The description is shown to the user as is.
enum TalkError: LocalizedError {
    /// The connection dropped with a turn in flight; `requestId` lets the server replay that turn's answer.
    case connectionDropped(requestId: String)
    case unreachable
    case notPaired
    case noAnswer
    /// The host refused a new turn while the previous one is still being cancelled.
    case busy

    var errorDescription: String? {
        switch self {
        case .connectionDropped: return "The connection dropped."
        case .unreachable: return "Can't reach the Talk server. Is Tailscale on?"
        case .notPaired: return "Pair a Talk server first: Settings on your computer → Phone and browser, with Phone Talk over Tailscale on."
        case .noAnswer: return "The server did not answer."
        case .busy: return "Still stopping the last answer. Try again in a moment."
        }
    }
}

@MainActor
protocol TalkListening: AnyObject {
    var isActive: Bool { get }
    /// Called with each new transcript while listening.
    var onTranscript: ((String) -> Void)? { get set }
    /// Called when recognition stops by itself (permission refused, recognizer error).
    var onFailure: ((String) -> Void)? { get set }
    /// Called when recognition ends by itself without an error (silence, final result), not from `finish()`/`cancel()`.
    var onEnded: (() -> Void)? { get set }
    func start()
    /// Stops capture and returns the final transcript. The microphone is off when this returns.
    func finish() async -> String
    func cancel()
}

@MainActor
protocol TalkSending: AnyObject {
    /// Sends one question and returns the reply. Throws `TalkError.connectionDropped` if the link drops mid-turn.
    func send(_ text: String) async throws -> String
    /// Asks for the answer to a turn whose connection dropped; called once per turn.
    func resume(requestId: String) async throws -> String
    /// Cancels the turn in flight (`chat.cancel`).
    func cancel()
}

@MainActor
protocol TalkSpeaking: AnyObject {
    /// Returns when the speech ends or `stop()` is called.
    func speak(_ text: String) async
    func stop()
}

@MainActor
protocol TalkTimer: AnyObject {
    /// Runs `action` once after `seconds`, unless `schedule` or `cancel` is called first.
    func schedule(after seconds: TimeInterval, _ action: @escaping @MainActor () -> Void)
    func cancel()
}

/// The hands-free loop: listen → 1.5 s without a new partial → send → speak the reply → listen, until Stop.
@MainActor
final class TalkController: ObservableObject {
    /// Silence that ends a turn.
    static let silenceSeconds: TimeInterval = 1.5

    @Published private(set) var state: TalkState = .idle
    @Published private(set) var transcript = ""
    @Published private(set) var lastAnswer = ""
    @Published private(set) var errorMessage: String?

    private let listener: TalkListening
    private let sender: TalkSending
    private let speaker: TalkSpeaking
    private let timer: TalkTimer
    private var sendTask: Task<Void, Never>?
    /// Bumped on every turn change. A late await from an older turn sees a different value and does nothing.
    private var epoch = 0
    /// True while a turn is being closed, so a second tap or timer tick cannot finish the recognizer twice.
    private var ending = false
    /// Turns in a row that ended with no speech. Two in a row go idle without an error.
    private var emptyEndings = 0

    init(listener: TalkListening, sender: TalkSending, speaker: TalkSpeaking, timer: TalkTimer) {
        self.listener = listener
        self.sender = sender
        self.speaker = speaker
        self.timer = timer
        listener.onTranscript = { [weak self] text in self?.heard(text) }
        listener.onFailure = { [weak self] message in self?.listeningFailed(message) }
        listener.onEnded = { [weak self] in self?.listenerEnded() }
    }

    /// The one mic button. Idle: start listening. Listening: send what was heard now. Speaking: stop the
    /// voice and listen. Sending: nothing (Stop cancels the turn).
    func tap() {
        switch state {
        case .idle:
            errorMessage = nil
            emptyEndings = 0
            startListening()
        case .listening:
            endTurn()
        case .speaking:
            speaker.stop()
            startListening()
        case .sending:
            break
        }
    }

    /// Stop from any state: ends the turn, cancels a send in flight and stops the voice.
    func stop() {
        // Idle first: the listener's cancel can report an end synchronously, and that must not restart listening.
        let wasSending = state == .sending
        epoch += 1
        state = .idle
        timer.cancel()
        if wasSending { sender.cancel() }
        sendTask?.cancel()
        sendTask = nil
        listener.cancel()
        speaker.stop()
    }

    /// Listens without a silence timer: the window opens only once speech has been heard.
    private func startListening() {
        epoch += 1
        state = .listening
        transcript = ""
        timer.cancel()
        listener.start()
    }

    /// A new partial restarts the silence window. A blank partial is not speech and does not arm it.
    private func heard(_ text: String) {
        guard state == .listening, !ending, text != transcript else { return }
        transcript = text
        guard hasSpeech(text) else { return }
        timer.schedule(after: Self.silenceSeconds) { [weak self] in self?.endTurn() }
    }

    private func hasSpeech(_ text: String) -> Bool {
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func listeningFailed(_ message: String) {
        guard state == .listening else { return }
        errorMessage = message
        stop()
    }

    /// The recognizer ended by itself. With speech heard, the turn closes now; without, it is a no-speech turn.
    private func listenerEnded() {
        guard state == .listening, !ending else { return }
        if hasSpeech(transcript) { endTurn() } else { noSpeech() }
    }

    /// Listens once more after a turn with no speech. A second such turn in a row goes idle without an error.
    private func noSpeech() {
        emptyEndings += 1
        if emptyEndings >= 2 { stop() } else { startListening() }
    }

    private func endTurn() {
        Task { await closeTurn() }
    }

    /// Takes the final transcript and sends it. Empty speech keeps listening.
    private func closeTurn() async {
        guard state == .listening, !ending else { return }
        ending = true
        defer { ending = false }
        timer.cancel()
        let my = epoch
        let heard = (await listener.finish()).trimmingCharacters(in: .whitespacesAndNewlines)
        guard my == epoch, state == .listening else { return }
        guard !heard.isEmpty else { noSpeech(); return }
        emptyEndings = 0
        transcript = heard
        send(heard)
    }

    private func send(_ text: String) {
        epoch += 1
        let my = epoch
        state = .sending
        sendTask = Task { await run(text, epoch: my) }
    }

    private func run(_ text: String, epoch my: Int) async {
        do {
            let reply = try await deliver(text)
            guard my == epoch else { return }
            lastAnswer = reply
            await speak(reply, epoch: my)
        } catch {
            guard my == epoch else { return }
            errorMessage = error.localizedDescription
            state = .idle
        }
    }

    /// One replay after a dropped connection; a second failure is reported as no answer.
    private func deliver(_ text: String) async throws -> String {
        do {
            return try await sender.send(text)
        } catch TalkError.connectionDropped(let requestId) {
            do {
                return try await sender.resume(requestId: requestId)
            } catch {
                throw TalkError.noAnswer
            }
        }
    }

    private func speak(_ reply: String, epoch my: Int) async {
        state = .speaking
        await speaker.speak(SpokenText.plain(reply))
        guard my == epoch, state == .speaking else { return }
        startListening()
    }
}
