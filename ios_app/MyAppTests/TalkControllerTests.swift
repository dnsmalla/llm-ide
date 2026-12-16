import XCTest
import Combine
@testable import MyApp

@MainActor
private final class FakeListener: TalkListening {
    var language = "en-US"
    var onTranscript: ((String) -> Void)?
    var onFailure: ((String) -> Void)?
    var onEnded: (() -> Void)?
    var onLevel: ((Float) -> Void)?
    var voiceSession = false
    private(set) var isActive = false
    private(set) var starts = 0
    private(set) var cancels = 0
    /// "start" and "cancel" in the order they happened.
    private(set) var log: [String] = []
    private var lastPartial = ""

    func start() { starts += 1; isActive = true; lastPartial = ""; log.append("start") }
    /// Set to simulate the recognizer's final result when it differs from the last partial (e.g. blank after a reset).
    var finalOverride: String?
    /// Returns what was heard so far, as the real recognizer's final result would.
    func finish() async -> String { isActive = false; return finalOverride ?? lastPartial }
    /// Like the real recognizer, a cancel reports the end synchronously.
    func cancel() { cancels += 1; isActive = false; log.append("cancel"); onEnded?() }

    /// The recognizer reports a new partial transcript.
    func partial(_ text: String) { lastPartial = text; onTranscript?(text) }
    func fail(_ message: String) { onFailure?(message) }
    /// The recognizer ends by itself (silence or a final result), without `finish()`.
    func end() { isActive = false; onEnded?() }
    /// The microphone reports a buffer's level.
    func level(_ value: Float) { onLevel?(value) }
}

@MainActor
private final class FakeSpeaker: TalkSpeaking {
    var language = "en-US"
    /// Set by the test so the fake can tell whether the microphone is on while the voice plays.
    weak var listener: FakeListener?
    private(set) var spoken: [String] = []
    private(set) var stops = 0
    /// Must stay false: Talk never listens while it speaks.
    private(set) var micWasOnWhileSpeaking = false
    private var continuation: CheckedContinuation<Void, Never>?
    /// True while something is queued, like the real speaker's queue.
    private var isPlaying = false

    func enqueue(_ text: String) {
        spoken.append(text)
        isPlaying = true
        if listener?.isActive == true { micWasOnWhileSpeaking = true }
    }

    func waitUntilFinished() async {
        guard isPlaying else { return }
        await withCheckedContinuation { continuation = $0 }
    }

    /// Stop clears the queue and frees the waiter.
    func stop() { stops += 1; finishSpeaking() }
    var voiceSession = false
    var onUtteranceStarted: (() -> Void)?
    var onFailure: ((String) -> Void)?
    /// The voice starts the utterance it was given (the real speaker reports this a moment after enqueue).
    func utteranceStarts() { onUtteranceStarted?() }

    /// The queue has played to its end.
    func finishSpeaking() { isPlaying = false; continuation?.resume(); continuation = nil }
}

@MainActor
private final class FakeSender: TalkSending {
    var language = "en-US"
    /// The language each `send` went out with.
    private(set) var sentLanguages: [String] = []
    var sendResults: [Result<String, Error>] = []
    var resumeResults: [Result<String, Error>] = []
    /// Streamed before `send` / `resume` return, like deltas that arrive before the drop or after the resume.
    var sendDeltas: [String] = []
    var resumeDeltas: [String] = []
    private(set) var sent: [String] = []
    private(set) var resumed: [String] = []
    private(set) var cancels = 0
    /// When true, `send` waits until `cancel()`, like a server still working on the turn.
    var holdSend = false
    private var held: CheckedContinuation<String, Error>?
    /// The delta hook of the turn in flight; a test calls it to stream text.
    private(set) var hook: (@MainActor (String) -> Void)?

    /// The held turn completes with `reply`, as the host's `chat.done` would.
    func complete(_ reply: String) { held?.resume(returning: reply); held = nil }

    func send(_ text: String, onDelta: @escaping @MainActor (String) -> Void) async throws -> String {
        sent.append(text)
        sentLanguages.append(language)
        hook = onDelta
        if holdSend {
            return try await withCheckedThrowingContinuation { held = $0 }
        }
        sendDeltas.forEach { onDelta($0) }
        return try sendResults.removeFirst().get()
    }

    func resume(requestId: String, onDelta: @escaping @MainActor (String) -> Void) async throws -> String {
        resumed.append(requestId)
        hook = onDelta
        resumeDeltas.forEach { onDelta($0) }
        return try resumeResults.removeFirst().get()
    }

    func cancel() {
        cancels += 1
        held?.resume(throwing: CancellationError())
        held = nil
    }
}

@MainActor
private final class FakeTimer: TalkTimer {
    private(set) var scheduled: [TimeInterval] = []
    private var pending: (() -> Void)?

    func schedule(after seconds: TimeInterval, _ action: @escaping @MainActor () -> Void) {
        scheduled.append(seconds)
        pending = action
    }

    func cancel() { pending = nil }
    var isArmed: Bool { pending != nil }

    /// The silence window elapses.
    func fire() {
        let action = pending
        pending = nil
        action?()
    }
}

@MainActor
final class TalkControllerTests: XCTestCase {
    private let listener = FakeListener()
    private let sender = FakeSender()
    private let speaker = FakeSpeaker()
    private let timer = FakeTimer()
    /// The controller's clock, moved by the barge-in tests.
    private var now: TimeInterval = 0

    private func makeTalk() -> TalkController {
        speaker.listener = listener
        return TalkController(listener: listener, sender: sender, speaker: speaker, timer: timer,
                              clock: { [unowned self] in self.now })
    }

    /// Lets queued turn tasks run until `condition` holds (bounded, so a bug fails instead of hanging).
    private func settle(_ condition: @autoclosure () -> Bool) async {
        var rounds = 0
        while !condition(), rounds < 500 {
            await Task.yield()
            rounds += 1
        }
    }

    /// Lets queued work run, for asserting that nothing happens.
    private func flush() async {
        for _ in 0..<50 { await Task.yield() }
    }

    func testSilenceSendsTheTurnSpeaksTheReplyThenListensAgain() async {
        sender.sendResults = [.success("**Rust** is a [language](https://rust-lang.org).")]
        let talk = makeTalk()

        talk.tap()
        XCTAssertEqual(talk.state, .listening)
        XCTAssertTrue(timer.scheduled.isEmpty, "no silence window before speech")
        listener.partial("what is rust")
        XCTAssertEqual(talk.transcript, "what is rust")
        XCTAssertEqual(timer.scheduled.count, 1, "the first non-empty partial arms the silence window")
        listener.partial("what is rust?")
        XCTAssertEqual(timer.scheduled.count, 2, "each new partial restarts the silence window")
        XCTAssertEqual(TalkController.silenceSeconds, 1.0)

        timer.fire()
        await settle(talk.state == .speaking && !speaker.spoken.isEmpty)
        XCTAssertEqual(sender.sent, ["what is rust?"])
        XCTAssertEqual(talk.messages.last(where: { $0.role == .partner })?.text, "**Rust** is a [language](https://rust-lang.org).")
        XCTAssertEqual(speaker.spoken, ["Rust is a language."])
        XCTAssertFalse(listener.isActive, "the microphone is off while the reply plays")
        XCTAssertFalse(speaker.micWasOnWhileSpeaking)

        speaker.finishSpeaking()
        await settle(talk.state == .listening && listener.starts == 2)
        XCTAssertEqual(talk.state, .listening)
        XCTAssertNil(talk.errorMessage)
    }

    func testNothingHeardDoesNotArmTheTimerOrCycleTheRecognizer() async {
        let talk = makeTalk()
        talk.tap()
        await flush()

        XCTAssertEqual(talk.state, .listening)
        XCTAssertTrue(timer.scheduled.isEmpty, "no timer before speech")
        XCTAssertFalse(timer.isArmed)
        XCTAssertEqual(listener.starts, 1, "the recognizer is not restarted while waiting")
        XCTAssertTrue(sender.sent.isEmpty)
    }

