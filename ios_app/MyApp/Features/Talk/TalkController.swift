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
    /// Called with each new transcript while listening.
    var onTranscript: ((String) -> Void)? { get set }
    /// Called when recognition stops by itself (permission refused, recognizer error).
    var onFailure: ((String) -> Void)? { get set }
    /// Called when recognition ends by itself without an error (silence, final result), not from `finish()`/`cancel()`.
    var onEnded: (() -> Void)? { get set }
    /// Called with the normalised microphone level (0...1) of each captured buffer while listening.
    var onLevel: ((Float) -> Void)? { get set }
    /// Barge-in: the session is shared with the voice (play-and-record). Set from `interruptBySpeaking`.
    var voiceSession: Bool { get set }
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
    /// Barge-in: the session is shared with the microphone (play-and-record). Set from `interruptBySpeaking`.
    var voiceSession: Bool { get set }
    /// Called when an utterance actually starts playing.
    var onUtteranceStarted: (() -> Void)? { get set }
    /// Called (asynchronously) when the voice cannot play, e.g. the audio session could not be set up.
    var onFailure: ((String) -> Void)? { get set }
}

/// Haptic and other UI hooks. The controller only reports these; it does not know about haptics.
enum TalkEvent: Equatable { case startedListening, endedTurn, startedSpeaking, interrupted }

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

/// The hands-free loop: listen → silence (adaptive, see `TalkEndpointing`) → send → speak the reply sentence by
/// sentence while it streams → listen, until Stop. With `interruptBySpeaking`, the mic stays open while the reply
/// plays and the user can speak over it.
@MainActor
final class TalkController: ObservableObject {
    /// Silence that ends a turn when the transcript says nothing about it (see `TalkEndpointing`).
    static let silenceSeconds: TimeInterval = TalkEndpointing.defaultSeconds
    /// Recognizer output ignored right after each utterance starts: the voice's own echo.
    static let echoGuardSeconds: TimeInterval = 0.4
    /// Silence before a recognizer result that counts as a new segment (see `TalkTurnText`).
    static let segmentPauseSeconds: TimeInterval = 0.8
    /// Barge-in restarts of the mic within one reply; a recognizer that keeps failing to start must not loop.
    private static let maxMonitorRestarts = 5

    @Published private(set) var state: TalkState = .idle {
        didSet { if state != .listening, level != 0 { level = 0 } }
    }
    /// Smoothed microphone level (0...1) while listening, 0 otherwise.
    @Published private(set) var level: Float = 0
    /// Muted: the mic is off and nothing is heard or sent. The turn and the state stay.
    @Published private(set) var isMuted = false
    @Published private(set) var transcript = ""
    /// The words of this turn, collected across recognizer results (see `TalkTurnText`).
    private var turn = TalkTurnText()
    /// When the last recognizer partial arrived, on the controller's clock.
    private var lastPartialAt: TimeInterval = 0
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
    /// Barge-in: the mic is open while the reply plays.
    private var monitoring = false
    private var monitorRestarts = 0
    /// The recognizer output is the voice's echo until this clock time (set when an utterance starts).
    private var echoGuardUntil: TimeInterval = 0
    /// The voice's words for this reply, flattened, and the index in them where each queued utterance starts.
    private var spokenWords: [String] = []
    private var utteranceStarts: [Int] = []
    /// Index into `spokenWords` where the mic last (re)opened during this reply: echo is matched from there on.
    private var monitorOpenAt = 0
    /// The sentence being spoken now (index into `utteranceStarts`), -1 before the first one starts.
    private var playingIndex = -1
    /// True when the mic (re)opened mid-sentence: its echo may start anywhere in the sentence being spoken.
    private var monitorFreeStart = false
    /// The barge-in mic gave up (restart budget used up or failed); it is retried at the next sentence.
    private var monitorMicDown = false
    /// Normalised words of the recognizer's transcript that were the voice's echo at a barge-in; dropped from later partials.
    private var echoKeys: [String] = []
    private let clock: () -> TimeInterval

