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
    /// Practice language as a BCP-47 identifier ("ja-JP"); applies from the next `start()`.
    var language: String { get set }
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
    /// Practice language (BCP-47) sent with every turn.
    var language: String { get set }
    /// Sends one question and returns the full reply. `onDelta` is called with each streamed piece of the reply as
    /// it arrives. Throws `TalkError.connectionDropped` if the link drops mid-turn.
    func send(_ text: String, onDelta: @escaping @MainActor (String) -> Void) async throws -> String
    /// Asks for the answer to a turn whose connection dropped; called once per turn. `onDelta` gets the deltas that
    /// arrive after the resume; the returned text is always the full reply.
    func resume(requestId: String, onDelta: @escaping @MainActor (String) -> Void) async throws -> String
    /// Cancels the turn in flight (`chat.cancel`).
    func cancel()
}

@MainActor
protocol TalkSpeaking: AnyObject {
    /// Practice language (BCP-47); picks the voice for utterances queued afterwards.
    var language: String { get set }
    /// Queues one utterance behind the ones already queued and returns at once.
    func enqueue(_ text: String)
    /// Returns when every queued utterance has been spoken, or `stop()` is called. Returns at once if none is queued.
    func waitUntilFinished() async
    /// Stops the voice and clears the queue.
    func stop()
}

/// One line of the on-screen conversation.
struct TalkMessage: Identifiable, Equatable {
    enum Role { case learner, partner }
    let id = UUID()
    let role: Role
    var text: String
}

@MainActor
protocol TalkTimer: AnyObject {
    /// Runs `action` once after `seconds`, unless `schedule` or `cancel` is called first.
    func schedule(after seconds: TimeInterval, _ action: @escaping @MainActor () -> Void)
    func cancel()
}

/// The hands-free loop: listen → 1.5 s without a new partial → send → speak the reply sentence by sentence while
/// it streams → listen, until Stop.
@MainActor
final class TalkController: ObservableObject {
    /// Silence that ends a turn.
    static let silenceSeconds: TimeInterval = 1.5

    @Published private(set) var state: TalkState = .idle
    @Published private(set) var transcript = ""
    @Published private(set) var lastAnswer = ""
    @Published private(set) var errorMessage: String?
    /// The conversation on screen, oldest first. The partner's last line grows while its reply streams.
    @Published private(set) var messages: [TalkMessage] = []
    /// The practice language (BCP-47, "-" separated).
    @Published private(set) var language = "en-US"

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
    /// True from the send until the reply is complete (or the turn is given up): the host is still working.
    private var streaming = false
    /// Cuts the streamed reply into sentences for the voice.
    private var splitter = TalkSentenceSplitter()
    /// Every delta of this turn so far, so the final reply can be reconciled with what was streamed.
    private var streamed = ""
    /// Whether any sentence of this turn was queued for the voice.
    private var hasQueuedSpeech = false

    init(listener: TalkListening, sender: TalkSending, speaker: TalkSpeaking, timer: TalkTimer) {
        self.listener = listener
        self.sender = sender
        self.speaker = speaker
        self.timer = timer
        listener.onTranscript = { [weak self] text in self?.heard(text) }
        listener.onFailure = { [weak self] message in self?.listeningFailed(message) }
        listener.onEnded = { [weak self] in self?.listenerEnded() }
    }