    func testPauseBeforeSpeakingDoesNotEndTheTurn() async {
        sender.sendResults = [.success("ok")]
        let talk = makeTalk()
        talk.tap()
        listener.partial("   ")
        await flush()

        XCTAssertEqual(talk.state, .listening, "a blank partial is not speech")
        XCTAssertFalse(timer.isArmed)
        XCTAssertTrue(sender.sent.isEmpty)

        listener.partial("hello")
        XCTAssertTrue(timer.isArmed)
        timer.fire()
        await settle(sender.sent == ["hello"])
        XCTAssertEqual(sender.sent, ["hello"])
    }

    func testRecognizerEndingWithNoSpeechListensOnceMoreThenGoesIdle() async {
        let talk = makeTalk()
        talk.tap()
        listener.end()
        await settle(listener.starts == 2)

        XCTAssertEqual(talk.state, .listening)
        XCTAssertEqual(listener.starts, 2, "one more listen after an empty turn")
        listener.end()
        await flush()

        XCTAssertEqual(talk.state, .idle)
        XCTAssertNil(talk.errorMessage, "two empty turns in a row end quietly")
        XCTAssertTrue(sender.sent.isEmpty)
        XCTAssertEqual(listener.starts, 2, "no third listen")
    }

    func testRecognizerEndingAfterSpeechSendsAtOnce() async {
        sender.sendResults = [.success("ok")]
        let talk = makeTalk()
        talk.tap()
        listener.partial("hi")
        listener.end()

        await settle(sender.sent == ["hi"])
        XCTAssertEqual(sender.sent, ["hi"])
        XCTAssertFalse(timer.isArmed)
    }

    func testTapWhileListeningSendsWhatWasHeardNow() async {
        sender.sendResults = [.success("ok")]
        let talk = makeTalk()
        talk.tap()
        listener.partial("hi there")
        talk.tap()

        await settle(sender.sent == ["hi there"])
        XCTAssertEqual(sender.sent, ["hi there"])
        XCTAssertFalse(timer.isArmed, "the silence window is cancelled once the turn is closed")
    }

    func testStopWhileListeningCancelsTheRecognizer() {
        let talk = makeTalk()
        talk.tap()
        talk.stop()

        XCTAssertEqual(talk.state, .idle)
        XCTAssertEqual(listener.cancels, 1)
        XCTAssertFalse(listener.isActive)
        XCTAssertFalse(timer.isArmed)
    }

    func testStopCancelsASendInFlightAndReportsNoError() async {
        sender.holdSend = true
        let talk = makeTalk()
        talk.tap()
        listener.partial("slow question")
        timer.fire()
        await settle(sender.sent.count == 1)

        talk.stop()
        await flush()

        XCTAssertEqual(sender.cancels, 1)
        XCTAssertEqual(talk.state, .idle)
        XCTAssertTrue(speaker.spoken.isEmpty)
        XCTAssertNil(talk.errorMessage)
    }

    func testStopWhileSpeakingStopsTheVoiceAndDoesNotListen() async {
        sender.sendResults = [.success("Answer.")]
        let talk = makeTalk()
        talk.tap()
        listener.partial("question")
        timer.fire()
        await settle(talk.state == .speaking && !speaker.spoken.isEmpty)

        talk.stop()
        await flush()

        XCTAssertEqual(speaker.stops, 1)
        XCTAssertEqual(talk.state, .idle)
        XCTAssertEqual(listener.starts, 1, "the loop does not restart after Stop")
    }

    func testTapWhileSpeakingStopsTheVoiceAndListens() async {
        sender.sendResults = [.success("A long answer.")]
        let talk = makeTalk()
        talk.tap()
        listener.partial("question")
        timer.fire()
        await settle(talk.state == .speaking && !speaker.spoken.isEmpty)

        talk.tap()
        await flush()

        XCTAssertEqual(speaker.stops, 1)
        XCTAssertEqual(talk.state, .listening)
        XCTAssertTrue(listener.isActive)
        XCTAssertEqual(listener.starts, 2)
        XCTAssertFalse(speaker.micWasOnWhileSpeaking)
    }

    func testDroppedConnectionResumesTheSameRequestOnce() async {
        sender.sendResults = [.failure(TalkError.connectionDropped(requestId: "r1"))]
        sender.resumeResults = [.success("Recovered answer.")]
        let talk = makeTalk()
        talk.tap()
        listener.partial("question")
        timer.fire()
        await settle(talk.messages.last(where: { $0.role == .partner })?.text == "Recovered answer.")

        XCTAssertEqual(sender.sent.count, 1)
        XCTAssertEqual(sender.resumed, ["r1"])
        XCTAssertNil(talk.errorMessage)
    }

    func testSecondFailureReportsNoAnswerAndGoesIdle() async {
        sender.sendResults = [.failure(TalkError.connectionDropped(requestId: "r1"))]
        sender.resumeResults = [.failure(TalkError.unreachable)]
        let talk = makeTalk()
        talk.tap()
        listener.partial("question")
        timer.fire()
        await settle(talk.errorMessage != nil)

        XCTAssertEqual(talk.errorMessage, "The server did not answer.")
        XCTAssertEqual(talk.state, .idle)
        XCTAssertEqual(sender.resumed, ["r1"])
        XCTAssertTrue(speaker.spoken.isEmpty)
    }

    func testUnpairedServerShowsThePairingMessage() async {
        sender.sendResults = [.failure(TalkError.notPaired)]
        let talk = makeTalk()
        talk.tap()
        listener.partial("question")
        timer.fire()
        await settle(talk.errorMessage != nil)

        XCTAssertEqual(talk.errorMessage, TalkError.notPaired.errorDescription)
        XCTAssertEqual(talk.state, .idle)
        XCTAssertTrue(sender.resumed.isEmpty, "only a dropped connection is resumed")
    }

    func testRecognizerFailureStopsTheLoopWithItsMessage() {
        let talk = makeTalk()
        talk.tap()
        listener.fail("Microphone access needed. Enable it in Settings → LLM-IDE.")

        XCTAssertEqual(talk.state, .idle)
        XCTAssertEqual(talk.errorMessage, "Microphone access needed. Enable it in Settings → LLM-IDE.")
        XCTAssertGreaterThanOrEqual(listener.cancels, 1)
    }

    func testOnlyTheNoSpeechErrorCountsAsAQuietTurn() {
        XCTAssertTrue(SpeechRecognizer.isNoSpeech(NSError(domain: "kAFAssistantErrorDomain", code: 1110)))
        XCTAssertFalse(SpeechRecognizer.isNoSpeech(NSError(domain: "kAFAssistantErrorDomain", code: 203)))
        XCTAssertFalse(SpeechRecognizer.isNoSpeech(NSError(domain: "kLSRErrorDomain", code: 1110)))
    }

    /// Starts a turn whose reply the test streams by hand through the sender's delta hook.
    private func startStreamingTurn(_ talk: TalkController) async {
        sender.holdSend = true
        talk.tap()
        listener.partial("tell me a story")
        timer.fire()
        await settle(sender.hook != nil)
    }

    func testSentencesAreSpokenInOrderAsDeltasArrive() async {
        let talk = makeTalk()
        await startStreamingTurn(talk)

        sender.hook?("Once upon a time. There was a ")
        XCTAssertEqual(speaker.spoken, ["Once upon a time."], "a finished sentence is spoken before the reply ends")
        XCTAssertEqual(talk.state, .speaking)
        XCTAssertEqual(talk.messages.last?.text, "Once upon a time. There was a ")

        sender.hook?("dragon! Who knew")
        XCTAssertEqual(speaker.spoken, ["Once upon a time.", "There was a dragon!"])
        XCTAssertFalse(speaker.micWasOnWhileSpeaking)
        XCTAssertEqual(listener.starts, 1, "no listening while the reply is still streaming")
    }

    func testRemainderIsSpokenWhenTheReplyIsDone() async {
        let talk = makeTalk()
        await startStreamingTurn(talk)

        sender.hook?("First one. And the rest")
        XCTAssertEqual(speaker.spoken, ["First one."])
        sender.complete("First one. And the rest")
        await settle(speaker.spoken.count == 2)

        XCTAssertEqual(speaker.spoken, ["First one.", "And the rest."])
        XCTAssertEqual(talk.messages.last(where: { $0.role == .partner })?.text, "First one. And the rest")
        XCTAssertEqual(listener.starts, 1, "listening waits for the last sentence to end")

        speaker.finishSpeaking()
        await settle(listener.starts == 2)
        XCTAssertEqual(talk.state, .listening)
    }

