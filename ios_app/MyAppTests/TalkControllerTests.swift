import XCTest
@testable import MyApp

@MainActor
private final class FakeListener: TalkListening {
    var language = "en-US"
    var onTranscript: ((String) -> Void)?
    var onFailure: ((String) -> Void)?
    var onEnded: (() -> Void)?
    private(set) var isActive = false
    private(set) var starts = 0
    private(set) var cancels = 0
    private var lastPartial = ""

    func start() { starts += 1; isActive = true; lastPartial = "" }
    /// Returns what was heard so far, as the real recognizer's final result would.
    func finish() async -> String { isActive = false; return lastPartial }
    func cancel() { cancels += 1; isActive = false }

    /// The recognizer reports a new partial transcript.
    func partial(_ text: String) { lastPartial = text; onTranscript?(text) }
    func fail(_ message: String) { onFailure?(message) }
    /// The recognizer ends by itself (silence or a final result), without `finish()`.
    func end() { isActive = false; onEnded?() }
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

    private func makeTalk() -> TalkController {
        speaker.listener = listener
        return TalkController(listener: listener, sender: sender, speaker: speaker, timer: timer)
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
        XCTAssertEqual(TalkController.silenceSeconds, 1.5)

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
}
