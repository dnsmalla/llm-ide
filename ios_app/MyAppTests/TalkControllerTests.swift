import XCTest
@testable import MyApp

@MainActor
private final class FakeListener: TalkListening {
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
    /// Set by the test so the fake can tell whether the microphone is on while the voice plays.
    weak var listener: FakeListener?
    private(set) var spoken: [String] = []
    private(set) var stops = 0
    /// Must stay false: Talk never listens while it speaks.
    private(set) var micWasOnWhileSpeaking = false
    private var continuation: CheckedContinuation<Void, Never>?

    func speak(_ text: String) async {
        spoken.append(text)
        if listener?.isActive == true { micWasOnWhileSpeaking = true }
        await withCheckedContinuation { continuation = $0 }
    }

    func stop() { stops += 1; finishSpeaking() }

    /// The reply has played to its end.
    func finishSpeaking() { continuation?.resume(); continuation = nil }
}

@MainActor
private final class FakeSender: TalkSending {
    var sendResults: [Result<String, Error>] = []
    var resumeResults: [Result<String, Error>] = []
    private(set) var sent: [String] = []
    private(set) var resumed: [String] = []
    private(set) var cancels = 0
    /// When true, `send` waits until `cancel()`, like a server still working on the turn.
    var holdSend = false
    private var held: CheckedContinuation<String, Error>?

    func send(_ text: String) async throws -> String {
        sent.append(text)
        if holdSend {
            return try await withCheckedThrowingContinuation { held = $0 }
        }
        return try sendResults.removeFirst().get()
    }

    func resume(requestId: String) async throws -> String {
        resumed.append(requestId)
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
        XCTAssertEqual(talk.lastAnswer, "**Rust** is a [language](https://rust-lang.org).")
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
        await settle(talk.lastAnswer == "Recovered answer.")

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