    func testTextTheDeltasMissedIsSpokenFromTheFinalReply() async {
        let talk = makeTalk()
        await startStreamingTurn(talk)

        sender.hook?("Part one. ")
        sender.complete("Part one. Part two.")
        await settle(speaker.spoken.count == 2)

        XCTAssertEqual(speaker.spoken, ["Part one.", "Part two."])
    }

    func testEmptyFinalReplyLeavesNoPartnerBubble() async {
        sender.sendResults = [.success("")]
        let talk = makeTalk()
        talk.tap()
        listener.partial("hello")
        timer.fire()
        await settle(sender.sent.count == 1)
        await flush()

        XCTAssertEqual(talk.messages.map(\.role), [.learner], "no empty partner bubble stays after an empty reply")
        XCTAssertTrue(speaker.spoken.isEmpty)
    }

    func testResumedGapIsDeliveredInOrderAndSpokenOnce() async {
        sender.sendDeltas = ["Part one. "]
        sender.sendResults = [.failure(TalkError.connectionDropped(requestId: "r1"))]
        // The sender hands the dropped gap over as a delta, then the rest of the reply.
        sender.resumeDeltas = ["Part two. ", "Part three."]
        sender.resumeResults = [.success("Part one. Part two. Part three.")]
        let talk = makeTalk()
        talk.tap()
        listener.partial("question")
        timer.fire()
        await settle(speaker.spoken.count == 3)

        XCTAssertEqual(speaker.spoken, ["Part one.", "Part two.", "Part three."])
        XCTAssertEqual(talk.messages.last(where: { $0.role == .partner })?.text, "Part one. Part two. Part three.")
        XCTAssertEqual(talk.messages.last?.text, "Part one. Part two. Part three.")
    }

    func testFinalReplyThatContradictsTheStreamShowsFinalTextWithoutRespeaking() async {
        let talk = makeTalk()
        await startStreamingTurn(talk)
        sender.hook?("Old words. ")
        sender.complete("Different text entirely.")
        await settle(talk.messages.last(where: { $0.role == .partner })?.text == "Different text entirely.")

        XCTAssertEqual(talk.messages.last?.text, "Different text entirely.")
        XCTAssertEqual(speaker.spoken, ["Old words."], "a mismatching final text is shown, not spoken again")
    }

    func testStopClearsTheQueueAndIgnoresLaterDeltas() async {
        let talk = makeTalk()
        await startStreamingTurn(talk)
        sender.hook?("Sentence one. Sentence two. ")
        let hook = sender.hook

        talk.stop()
        hook?("Late words. More. ")
        await flush()

        XCTAssertEqual(speaker.stops, 1)
        XCTAssertEqual(sender.cancels, 1, "the host is told to stop the reply that was still streaming")
        XCTAssertEqual(talk.state, .idle)
        XCTAssertEqual(speaker.spoken, ["Sentence one.", "Sentence two."], "nothing is queued after Stop")
        XCTAssertEqual(listener.starts, 1)
    }

    func testTapWhileSpeakingAStreamingReplyCancelsItAndListens() async {
        let talk = makeTalk()
        await startStreamingTurn(talk)
        sender.hook?("Sentence one. Sentence two. ")

        talk.tap()
        await flush()

        XCTAssertEqual(speaker.stops, 1)
        XCTAssertEqual(sender.cancels, 1)
        XCTAssertEqual(talk.state, .listening)
        XCTAssertEqual(listener.starts, 2)
    }

    func testConversationShowsBothSidesAndDropsAnEmptyPartnerLineOnStop() async {
        let talk = makeTalk()
        await startStreamingTurn(talk)
        XCTAssertEqual(talk.messages.map(\.role), [.learner, .partner])
        XCTAssertEqual(talk.messages.first?.text, "tell me a story")

        talk.stop()
        XCTAssertEqual(talk.messages.map(\.role), [.learner], "no empty partner bubble is left behind")
    }

    func testSentenceSplitterCutsAtSentenceEndsLinesAndKeepsFencesWhole() {
        var splitter = TalkSentenceSplitter()
        XCTAssertEqual(splitter.push("Hello there. How are"), ["Hello there."])
        XCTAssertEqual(splitter.push(" you? Fine"), ["How are you?"])
        XCTAssertEqual(splitter.push("\nNext line"), ["Fine"])
        XCTAssertEqual(splitter.flush(), ["Next line"])
        XCTAssertEqual(splitter.flush(), [])

        var numbers = TalkSentenceSplitter()
        XCTAssertEqual(numbers.push("1. First item. 3.5 is a number. "), ["1. First item.", "3.5 is a number."])
        var year = TalkSentenceSplitter()
        XCTAssertEqual(year.push("I moved to Japan in 1995. It was great. "), ["I moved to Japan in 1995.", "It was great."])

        var fence = TalkSentenceSplitter()
        XCTAssertEqual(fence.push("Try this. ```swift\nlet a = 1. b\n"), ["Try this."], "an open fence waits")
        XCTAssertEqual(fence.push("``` Done. "), ["```swift\nlet a = 1. b\n```", "Done."])
    }

    func testLanguageReachesListenerSpeakerAndTheSentTurn() async {
        sender.sendResults = [.success("はい。")]
        let talk = makeTalk()
        talk.setLanguage("ja_JP")
        XCTAssertEqual(talk.language, "ja-JP", "an underscore identifier is sent with a hyphen")
        XCTAssertEqual([listener.language, speaker.language, sender.language], ["ja-JP", "ja-JP", "ja-JP"])

        talk.tap()
        listener.partial("こんにちは")
        timer.fire()
        await settle(!sender.sentLanguages.isEmpty)
        XCTAssertEqual(sender.sentLanguages, ["ja-JP"])
    }

    func testSplitterCutsJapaneseSentencesWithoutSpaces() {
        var splitter = TalkSentenceSplitter()
        XCTAssertEqual(splitter.push("こんにちは。元気ですか？はい。"), ["こんにちは。", "元気ですか？", "はい。"])
        XCTAssertEqual(splitter.flush(), [])
    }

    func testSplitterKeepsAClosingQuoteWithItsSentence() {
        var splitter = TalkSentenceSplitter()
        XCTAssertEqual(splitter.push("「おはよう。」元気？"), ["「おはよう。」", "元気？"])
        XCTAssertEqual(splitter.flush(), [])
    }

    func testDialGateResumesOnceWithTheFirstOutcome() async {
        let gate = DialGate()
        let first = await withCheckedContinuation { continuation in
            gate.begin(continuation)
            gate.settle(false)
            gate.settle(true)
        }
        XCTAssertFalse(first, "Stop or a failed dial wins; a later connected is ignored")
    }

    func testDialGateSettledBeforeItBeginsResumesAtOnce() async {
        let gate = DialGate()
        gate.settle(false)
        let result = await withCheckedContinuation { gate.begin($0) }
        XCTAssertFalse(result, "Stop pressed before the wait began still ends it")
    }

    // MARK: Adaptive end of turn