    /// Speak over the reply to stop it (the mic stays open while the reply plays). Persisted by the UI.
    var interruptBySpeaking = false {
        didSet {
            listener.voiceSession = interruptBySpeaking
            speaker.voiceSession = interruptBySpeaking
            if !interruptBySpeaking { stopMonitoring() }
        }
    }
    /// Turn events for the UI (haptics).
    var onEvent: ((TalkEvent) -> Void)?

    init(listener: TalkListening, sender: TalkSending, speaker: TalkSpeaking, timer: TalkTimer,
         clock: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) {
        self.listener = listener
        self.sender = sender
        self.speaker = speaker
        self.timer = timer
        self.clock = clock
        listener.onTranscript = { [weak self] text in self?.heard(text) }
        listener.onFailure = { [weak self] message in self?.listeningFailed(message) }
        listener.onEnded = { [weak self] in self?.listenerEnded() }
        listener.onLevel = { [weak self] raw in self?.heardLevel(raw) }
        speaker.onUtteranceStarted = { [weak self] in self?.utteranceStarted() }
        speaker.onFailure = { [weak self] message in self?.speakingFailed(message) }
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
            guard !isMuted else { return }
            endTurn()
        case .speaking:
            // The reply may still be streaming: give up the turn on the host as well as the voice.
            onEvent?(.interrupted)
            abandonStream()
            stopMonitoring()
            speaker.stop()
            startListening()
        case .sending:
            break
        }
    }

    /// Stop from any state: ends the turn, cancels a send in flight and stops the voice.
    func stop() {
        // Idle first: the listener's cancel can report an end synchronously, and that must not restart listening.
        turn.reset()
        transcript = ""
        let wasStreaming = streaming
        streaming = false
        epoch += 1
        state = .idle
        timer.cancel()
        if wasStreaming { sender.cancel() }
        sendTask?.cancel()
        sendTask = nil
        removeEmptyPartnerLine()
        monitoring = false
        monitorMicDown = false
        listener.cancel()
        speaker.stop()
    }

    /// Stop and forget the mute (the end of the Talk session).
    func end() {
        stop()
        isMuted = false
    }

    /// Mutes or unmutes the mic. Muted: nothing is heard or sent, the turn stays open (its words so far are dropped).
    /// Unmuted during a listening turn: listening resumes fresh. Muting while the reply plays only stops barge-in.
    func toggleMute() {
        isMuted.toggle()
        timer.cancel()
        if isMuted {
            level = 0
            if state == .listening {
                turn.reset()
                transcript = ""
                listener.cancel()
            } else {
                stopMonitoring()
            }
        } else {
            switch state {
            case .listening: startListening()
            case .speaking: if interruptBySpeaking { startMonitoring() }
            case .idle, .sending: break
            }
        }
    }

    /// Starts a fresh conversation on screen (the host's new Talk session is created by the caller).
    func clearConversation() {
        stop()
        messages = []
        transcript = ""
        errorMessage = nil
    }

    /// Shows the earlier lines of the current Talk session. Ignored while a turn is running.
    func showHistory(_ history: [TalkMessage]) {
        guard state == .idle else { return }
        messages = history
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

    /// Listens without a silence timer: the window opens only once speech has been heard. Muted: no mic.
    private func startListening() {
        epoch += 1
        state = .listening
        turn.reset()
        transcript = ""
        echoKeys = []
        timer.cancel()
        guard !isMuted else { return }
        onEvent?(.startedListening)
        listener.start()
    }

    /// Barge-in: the mic runs while the reply plays. Its output is ignored for a moment after each utterance starts.
    private func startMonitoring() {
        guard !monitoring, !isMuted else { return }
        monitoring = true
        monitorMicDown = false
        openMonitorWindow()
        listener.start()
    }

    private func stopMonitoring() {
        guard monitoring else { return }
        monitoring = false
        monitorMicDown = false
        listener.cancel()
    }

    /// The echo window of a (re)opened mic: from the sentence being spoken, or from the words queued so far if none is.
    private func openMonitorWindow() {
        let playing = playingIndex >= 0 && playingIndex < utteranceStarts.count
        // Nothing played yet in this reply: the window starts at sentence 0, so its echo still counts as the voice's.
        monitorOpenAt = playing ? utteranceStarts[playingIndex] : 0
        monitorFreeStart = playing
    }

    /// A new partial restarts the silence window. A blank partial is not speech and does not arm it.
    private func heard(_ text: String) {
        guard !isMuted, !ending else { return }
        switch state {
        case .listening:
            // A blank partial is not speech: it neither erases the turn nor re-arms the silence window.
            let partial = withoutEcho(text)
            guard hasSpeech(partial) else { return }
            let now = clock()
            let afterPause = now - lastPartialAt >= Self.segmentPauseSeconds
            // The pause clock moves only when the WORDS change: a punctuation-only or repeated partial during the
            // silence must not make the next fresh segment look like a revision of the earlier text.
            if TalkTurnText.keys(partial) != TalkTurnText.keys(turn.current) { lastPartialAt = now }
            // Compared cleaned to cleaned, so a whitespace-only change does not re-arm the window.
            guard TalkTurnText.clean(partial) != turn.current else { return }
            turn.update(partial, afterPause: afterPause)
            transcript = turn.full
            armSilence(turn.full)
        case .speaking:
            guard monitoring, clock() >= echoGuardUntil else { return }
            let (echo, rest) = leadingEcho(text)
            guard !rest.isEmpty, !isEcho(rest), isInterruption(rest) else { return }
            bargeIn(echo: echo, rest: rest)
        case .idle, .sending:
            return
        }
    }

    private func armSilence(_ text: String) {
        timer.schedule(after: TalkEndpointing.silenceWindow(for: text)) { [weak self] in self?.endTurn() }
    }

    private func hasSpeech(_ text: String) -> Bool {
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func listeningFailed(_ message: String) {
        // The barge-in mic failing mid-reply is not fatal: it is tried again at the next sentence.
        if state == .speaking, monitoring {
            monitorMicDown = true
            return
        }
        guard state == .listening else { return }
        errorMessage = message
        stop()
    }

    /// The user spoke over the reply: the voice stops, the reply is given up, and the words after the echo start the turn.
    private func bargeIn(echo: [String], rest: String) {
        epoch += 1
        monitoring = false
        onEvent?(.interrupted)
        abandonStream()
        speaker.stop()
        state = .listening
        emptyEndings = 0
        echoKeys = echo
        turn.seed(rest)
        // The seed is the latest text: a partial right after it is a revision, not a fresh segment after a pause.
        lastPartialAt = clock()
        transcript = turn.full
        if hasSpeech(rest) { armSilence(rest) }
    }

    /// Starts the echo guard: the recognizer output is the voice's own for a moment after each utterance starts.
    /// The restart budget is per utterance, so a config change during one utterance can restart the mic once.
    private func utteranceStarted() {
        let next = playingIndex + 1
        guard next < utteranceStarts.count else { return }
        playingIndex = next
        echoGuardUntil = clock() + Self.echoGuardSeconds
        monitorRestarts = 0
        monitorFreeStart = false
        guard monitoring else { return }
        if monitorMicDown {
            // One fresh try per sentence once the mic gave up: the reply must not go on without barge-in for good.
            monitorMicDown = false
            monitorOpenAt = utteranceStarts[next]
            listener.start()
        }
    }

    /// The voice cannot play: the failure is shown and the turn ends.
    private func speakingFailed(_ message: String) {
        errorMessage = message
        stop()
    }

    /// Throttled: the meter publishes only a visible step, and 0 once (not on every buffer).
    private func heardLevel(_ raw: Float) {
        guard state == .listening, !isMuted else {
            if level != 0 { level = 0 }
            return
        }
        let next = level + (raw - level) * (raw > level ? 0.6 : 0.2)
        // Silence (raw 0) keeps publishing the decay, so the meter reaches exactly 0 instead of stalling just above it.
        if next < 0.02 {
            if level != 0 { level = 0 }
        } else if abs(next - level) > 0.02 || raw == 0 {
            level = next
        }
    }

    /// Recognizer output made only of the voice's own words is not the user.
    private func isEcho(_ text: String) -> Bool {
        let keys = Self.tokens(text).map(\.key)
        return keys.isEmpty || isVoiceEcho(keys)
    }

    /// True when `keys` are the voice's own words that the sentence being spoken now contains: a run that lies in the
    /// playing sentence (it may reach into the words before it, from the point the mic opened). Matching starts at
    /// the mic's open point or at a sentence start after it, so a user answer that repeats an earlier phrase is not echo.
    private func isVoiceEcho(_ keys: [String]) -> Bool {
        guard !keys.isEmpty, playingIndex >= 0, playingIndex < utteranceStarts.count else { return false }
        let playStart = utteranceStarts[playingIndex]
        let playEnd = playingIndex + 1 < utteranceStarts.count ? utteranceStarts[playingIndex + 1] : spokenWords.count
        let starts: [Int] = monitorFreeStart
            ? Array(playStart..<max(playStart, playEnd))
            : Array(Set([monitorOpenAt] + utteranceStarts.filter { $0 >= monitorOpenAt }))
        return starts.contains { start in
            let end = start + keys.count
            return end <= playEnd && end > playStart && Array(spokenWords[start..<end]) == keys
        }
    }

    /// Enough new words for a deliberate interruption: two words, or four Japanese characters. Words the voice has
    /// already said do not count, so a recognizer mistake on the echo ("should" heard as "shoot") cannot interrupt.
    private func isInterruption(_ text: String) -> Bool {
        let window = Array(spokenWords[min(monitorOpenAt, spokenWords.count)...])
        let keys = Self.tokens(text).map(\.key)
        let heardBefore = Set(window)
        let alreadySaid = Self.cjkSaid(keys, in: window)
        let fresh = keys.indices.filter { index in
            Self.isCJKKey(keys[index]) ? !alreadySaid.contains(index) : !heardBefore.contains(keys[index])
        }.map { keys[$0] }
        return Self.isLongEnough(fresh)
    }

    /// The Japanese characters (by index in `keys`) that lie inside a run of three or more, in order, that the voice
    /// has already said. A single character or a short common particle is not enough to count as said.
    static func cjkSaid(_ keys: [String], in window: [String]) -> Set<Int> {
        var said = Set<Int>()
        for start in keys.indices where isCJKKey(keys[start]) {
            var end = start
            while end < keys.count, isCJKKey(keys[end]) { end += 1 }
            for stop in stride(from: start + 3, through: end, by: 1) where containsRun(Array(keys[start..<stop]), in: window) {
                said.formUnion(start..<stop)
            }
        }
        return said
    }

    /// True when `run` occurs as one contiguous piece of `words`.
    static func containsRun(_ run: [String], in words: [String]) -> Bool {
        guard !run.isEmpty, words.count >= run.count else { return false }
        for start in 0...(words.count - run.count) where Array(words[start..<(start + run.count)]) == run {
            return true
        }
        return false
    }

    /// The longest leading run of whole words that the voice has said (at least two words, or four Japanese
    /// characters), and the user's words after it. The echo is removed from the leading words only.
    private func leadingEcho(_ text: String) -> (echo: [String], rest: String) {
        let tokens = Self.tokens(text)
        guard tokens.count >= 2 else { return ([], text.trimmingCharacters(in: .whitespacesAndNewlines)) }
        for count in stride(from: tokens.count - 1, through: 1, by: -1) {
            let keys = tokens[0..<count].map(\.key)
            if Self.isLongEnough(keys), isVoiceEcho(keys) {
                return (keys, Self.remainder(of: text, after: tokens[count - 1].end))
            }
        }
        return ([], text.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    /// The text after the echo words, if `text` starts with them. Compared on normalised words, because the
    /// recognizer rewrites earlier words (case, punctuation) as the partial grows.
    private func withoutEcho(_ text: String) -> String {
        guard !echoKeys.isEmpty else { return text }
        let tokens = Self.tokens(text)
        guard tokens.count >= echoKeys.count else { return text }
        // The recognizer may revise one word of the echo as the partial grows; that must not leak into the turn.
        let head = tokens.prefix(echoKeys.count).map(\.key)
        let mismatches = zip(head, echoKeys).filter { $0 != $1 }.count
        guard mismatches <= (echoKeys.count >= 3 ? 1 : 0) else { return text }
        return Self.remainder(of: text, after: tokens[echoKeys.count - 1].end)
    }

    /// The words after the one that ends at `end`, past the separators (spaces, the "." or "," that follows it).
    static func remainder(of text: String, after end: String.Index) -> String {
        var index = end
        while index < text.endIndex, !(text[index].isLetter || text[index].isNumber) {
            index = text.index(after: index)
        }
        return String(text[index...]).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// A word for matching: a run of letters or digits, lower-cased. Anything else separates words.
    struct Token {
        let key: String
        /// The index just after the word in the text.
        let end: String.Index
    }

    /// Latin-script words are runs of letters and digits, lower-cased. Each kana or kanji is a word of its own, so
    /// spacing and punctuation in Japanese do not matter.
    nonisolated static func tokens(_ text: String) -> [Token] {
        var result: [Token] = []
        var current = ""
        var index = text.startIndex
        while index < text.endIndex {
            let character = text[index]
            let next = text.index(after: index)
            if let first = character.unicodeScalars.first, isCJKScalar(first) {
                if !current.isEmpty {
                    result.append(Token(key: current, end: index))
                    current = ""
                }
                result.append(Token(key: String(character), end: next))
            } else if character.isLetter || character.isNumber {
                current.append(contentsOf: character.lowercased())
            } else if !current.isEmpty {
                result.append(Token(key: current, end: index))
                current = ""
            }
            index = next
        }
        if !current.isEmpty { result.append(Token(key: current, end: text.endIndex)) }
        return result
    }

    nonisolated static func isCJKScalar(_ scalar: Unicode.Scalar) -> Bool {
        (0x3040...0x30FF).contains(scalar.value) || (0x4E00...0x9FFF).contains(scalar.value)
    }

    nonisolated static func isCJKKey(_ key: String) -> Bool {
        key.unicodeScalars.first.map(isCJKScalar) ?? false
    }

    /// Two Latin words, or four Japanese characters.
    static func isLongEnough(_ keys: [String]) -> Bool {
        let cjk = keys.filter(isCJKKey).count
        return keys.count - cjk >= 2 || cjk >= 4
    }

    private func listenerEnded() {
        guard !isMuted else { return }
        // The barge-in mic ended by itself mid-reply (a final result, a watchdog): open it again.
        if state == .speaking, monitoring {
            if monitorRestarts < Self.maxMonitorRestarts {
                monitorRestarts += 1
                monitorMicDown = false
                openMonitorWindow()
                listener.start()
            } else {
                // Out of restarts for this sentence: the mic waits for the next one (see utteranceStarted).
                monitorMicDown = true
            }
            return
        }
        guard state == .listening, !ending else { return }
        // Decided by what was collected, not by the last partial: a blank result after speech must still send it.
        if hasSpeech(turn.full) { endTurn() } else { noSpeech() }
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
        // After a barge-in the recognizer's text still starts with the voice's echo: drop it before sending.
        let raw = await listener.finish()
        let heard = turn.finish(withoutEcho(raw)).trimmingCharacters(in: .whitespacesAndNewlines)
        guard my == epoch, state == .listening, !isMuted else { return }
        guard !heard.isEmpty else { noSpeech(); return }
        emptyEndings = 0
        transcript = heard
        onEvent?(.endedTurn)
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
        spokenWords = []
        utteranceStarts = []
        monitorOpenAt = 0
        playingIndex = -1
        monitorFreeStart = false
        monitorMicDown = false
        monitorRestarts = 0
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
            stopMonitoring()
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
            removeEmptyPartnerLine()
            return
        }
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
            if state == .sending {
                state = .speaking
                onEvent?(.startedSpeaking)
                if interruptBySpeaking { startMonitoring() }
            }
            hasQueuedSpeech = true
            utteranceStarts.append(spokenWords.count)
            spokenWords += Self.tokens(spoken).map(\.key)
            speaker.enqueue(spoken)
        }
    }

    /// Waits for the queued sentences to be spoken, then listens again. The microphone stays off until then.
    private func finishSpeaking(epoch my: Int) async {
        if hasQueuedSpeech { await speaker.waitUntilFinished() }
        guard my == epoch, state == .speaking || !hasQueuedSpeech else { return }
        // The barge-in mic heard the voice itself: its transcript is discarded, and the turn listens afresh.
        stopMonitoring()
        startListening()
    }
}