    /// Switches the practice language: stops any running turn (the next tap listens in the new language) and keeps
    /// the conversation.
    func setLanguage(_ identifier: String) {
        let normalized = identifier.replacingOccurrences(of: "_", with: "-")
        guard normalized != language else { return }
        stop()
        language = normalized
        listener.language = normalized
        sender.language = normalized
        speaker.language = normalized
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
            // The reply may still be streaming: give up the turn on the host as well as the voice.
            abandonStream()
            speaker.stop()
            startListening()
        case .sending:
            break
        }
    }

    /// Stop from any state: ends the turn, cancels a send in flight and stops the voice.
    func stop() {
        // Idle first: the listener's cancel can report an end synchronously, and that must not restart listening.
        let wasStreaming = streaming
        streaming = false
        epoch += 1
        state = .idle
        timer.cancel()
        if wasStreaming { sender.cancel() }
        sendTask?.cancel()
        sendTask = nil
        removeEmptyPartnerLine()
        listener.cancel()
        speaker.stop()
    }

    /// Starts a fresh conversation on screen (the host's new Talk session is created by the caller).
    func clearConversation() {
        stop()
        messages = []
        lastAnswer = ""
        transcript = ""
        errorMessage = nil
    }

    /// Shows the earlier lines of the current Talk session. Ignored while a turn is running.
    func showHistory(_ history: [TalkMessage]) {
        guard state == .idle else { return }
        messages = history
        lastAnswer = history.last(where: { $0.role == .partner })?.text ?? ""
    }

    /// Shows a failure from outside the turn loop (starting a new session).
    func report(_ message: String) { errorMessage = message }

    /// Cancels a reply that is still streaming on the host, so a tap on the orb never leaves it running.
    private func abandonStream() {
        guard streaming else { return }
        streaming = false
        sender.cancel()
        sendTask?.cancel()
        sendTask = nil
    }

    /// A turn that ended with no text (or only whitespace) leaves no empty partner bubble behind.
    private func removeEmptyPartnerLine() {
        if let last = messages.last, last.role == .partner, last.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { messages.removeLast() }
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
        messages.append(TalkMessage(role: .learner, text: text))
        messages.append(TalkMessage(role: .partner, text: ""))
        splitter = TalkSentenceSplitter()
        streamed = ""
        hasQueuedSpeech = false
        streaming = true
        sendTask = Task { await run(text, epoch: my) }
    }

    private func run(_ text: String, epoch my: Int) async {
        do {
            let reply = try await deliver(text, epoch: my)
            guard my == epoch else { return }
            streaming = false
            finishReply(reply)
            await finishSpeaking(epoch: my)
        } catch {
            guard my == epoch else { return }
            streaming = false
            removeEmptyPartnerLine()
            speaker.stop()
            errorMessage = error.localizedDescription
            state = .idle
        }
    }

    /// One replay after a dropped connection; a second failure is reported as no answer.
    private func deliver(_ text: String, epoch my: Int) async throws -> String {
        let onDelta: @MainActor (String) -> Void = { [weak self] delta in self?.received(delta, epoch: my) }
        do {
            return try await sender.send(text, onDelta: onDelta)
        } catch TalkError.connectionDropped(let requestId) {
            do {
                return try await sender.resume(requestId: requestId, onDelta: onDelta)
            } catch {
                throw TalkError.noAnswer
            }
        }
    }

    /// One streamed piece of the reply: it grows the partner's line and any finished sentence goes to the voice.
    private func received(_ delta: String, epoch my: Int) {
        guard my == epoch else { return }
        streamed += delta
        setPartnerLine(streamed)
        queueSpeech(splitter.push(delta))
    }

    /// The reply is complete. It is the truth: anything the deltas missed (a gap while the link was down) is
    /// spoken now, then the last, unfinished sentence.
    private func finishReply(_ reply: String) {
        // Safety net: if the stream is not a prefix of the final reply, nothing is re-spoken; the bubble shows the
        // final text and only the sentence still buffered in the splitter is flushed.
        if reply.hasPrefix(streamed), reply.count > streamed.count {
            queueSpeech(splitter.push(String(reply.dropFirst(streamed.count))))
        }
        queueSpeech(splitter.flush())
        streamed = reply
        guard !reply.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            // An empty reply leaves no "…" bubble behind.
            lastAnswer = ""
            removeEmptyPartnerLine()
            return
        }
        lastAnswer = reply
        setPartnerLine(reply)
    }

    private func setPartnerLine(_ text: String) {
        guard let last = messages.indices.last, messages[last].role == .partner else { return }
        messages[last].text = text
    }

    private func queueSpeech(_ sentences: [String]) {
        for sentence in sentences {
            let spoken = SpokenText.plain(sentence)
            guard !spoken.isEmpty else { continue }
            if state == .sending { state = .speaking }
            hasQueuedSpeech = true
            speaker.enqueue(spoken)
        }
    }

    /// Waits for the queued sentences to be spoken, then listens again. The microphone stays off until then.
    private func finishSpeaking(epoch my: Int) async {
        if hasQueuedSpeech { await speaker.waitUntilFinished() }
        guard my == epoch, state == .speaking || !hasQueuedSpeech else { return }
        startListening()
    }
}