    func testEndpointingWindowFollowsTheEndOfTheTranscript() {
        XCTAssertEqual(TalkEndpointing.silenceWindow(for: "What is Rust?"), 1.0)
        XCTAssertEqual(TalkEndpointing.silenceWindow(for: "I like it."), 1.0)
        XCTAssertEqual(TalkEndpointing.silenceWindow(for: "He said \"hi.\""), 1.0, "a closing quote after the sentence end")
        XCTAssertEqual(TalkEndpointing.silenceWindow(for: "Really!"), 1.0)
        XCTAssertEqual(TalkEndpointing.silenceWindow(for: "I'm done so."), 1.0, "a full stop after 'so' ends the sentence")
        XCTAssertEqual(TalkEndpointing.silenceWindow(for: "こんにちは。"), 1.0)
        XCTAssertEqual(TalkEndpointing.silenceWindow(for: "元気ですか？"), 1.0)
        XCTAssertEqual(TalkEndpointing.silenceWindow(for: "「おはよう」！"), 1.0)

        XCTAssertEqual(TalkEndpointing.silenceWindow(for: "I went to the store and"), 1.8)
        XCTAssertEqual(TalkEndpointing.silenceWindow(for: "I was thinking, but"), 1.8)
        XCTAssertEqual(TalkEndpointing.silenceWindow(for: "So, um"), 1.8)
        XCTAssertEqual(TalkEndpointing.silenceWindow(for: "Well,"), 1.8)
        XCTAssertEqual(TalkEndpointing.silenceWindow(for: "I would like"), 1.0, "'like' can end a complete utterance")
        XCTAssertEqual(TalkEndpointing.silenceWindow(for: "count to 10"), 1.0, "'to' ends complete utterances")
        XCTAssertEqual(TalkEndpointing.silenceWindow(for: "I like that"), 1.0)
        XCTAssertEqual(TalkEndpointing.silenceWindow(for: "えっと"), 1.8)
        XCTAssertEqual(TalkEndpointing.silenceWindow(for: "会社に行って、"), 1.8)
        XCTAssertEqual(TalkEndpointing.silenceWindow(for: "駅まで行くけど"), 1.0, "けど ends many complete sentences")

        XCTAssertEqual(TalkEndpointing.silenceWindow(for: "What is Rust"), 1.0)
        XCTAssertEqual(TalkEndpointing.silenceWindow(for: "between 5 and 10"), 1.0, "the last word is a digit, not a filler")
        XCTAssertEqual(TalkEndpointing.silenceWindow(for: "it costs 5 dollars and"), 1.8)
        XCTAssertEqual(TalkEndpointing.silenceWindow(for: "Wait..."), 1.8, "a trailing ellipsis is mid-thought")
        XCTAssertEqual(TalkEndpointing.silenceWindow(for: "Hmm…"), 1.8, "a Unicode ellipsis too")
        XCTAssertEqual(TalkEndpointing.silenceWindow(for: "あのー"), 1.8)
        XCTAssertEqual(TalkEndpointing.silenceWindow(for: "まあ"), 1.8)
        XCTAssertEqual(TalkEndpointing.silenceWindow(for: "まあまあ"), 1.0, "a repeated まあまあ is a complete answer")
        XCTAssertEqual(TalkEndpointing.silenceWindow(for: "ええと"), 1.8)
        XCTAssertEqual(TalkEndpointing.silenceWindow(for: "Done؟"), 1.0, "Arabic question mark ends a sentence")
        XCTAssertEqual(TalkEndpointing.silenceWindow(for: "tell me about the weather"), 1.0)
        XCTAssertEqual(TalkEndpointing.silenceWindow(for: "   "), 1.0)
        XCTAssertEqual(TalkEndpointing.silenceWindow(for: ""), 1.0)
    }

    func testEveryWindowIsClamped() {
        for text in ["", "x", "What?", "and", "a b c d e f g", "こんにちは"] {
            let window = TalkEndpointing.silenceWindow(for: text)
            XCTAssertTrue((TalkEndpointing.minSeconds...TalkEndpointing.maxSeconds).contains(window), text)
        }
    }

    func testControllerArmsTheSilenceWindowFromTheTranscript() {
        let talk = makeTalk()
        talk.tap()
        listener.partial("What is Rust?")
        XCTAssertEqual(timer.scheduled.last, 1.0)
        listener.partial("What is Rust? I went to the store and")
        XCTAssertEqual(timer.scheduled.last, 1.8)
        XCTAssertEqual(talk.state, .listening)
    }

    func testEventsReportTheTurnForHaptics() async {
        sender.sendResults = [.success("Hi.")]
        let talk = makeTalk()
        var events: [TalkEvent] = []
        talk.onEvent = { events.append($0) }
        talk.tap()
        listener.partial("hello")
        timer.fire()
        await settle(speaker.spoken == ["Hi."])
        XCTAssertEqual(events, [.startedListening, .endedTurn, .startedSpeaking])
    }

    // MARK: Level meter

    func testLevelIsSmoothedWhileListeningAndZeroOtherwise() {
        let talk = makeTalk()
        talk.tap()
        XCTAssertEqual(talk.level, 0)
        for _ in 0..<20 { listener.level(0.8) }
        XCTAssertGreaterThan(talk.level, 0.7)
        XCTAssertLessThanOrEqual(talk.level, 1)

        talk.stop()
        XCTAssertEqual(talk.level, 0, "the meter drops when listening ends")
        listener.level(0.8)
        XCTAssertEqual(talk.level, 0, "late levels after the turn are ignored")
    }

    // MARK: Mute

    func testMuteStopsListeningAndDropsTheWordsSoFar() async {
        sender.sendResults = [.success("ok")]
        let talk = makeTalk()
        talk.tap()
        listener.partial("hello there")
        talk.toggleMute()

        XCTAssertTrue(talk.isMuted)
        XCTAssertEqual(talk.state, .listening, "the turn stays open")
        XCTAssertEqual(talk.transcript, "")
        XCTAssertFalse(listener.isActive, "the microphone is off while muted")
        XCTAssertFalse(timer.isArmed)

        listener.partial("more words")
        talk.tap()
        timer.fire()
        await flush()
        XCTAssertTrue(sender.sent.isEmpty, "nothing is sent while muted")
        XCTAssertEqual(talk.state, .listening)
    }

    func testUnmuteResumesListeningInTheSameTurn() {
        let talk = makeTalk()
        talk.tap()
        let starts = listener.starts
        talk.toggleMute()
        talk.toggleMute()

        XCTAssertFalse(talk.isMuted)
        XCTAssertEqual(talk.state, .listening)
        XCTAssertTrue(listener.isActive)
        XCTAssertEqual(listener.starts, starts + 1)
    }

    func testMutingWhileIdleOnlyFlipsTheFlag() {
        let talk = makeTalk()
        talk.toggleMute()
        XCTAssertTrue(talk.isMuted)
        XCTAssertEqual(talk.state, .idle)
        XCTAssertEqual(listener.starts, 0)
        talk.end()
        XCTAssertFalse(talk.isMuted, "end() also resets the mute")
    }

    // MARK: Barge-in

    /// Starts a turn and streams the first sentence of its reply, so the voice is speaking.
    private func startSpokenReply(_ talk: TalkController, reply: String = "First sentence here. ") async {
        sender.holdSend = true
        talk.tap()
        listener.partial("tell me a story")
        timer.fire()
        await settle(sender.hook != nil)
        sender.hook?(reply)
    }

    func testBargeInStopsTheVoiceAndStartsTheNewTurnWithTheWordsHeard() async {
        let talk = makeTalk()
        talk.interruptBySpeaking = true
        await startSpokenReply(talk)
        XCTAssertEqual(talk.state, .speaking)
        XCTAssertTrue(listener.isActive, "the mic stays open while the reply plays")
        XCTAssertTrue(listener.voiceSession)
        XCTAssertTrue(speaker.voiceSession)

        now = 10
        speaker.utteranceStarts()
        now = 11
        listener.partial("wait I want to ask")

        XCTAssertEqual(talk.state, .listening)
        XCTAssertEqual(speaker.stops, 1)
        XCTAssertEqual(sender.cancels, 1, "the reply still streaming is cancelled on the host")
        XCTAssertEqual(talk.transcript, "wait I want to ask")
        XCTAssertTrue(timer.isArmed)
        XCTAssertEqual(talk.messages.map(\.role), [.learner, .partner], "the cut-off reply stays on screen")
    }

    func testBargeInIgnoresTheVoicesOwnEcho() async {
        let talk = makeTalk()
        talk.interruptBySpeaking = true
        await startSpokenReply(talk)
        now = 10
        speaker.utteranceStarts()
        now = 11
        listener.partial("First sentence")
        listener.partial("first, sentence here.")

        XCTAssertEqual(talk.state, .speaking, "output that is the voice's own words is not the user")
        XCTAssertEqual(speaker.stops, 0)
    }

    func testBargeInNeedsTwoWordsOrFourJapaneseCharacters() async {
        let talk = makeTalk()
        talk.interruptBySpeaking = true
        await startSpokenReply(talk)
        now = 10
        speaker.utteranceStarts()
        now = 11
        listener.partial("okay")
        XCTAssertEqual(talk.state, .speaking, "one word is not an interruption")
        listener.partial("ねえ")
        XCTAssertEqual(talk.state, .speaking, "two Japanese characters are not an interruption")
        listener.partial("ちょっと待って")
        XCTAssertEqual(talk.state, .listening, "four Japanese characters are")
    }

    func testBargeInEchoGuardIgnoresTheFirstMoment() async {
        let talk = makeTalk()
        talk.interruptBySpeaking = true
        await startSpokenReply(talk)
        now = 10
        speaker.utteranceStarts()
        now = 10.2
        listener.partial("wait I want")
        XCTAssertEqual(talk.state, .speaking, "inside the 400 ms guard")
        now = 10.5
        listener.partial("wait I want to")
        XCTAssertEqual(talk.state, .listening, "after the guard")
    }

    func testBargeInDroppedEchoPrefixIsNotPartOfTheTurn() async {
        let talk = makeTalk()
        talk.interruptBySpeaking = true
        await startSpokenReply(talk)
        now = 10
        speaker.utteranceStarts()
        now = 11
        listener.partial("First sentence here. Wait I want")
        XCTAssertEqual(talk.state, .listening)
        XCTAssertEqual(talk.transcript, "Wait I want")

        // The recognizer's text still starts with the echo when the turn closes: the sent text must not.
        listener.partial("First sentence here. Wait I want to go")
        XCTAssertEqual(talk.transcript, "Wait I want to go")
        timer.fire()
        await settle(sender.sent.count == 2)
        XCTAssertEqual(sender.sent.last, "Wait I want to go", "the echo is removed from the sent text (H1)")
    }

    func testEchoIsMatchedOnWholeWordsNotCharacterPrefixes() async {
        let talk = makeTalk()
        talk.interruptBySpeaking = true
        await startSpokenReply(talk, reply: "Sentence with water. ")
        now = 10
        speaker.utteranceStarts()
        now = 11
        listener.partial("Wait stop please")
        XCTAssertEqual(talk.state, .listening, "'wa' of 'water' is not an echo of 'Wait'")
        XCTAssertEqual(talk.transcript, "Wait stop please")
    }

    func testEchoNeedsAtLeastTwoWordsBeforeItIsRemoved() async {
        let talk = makeTalk()
        talk.interruptBySpeaking = true
        await startSpokenReply(talk, reply: "Sentence with water. ")
        now = 10
        speaker.utteranceStarts()
        now = 11
        listener.partial("Sentence with")
        XCTAssertEqual(talk.state, .speaking, "an echo-only partial does not interrupt")
        listener.partial("Sentence with wait")
        XCTAssertEqual(talk.state, .speaking, "one user word after the echo is below the threshold")
        listener.partial("Sentence with wait stop")
        XCTAssertEqual(talk.state, .listening)
        XCTAssertEqual(talk.transcript, "wait stop")
    }

    func testEchoIsDroppedWhateverPunctuationAndCaseTheRecognizerUses() async {
        let talk = makeTalk()
        talk.interruptBySpeaking = true
        await startSpokenReply(talk)
        now = 10
        speaker.utteranceStarts()
        now = 11
        listener.partial("First sentence here. Wait I want")
        listener.partial("first sentence here, Wait I want to go")
        XCTAssertEqual(talk.transcript, "Wait I want to go", "matched on normalised words (M2)")
    }

    func testRemainderAfterTheEchoDecidesTheBargeIn() async {
        let talk = makeTalk()
        talk.interruptBySpeaking = true
        await startSpokenReply(talk)
        now = 10
        speaker.utteranceStarts()
        now = 11
        listener.partial("First sentence here. Wait")
        XCTAssertEqual(talk.state, .speaking, "one user word after the echo is below the threshold")
        XCTAssertEqual(speaker.stops, 0)
        listener.partial("First sentence here. Wait a moment")
        XCTAssertEqual(talk.state, .listening)
    }

    func testTurningTheFlagOffMidReplyStopsTheMicAtOnce() async {
        let talk = makeTalk()
        talk.interruptBySpeaking = true
        await startSpokenReply(talk)
        XCTAssertTrue(listener.isActive)
        talk.interruptBySpeaking = false
        XCTAssertFalse(listener.isActive, "the monitoring mic is off as soon as barge-in is turned off (L4)")
        XCTAssertEqual(talk.state, .speaking, "the reply itself keeps playing")
        now = 11
        listener.partial("wait I want to ask")
        XCTAssertEqual(speaker.stops, 0)
    }

    func testMonitoringRestartsAreCappedPerUtterance() async {
        let talk = makeTalk()
        talk.interruptBySpeaking = true
        await startSpokenReply(talk)
        let starts = listener.starts
        for _ in 0..<7 { listener.end() }
        XCTAssertEqual(listener.starts - starts, 5, "five restarts for one utterance, then the mic stays off")
        speaker.utteranceStarts()
        XCTAssertEqual(listener.starts - starts, 6, "the mic is reopened at the next sentence (it had given up)")
        listener.end()
        XCTAssertEqual(listener.starts - starts, 7, "and the new sentence gets a new restart budget")
    }

    func testLevelIsPublishedOnlyOnVisibleSteps() {
        let talk = makeTalk()
        talk.tap()
        var emissions = 0
        let subscription = talk.$level.dropFirst().sink { _ in emissions += 1 }
        for _ in 0..<50 { listener.level(0.5) }
        let settled = emissions
        XCTAssertLessThan(settled, 20, "the meter does not publish every buffer")
        for _ in 0..<50 { listener.level(0.5) }
        XCTAssertEqual(emissions, settled, "no publish once the level has settled")
        subscription.cancel()
    }

    func testSharedSessionIsBalancedWhenTheFlagFlipsMidReply() {
        let before = TalkAudioSession.users
        let speaker = SpeechTalkSpeaker()
        speaker.voiceSession = true
        speaker.enqueue("Hello there.")
        XCTAssertEqual(TalkAudioSession.users, before + 1)
        speaker.voiceSession = false
        speaker.stop()
        XCTAssertEqual(TalkAudioSession.users, before, "released the way it was acquired (M3)")
    }

    func testIdleRecognizerCancelDoesNotTakeTheSharedSessionAway() throws {
        try TalkAudioSession.acquire()
        let held = TalkAudioSession.users
        let recognizer = SpeechRecognizer()
        recognizer.voiceSession = true
        recognizer.cancel()
        XCTAssertEqual(TalkAudioSession.users, held, "a cancel that holds nothing releases nothing (L2)")
        TalkAudioSession.release()
    }

    func testWithTheFlagOffTheMicIsOffWhileSpeakingAndOutputIsIgnored() async {
        let talk = makeTalk()
        XCTAssertFalse(talk.interruptBySpeaking)
        await startSpokenReply(talk)
        XCTAssertFalse(listener.isActive)
        now = 10
        speaker.utteranceStarts()
        now = 11
        listener.partial("wait I want to ask")
        XCTAssertEqual(talk.state, .speaking)
        XCTAssertEqual(speaker.stops, 0)
        XCTAssertEqual(listener.starts, 1, "only the first turn listened")
    }

    func testMutingWhileSpeakingStopsBargeInUntilUnmuted() async {
        let talk = makeTalk()
        talk.interruptBySpeaking = true
        await startSpokenReply(talk)
        talk.toggleMute()
        XCTAssertFalse(listener.isActive)

        now = 11
        listener.partial("wait I want to ask")
        XCTAssertEqual(talk.state, .speaking, "muted: no barge-in")

        talk.toggleMute()
        XCTAssertTrue(listener.isActive, "unmuted while the reply plays: barge-in is armed again")
    }

    func testTapWhileSpeakingWithBargeInOnStopsTheMonitoringMicFirst() async {
        let talk = makeTalk()
        talk.interruptBySpeaking = true
        await startSpokenReply(talk)
        talk.tap()
        await flush()
        XCTAssertEqual(talk.state, .listening)
        XCTAssertEqual(listener.starts, 3, "the reply's mic was restarted once for the new turn")
        XCTAssertTrue(listener.isActive)
        XCTAssertEqual(Array(listener.log.suffix(2)), ["cancel", "start"], "the monitoring mic is cancelled before the new listen starts")
    }

    // MARK: Echo anchored to the mic's window (M-A)

    func testUserAnswerThatRepeatsAPhraseFromTheReplyIsNotEcho() async {
        let talk = makeTalk()
        talk.interruptBySpeaking = true
        await startSpokenReply(talk, reply: "I think we should wait. ")
        now = 10
        speaker.utteranceStarts()
        now = 11
        listener.partial("we should not wait")
        XCTAssertEqual(talk.state, .speaking, "one new word is below the threshold: the rest repeats the reply")
        listener.partial("we should not wait today")

        XCTAssertEqual(talk.state, .listening, "'we should' repeats the reply's words but is not the voice's echo")
        XCTAssertEqual(talk.transcript, "we should not wait today")
        timer.fire()
        await settle(sender.sent.count == 2)
        XCTAssertEqual(sender.sent.last, "we should not wait today", "the user's words are sent whole")
    }

    func testEchoStartingAtALaterSentenceIsRemoved() async {
        let talk = makeTalk()
        talk.interruptBySpeaking = true
        await startSpokenReply(talk)
        sender.hook?("Second part follows. ")
        now = 10
        speaker.utteranceStarts()
        speaker.utteranceStarts()   // the second sentence is now the one playing
        now = 11
        listener.partial("Second part follows and I want")

        XCTAssertEqual(talk.state, .listening)
        XCTAssertEqual(talk.transcript, "and I want", "the echo of the second sentence starts at its boundary")
    }

    // MARK: Teardown by the recorded hold (L-E)

    func testFlippingTheFlagDuringAListenStillUndoesTheSharedHold() throws {
        let before = TalkAudioSession.users
        try TalkAudioSession.acquire()   // the voice's hold
        try TalkAudioSession.acquire()   // the recognizer's hold
        let recognizer = SpeechRecognizer()
        recognizer.setHoldForTesting(.shared)
        recognizer.voiceSession = false
        recognizer.cancel()

        XCTAssertEqual(recognizer.hold, .none)
        XCTAssertEqual(TalkAudioSession.users, before + 1, "the recognizer's shared hold is released, the voice keeps its own")
        TalkAudioSession.release()
        XCTAssertEqual(TalkAudioSession.users, before)
    }

    func testFlippingTheFlagDuringAnExclusiveListenLeavesTheVoicesSessionAlone() throws {
        let before = TalkAudioSession.users
        try TalkAudioSession.acquire()   // the voice holds the shared session
        let recognizer = SpeechRecognizer()
        recognizer.setHoldForTesting(.exclusive)
        recognizer.voiceSession = true
        recognizer.cancel()

        XCTAssertEqual(recognizer.hold, .none)
        XCTAssertEqual(TalkAudioSession.users, before + 1, "an exclusive teardown does not take the voice's session away")
        TalkAudioSession.release()
        XCTAssertEqual(TalkAudioSession.users, before)
    }

    // MARK: Events that drive the VoiceOver announcement (L-F)

    func testBargeInReportsAnInterruptionWithoutAStartedListeningEvent() async {
        let talk = makeTalk()
        talk.interruptBySpeaking = true
        var events: [TalkEvent] = []
        talk.onEvent = { events.append($0) }
        await startSpokenReply(talk)
        now = 10
        speaker.utteranceStarts()
        now = 11
        listener.partial("wait I want to ask")

        XCTAssertEqual(events, [.startedListening, .endedTurn, .startedSpeaking, .interrupted],
                       "the view announces only after a reply that finished, so no start event follows the barge-in")
    }

    // MARK: Review batch: echo, endpointing, monitoring, level, failures

    func testPlayingSentenceEchoDoesNotInterruptWhenTheNextSentenceIsQueued() async {
        let talk = makeTalk()
        talk.interruptBySpeaking = true
        await startSpokenReply(talk)
        sender.hook?("Second part follows. ")
        now = 10
        speaker.utteranceStarts()
        now = 11
        listener.partial("First sentence here")

        XCTAssertEqual(talk.state, .speaking, "the first sentence is playing: its echo is not an interruption")
        XCTAssertEqual(speaker.stops, 0)
    }

    func testRestartedMicMidReplyDoesNotTakeTheEchoOfThePlayingSentence() async {
        let talk = makeTalk()
        talk.interruptBySpeaking = true
        await startSpokenReply(talk)
        sender.hook?("Second part follows. ")
        sender.hook?("Third bit here. ")
        now = 10
        speaker.utteranceStarts()
        // The recognizer ends by itself mid-sentence and the mic is opened again.
        listener.end()
        now = 11
        listener.partial("First sentence here")

        XCTAssertEqual(talk.state, .speaking, "after a mid-sentence restart the echo of the playing sentence is still echo")
        XCTAssertEqual(speaker.stops, 0)
    }

    func testUnmutedMidReplyDoesNotTakeTheEchoOfThePlayingSentence() async {
        let talk = makeTalk()
        talk.interruptBySpeaking = true
        await startSpokenReply(talk)
        sender.hook?("Second part follows. ")
        now = 10
        speaker.utteranceStarts()
        talk.toggleMute()
        talk.toggleMute()
        now = 11
        listener.partial("First sentence here")

        XCTAssertEqual(talk.state, .speaking)
        XCTAssertEqual(speaker.stops, 0)
    }

    func testJapaneseEchoOfTheSpokenSentenceIsNotAnInterruption() async {
        let talk = makeTalk()
        talk.interruptBySpeaking = true
        await startSpokenReply(talk, reply: "こんにちは元気ですか。")
        now = 10
        speaker.utteranceStarts()
        now = 11
        listener.partial("こんにちは元気です")
        XCTAssertEqual(talk.state, .speaking, "a growing partial of the spoken sentence is echo, punctuation and spacing aside")

        listener.partial("ちょっと待ってください")
        XCTAssertEqual(talk.state, .listening, "a different Japanese sentence of four or more characters is a barge-in")
        XCTAssertEqual(talk.transcript, "ちょっと待ってください")
    }

    func testRecognizerMistakeOnTheEchoDoesNotInterrupt() async {
        let talk = makeTalk()
        talk.interruptBySpeaking = true
        await startSpokenReply(talk, reply: "I think we should wait. ")
        now = 10
        speaker.utteranceStarts()
        now = 11
        listener.partial("I think we shoot wait")

        XCTAssertEqual(talk.state, .speaking, "'shoot' for 'should' is the echo misheard, not the user speaking")
        XCTAssertEqual(speaker.stops, 0)
    }

    func testRevisedWordInTheEchoPrefixDoesNotLeakIntoTheTurn() async {
        let talk = makeTalk()
        talk.interruptBySpeaking = true
        await startSpokenReply(talk)
        now = 10
        speaker.utteranceStarts()
        now = 11
        listener.partial("First sentence here. Wait I want")
        XCTAssertEqual(talk.transcript, "Wait I want")

        listener.partial("First sentense here Wait I want to go")
        XCTAssertEqual(talk.transcript, "Wait I want to go", "one revised echo word is tolerated")
    }

    func testFailedBargeInMicIsRetriedAtTheNextSentence() async {
        let talk = makeTalk()
        talk.interruptBySpeaking = true
        await startSpokenReply(talk)
        sender.hook?("Second part follows. ")
        let starts = listener.starts
        listener.fail("Speech recognition stopped")

        XCTAssertEqual(talk.state, .speaking, "a failing barge-in mic does not end the reply")
        XCTAssertNil(talk.errorMessage)
        now = 10
        speaker.utteranceStarts()
        XCTAssertEqual(listener.starts, starts + 1, "the mic is tried again when the next sentence starts")
    }

    func testVoicePlaybackFailureEndsTheTurnWithItsMessage() async {
        let talk = makeTalk()
        await startSpokenReply(talk)
        speaker.onFailure?("Could not start the voice audio: busy")

        XCTAssertEqual(talk.state, .idle)
        XCTAssertEqual(talk.errorMessage, "Could not start the voice audio: busy")
    }

    func testMutingWhileListeningShowsZeroLevelAtOnce() {
        let talk = makeTalk()
        talk.tap()
        for _ in 0..<10 { listener.level(0.8) }
        XCTAssertGreaterThan(talk.level, 0)
        talk.toggleMute()
        XCTAssertEqual(talk.level, 0, "the state did not change, so the meter is reset by the mute itself")
    }

    func testLevelDecaysToExactlyZero() {
        let talk = makeTalk()
        talk.tap()
        for _ in 0..<20 { listener.level(0.8) }
        for _ in 0..<60 { listener.level(0) }
        XCTAssertEqual(talk.level, 0, "the meter settles at 0 instead of hovering just above it")
    }

    // MARK: Final review: Japanese interruptions and the first sentence

    func testLateEchoOfAFinishedSentenceDoesNotInterrupt() async {
        let talk = makeTalk()
        talk.interruptBySpeaking = true
        await startSpokenReply(talk, reply: "今日はいい天気ですね。")
        sender.hook?("公園を散歩しましょう。")
        now = 10
        speaker.utteranceStarts()
        speaker.utteranceStarts()   // the second sentence is the one playing
        now = 11
        listener.partial("今日はいい天気ですね")

        XCTAssertEqual(talk.state, .speaking, "the echo of the finished first sentence is already said")
        XCTAssertEqual(speaker.stops, 0)
    }

    func testTheSameWordsWrittenInAnotherScriptAreNotAnInterruption() async {
        let talk = makeTalk()
        talk.interruptBySpeaking = true
        await startSpokenReply(talk, reply: "今日はいい天気ですね。")
        now = 10
        speaker.utteranceStarts()
        now = 11
        listener.partial("きょうはいい天気ですね")

        XCTAssertEqual(talk.state, .speaking, "きょう is three new characters; the rest is the reply's own words")
        XCTAssertEqual(speaker.stops, 0)
    }

    func testCarryOverIntoTheNextSentenceIsNotAnInterruption() async {
        let talk = makeTalk()
        talk.interruptBySpeaking = true
        await startSpokenReply(talk, reply: "今日はいい天気ですね。")
        sender.hook?("公園を散歩しましょう。")
        now = 10
        speaker.utteranceStarts()
        speaker.utteranceStarts()
        now = 11
        listener.partial("天気ですね公園を散歩")

        XCTAssertEqual(talk.state, .speaking, "both parts were said in the reply")
        XCTAssertEqual(speaker.stops, 0)
    }

    func testShortNewJapaneseAnswerIsAnInterruption() async {
        let talk = makeTalk()
        talk.interruptBySpeaking = true
        await startSpokenReply(talk, reply: "今日はいい天気ですね。")
        now = 10
        speaker.utteranceStarts()
        now = 11
        listener.partial("ちょっと待って")

        XCTAssertEqual(talk.state, .listening, "seven characters none of which the reply said")
    }

    func testNewJapaneseAnswerIsAnInterruption() async {
        let talk = makeTalk()
        talk.interruptBySpeaking = true
        await startSpokenReply(talk, reply: "今日はいい天気ですね。")
        now = 10
        speaker.utteranceStarts()
        now = 11
        listener.partial("いいえ嫌いです")

        XCTAssertEqual(talk.state, .listening)
        XCTAssertEqual(talk.transcript, "いいえ嫌いです")
    }

    func testWordsTheReplyAlreadyUsesCountAsSaid() async {
        let talk = makeTalk()
        talk.interruptBySpeaking = true
        await startSpokenReply(talk, reply: "ちょっとだけ待ちます。")
        now = 10
        speaker.utteranceStarts()
        now = 11
        listener.partial("ちょっと待って")
        XCTAssertEqual(talk.state, .speaking, "ちょっと is the reply's own word; 待って is three new characters")

        listener.partial("ちょっと待ってください")
        XCTAssertEqual(talk.state, .listening, "the rest of the sentence is new enough to be an interruption")
        XCTAssertEqual(talk.transcript, "待ってください", "the echo word is dropped from the turn")
    }

    func testRestartBeforeTheFirstUtteranceKeepsSentenceZeroAsTheVoicesOwn() async {
        let talk = makeTalk()
        talk.interruptBySpeaking = true
        await startSpokenReply(talk, reply: "First sentence here. ")
        // The mic restarts before sentence 0 has started playing.
        listener.end()
        now = 10
        speaker.utteranceStarts()
        now = 11
        listener.partial("First sentence here")

        XCTAssertEqual(talk.state, .speaking, "sentence 0's echo matches and counts as already said")
        XCTAssertEqual(speaker.stops, 0)
    }

    // MARK: Turn text survives recognizer resets (the reported bug)

    func testFreshSegmentAfterAPauseSendsBothParts() async {
        sender.sendResults = [.success("ok")]
        let talk = makeTalk()
        talk.tap()
        listener.partial("I went to the store")
        now += 1.2
        listener.partial("and bought milk")   // after a pause the recognizer starts over with a fresh transcript

        XCTAssertEqual(talk.transcript, "I went to the store and bought milk")
        timer.fire()
        await settle(sender.sent.count == 1)
        XCTAssertEqual(sender.sent, ["I went to the store and bought milk"])
    }

    func testFirstFreshWordAfterAPauseStillKeepsTheEarlierText() async {
        sender.sendResults = [.success("ok")]
        let talk = makeTalk()
        talk.tap()
        listener.partial("I went to the store")
        now += 1.2
        listener.partial("and")

        timer.fire()
        await settle(sender.sent.count == 1)
        XCTAssertEqual(sender.sent, ["I went to the store and"])
    }

    func testBlankFinalResultSendsTheCollectedText() async {
        sender.sendResults = [.success("ok")]
        let talk = makeTalk()
        talk.tap()
        listener.partial("I went to the store and bought milk")
        listener.finalOverride = ""

        timer.fire()
        await settle(sender.sent.count == 1)
        XCTAssertEqual(sender.sent, ["I went to the store and bought milk"])
    }

    func testRecognizerEndingWithABlankResultSendsTheCollectedText() async {
        sender.sendResults = [.success("ok")]
        let talk = makeTalk()
        talk.tap()
        listener.partial("I went to the store")
        listener.finalOverride = ""
        listener.end()

        await settle(sender.sent.count == 1)
        XCTAssertEqual(sender.sent, ["I went to the store"], "an ended recognizer with speech sends it, it does not restart")
        XCTAssertEqual(listener.starts, 1)
    }

    func testWhitespaceOnlyChangeDoesNotRearmTheWindow() {
        let talk = makeTalk()
        talk.tap()
        listener.partial("I went to the store")
        let armed = timer.scheduled.count

        listener.partial("I  went to the store")

        XCTAssertEqual(timer.scheduled.count, armed, "the cleaned text is the same, so the window is not re-armed")
    }

    func testBlankPartialDoesNotEraseOrRearmTheWindow() {
        let talk = makeTalk()
        talk.tap()
        listener.partial("I went to the store")
        let armed = timer.scheduled.count

        listener.partial("   ")

        XCTAssertEqual(talk.transcript, "I went to the store", "a blank partial erases nothing")
        XCTAssertTrue(timer.isArmed, "the window from the earlier words is still running")
        XCTAssertEqual(timer.scheduled.count, armed, "and is not re-armed by the blank")
    }

    func testRevisionIsReplacedNotDuplicated() async {
        sender.sendResults = [.success("ok")]
        let talk = makeTalk()
        talk.tap()
        listener.partial("recognise speech")
        listener.partial("wreck a nice beach")

        XCTAssertEqual(talk.transcript, "wreck a nice beach")
        timer.fire()
        await settle(sender.sent.count == 1)
        XCTAssertEqual(sender.sent, ["wreck a nice beach"])
    }
    func testShortFirstSegmentAfterAPauseIsKept() async {
        sender.sendResults = [.success("ok")]
        let talk = makeTalk()
        talk.tap()
        listener.partial("Yesterday I")
        now += 1.2
        listener.partial("went to the park")

        timer.fire()
        await settle(sender.sent.count == 1)
        XCTAssertEqual(sender.sent, ["Yesterday I went to the park"])
    }

    func testReportedSequenceWithAShortFreshWordKeepsBothParts() async {
        sender.sendResults = [.success("ok")]
        let talk = makeTalk()
        talk.tap()
        listener.partial("I went to the store")
        now += 1.2
        listener.partial("and")
        listener.partial("and bought")
        listener.partial("and bought milk")

        timer.fire()
        await settle(sender.sent.count == 1)
        XCTAssertEqual(sender.sent, ["I went to the store and bought milk"])
    }

    /// The recognizer adds a "." (or re-sends the same text) during the silence. That is not new speech, so it must not
    /// move the pause clock: the fresh segment that follows still counts as after a pause and keeps the earlier text.
    func testPunctuationUpdateDuringTheSilenceDoesNotMakeTheNextSegmentARevision() async {
        sender.sendResults = [.success("ok")]
        let talk = makeTalk()
        talk.tap()
        listener.partial("I went to the store")
        now += 0.6
        listener.partial("I went to the store.")
        now += 0.6
        listener.partial("and")

        timer.fire()
        await settle(sender.sent.count == 1)
        XCTAssertEqual(sender.sent, ["I went to the store. and"], "the earlier sentence is kept, not replaced by 'and'")
    }

    func testIdenticalResendDuringTheSilenceDoesNotMoveThePauseClock() async {
        sender.sendResults = [.success("ok")]
        let talk = makeTalk()
        talk.tap()
        listener.partial("I went to the store")
        now += 0.6
        listener.partial("I went to the store")
        now += 0.6
        listener.partial("and")
        listener.partial("and bought milk")

        timer.fire()
        await settle(sender.sent.count == 1)
        XCTAssertEqual(sender.sent, ["I went to the store and bought milk"])
    }

    func testKanaToKanjiRevisionWithinAShortTimeIsReplaced() async {
        sender.sendResults = [.success("ok")]
        let talk = makeTalk()
        talk.tap()
        listener.partial("きょうはいい天気ですね")
        now += 0.3
        listener.partial("今日はいい天気")

        XCTAssertEqual(talk.transcript, "今日はいい天気", "a revision is replaced, not appended")
        timer.fire()
        await settle(sender.sent.count == 1)
        XCTAssertEqual(sender.sent, ["今日はいい天気"])
    }

    func testFinalTextThatRevisesTheSentenceSendsItOnce() async {
        sender.sendResults = [.success("ok")]
        let talk = makeTalk()
        talk.tap()
        listener.partial("its a long sentence")
        listener.finalOverride = "It's a long sentence."

        timer.fire()
        await settle(sender.sent.count == 1)
        XCTAssertEqual(sender.sent, ["It's a long sentence."])
    }

    func testFinalRepeatingTheWholeTextAfterAResetSendsOnce() async {
        sender.sendResults = [.success("ok")]
        let talk = makeTalk()
        talk.tap()
        listener.partial("I went to the store")
        now += 1.2
        listener.partial("and bought milk")
        listener.finalOverride = "I went to the store, and bought milk."

        timer.fire()
        await settle(sender.sent.count == 1)
        XCTAssertEqual(sender.sent, ["I went to the store, and bought milk."], "the whole text once, not both segments")
    }

    // MARK: Final re-check: no data loss on fresh segments after a pause

    func testFreshSegmentStartingWithTheSameWordKeepsTheEarlierText() async {
        sender.sendResults = [.success("ok")]
        let talk = makeTalk()
        talk.tap()
        listener.partial("I went to the store")
        now += 1.4
        listener.partial("I")
        listener.partial("I bought milk")

        timer.fire()
        await settle(sender.sent.count == 1)
        XCTAssertEqual(sender.sent, ["I went to the store I bought milk"])
    }

    func testFreshSentenceWithTheSameOpeningIsKept() async {
        sender.sendResults = [.success("ok")]
        let talk = makeTalk()
        talk.tap()
        listener.partial("I went to the store")
        now += 1.4
        listener.partial("I went to the park")

        timer.fire()
        await settle(sender.sent.count == 1)
        XCTAssertEqual(sender.sent, ["I went to the store I went to the park"])
    }

    func testJapaneseFreshSentenceWithTheSameOpeningIsKept() async {
        sender.sendResults = [.success("ok")]
        let talk = makeTalk()
        talk.tap()
        listener.partial("私は学生です")
        now += 1.4
        listener.partial("私の名前は")

        timer.fire()
        await settle(sender.sent.count == 1)
        XCTAssertEqual(sender.sent, ["私は学生です私の名前は"])
    }

    func testRevisionAfterAShortPauseIsReplacedNotDuplicated() async {
        sender.sendResults = [.success("ok")]
        let talk = makeTalk()
        talk.tap()
        listener.partial("its a long sentence")
        now += 0.9
        listener.partial("It's a long sentence")

        timer.fire()
        await settle(sender.sent.count == 1)
        XCTAssertEqual(sender.sent, ["It's a long sentence"])
    }

    func testShortFillerSegmentsAreNotMistakenForARepeat() async {
        sender.sendResults = [.success("ok")]
        let talk = makeTalk()
        talk.tap()
        listener.partial("OK")
        now += 1.4
        listener.partial("so what")
        now += 1.4
        listener.partial("OK let's go")

        timer.fire()
        await settle(sender.sent.count == 1)
        XCTAssertEqual(sender.sent, ["OK so what OK let's go"])
    }

    func testAFullResendAfterAPauseIsNotDuplicated() async {
        sender.sendResults = [.success("ok")]
        let talk = makeTalk()
        talk.tap()
        listener.partial("I went to the store")
        now += 1.4
        listener.partial("and bought milk")
        now += 1.4
        listener.partial("I went to the store and bought milk")

        timer.fire()
        await settle(sender.sent.count == 1)
        XCTAssertEqual(sender.sent, ["I went to the store and bought milk"])
    }

    func testBargeInSeedIsNotTreatedAsAFreshSegment() async {
        let talk = makeTalk()
        talk.interruptBySpeaking = true
        await startSpokenReply(talk)
        now = 10
        speaker.utteranceStarts()
        now = 11
        listener.partial("I want to stop")
        XCTAssertEqual(talk.state, .listening)

        now += 0.3
        listener.partial("Hi there")

        XCTAssertEqual(talk.transcript, "Hi there", "a partial 0.3 s after the seed revises it")
    }
}


final class TalkTurnTextTests: XCTestCase {
    func testRevisionReplacesTheCurrentSegment() {
        var turn = TalkTurnText()
        turn.update("recognise speech", afterPause: false)
        turn.update("wreck a nice beach", afterPause: false)
        XCTAssertEqual(turn.full, "wreck a nice beach")
    }

    func testFreshSegmentIsAppendedAfterAReset() {
        var turn = TalkTurnText()
        turn.update("I went to the store", afterPause: false)
        turn.update("and bought milk", afterPause: true)
        XCTAssertEqual(turn.full, "I went to the store and bought milk")
    }

    func testBlankPartialNeverErases() {
        var turn = TalkTurnText()
        turn.update("hello there", afterPause: false)
        turn.update("", afterPause: false)
        turn.update("   ", afterPause: false)
        XCTAssertEqual(turn.full, "hello there")
    }

    func testBlankFinishKeepsWhatWasCollected() {
        var turn = TalkTurnText()
        turn.update("I went to the store", afterPause: false)
        turn.update("and bought milk", afterPause: true)
        XCTAssertEqual(turn.finish(""), "I went to the store and bought milk")
    }

    func testFinishThatContinuesTheSegmentReplacesIt() {
        var turn = TalkTurnText()
        turn.update("I want to", afterPause: false)
        XCTAssertEqual(turn.finish("I want to learn Rust"), "I want to learn Rust")
    }

    func testJapaneseSegmentsAreJoinedWithoutASpace() {
        var turn = TalkTurnText()
        turn.update("今日はいい天気ですね公園を散歩", afterPause: false)
        turn.update("はい", afterPause: true)
        XCTAssertEqual(turn.full, "今日はいい天気ですね公園を散歩はい")
    }

    func testSeedStartsTheTurnWithKnownText() {
        var turn = TalkTurnText()
        turn.seed("wait I want")
        turn.update("wait I want to go", afterPause: false)
        XCTAssertEqual(turn.full, "wait I want to go")
    }

    func testWithoutAPauseAFreshStartIsARevisionNotAReset() {
        var turn = TalkTurnText()
        turn.update("Yesterday I", afterPause: false)
        turn.update("went to the park", afterPause: false)
        XCTAssertEqual(turn.full, "went to the park", "no silence before the result: it replaces the segment")
    }

    func testAFinalRepeatingTheWholeTextIsNotDuplicated() {
        var turn = TalkTurnText()
        turn.update("I went to the store", afterPause: false)
        turn.update("and bought milk", afterPause: true)
        XCTAssertEqual(turn.finish("I went to the store, and bought milk."), "I went to the store, and bought milk.")
    }


}

final class TalkTurnTextJoinTests: XCTestCase {
    func testNoSpaceAfterJapanesePunctuationBeforeJapanese() {
        XCTAssertEqual(TalkTurnText.join("ありがとう。", "元気です"), "ありがとう。元気です")
        XCTAssertEqual(TalkTurnText.join("「はい」", "そうです"), "「はい」そうです")
    }

    func testSpaceBetweenLatinWords() {
        XCTAssertEqual(TalkTurnText.join("I went", "to the park"), "I went to the park")
    }
}
