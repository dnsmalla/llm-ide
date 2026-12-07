import Foundation
import AVFoundation
import Combine

/// Talk's microphone: the shared SpeechRecognizer, with the events the turn loop needs.
@MainActor
final class SpeechTalkListener: TalkListening {
    var onTranscript: ((String) -> Void)?
    var onFailure: ((String) -> Void)?
    var onEnded: (() -> Void)?
    // English practice: recognise en-US whatever the phone's language is.
    private let speech = SpeechRecognizer(locale: Locale(identifier: "en-US"))
    private var pendingFinish: CheckedContinuation<String, Never>?
    private var finishTimeout: Task<Void, Never>?
    private var failures: AnyCancellable?

    init() {
        speech.onTranscriptUpdate = { [weak self] text in self?.onTranscript?(text) }
        speech.onEnded = { [weak self] in
            guard let self else { return }
            if self.pendingFinish != nil { self.completeFinish() } else { self.onEnded?() }
        }
        failures = speech.$errorMessage
            .compactMap { $0 }
            .sink { [weak self] message in self?.onFailure?(message) }
    }

    var isActive: Bool { speech.isListening }

    func start() { speech.start() }

    /// The mic is off as soon as this is called. It returns once the recognizer's final result has landed
    /// (or the recognizer's own watchdog has torn the session down).
    func finish() async -> String {
        guard speech.isListening else { return speech.transcript }
        return await withCheckedContinuation { continuation in
            pendingFinish = continuation
            // Safety net: a session with no recognition task never tears down, so resume after 5 s regardless.
            finishTimeout = Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: 5_000_000_000)
                guard !Task.isCancelled, let self else { return }
                // Hand back what was heard, then tear the recognizer down before the turn moves on: left running, its
                // own watchdog would later release the audio session (and put back the record category) mid-reply.
                self.completeFinish()
                self.speech.cancel()
            }
            speech.finish()
        }
    }

    func cancel() { speech.cancel() }

    private func completeFinish() {
        finishTimeout?.cancel()
        finishTimeout = nil
        guard let pending = pendingFinish else { return }
        pendingFinish = nil
        pending.resume(returning: speech.transcript)
    }
}

/// Talk's voice: AVSpeechSynthesizer, English (en-US) whatever the phone's language is. Utterances queue behind
/// each other, so a reply can be spoken sentence by sentence while it is still streaming. The audio session is
/// held only while something is queued, and the category is put back afterwards so the next listen starts from
/// the app's own audio state.
@MainActor
final class SpeechTalkSpeaker: NSObject, TalkSpeaking, AVSpeechSynthesizerDelegate {
    private let synthesizer = AVSpeechSynthesizer()
    private let voice = SpeechTalkSpeaker.englishVoice()
    /// Utterances queued or playing. Holding them keeps their object identity unique for the delegate callbacks.
    private var outstanding: [ObjectIdentifier: AVSpeechUtterance] = [:]
    private var waiters: [CheckedContinuation<Void, Never>] = []
    private var savedCategory: AVAudioSession.Category?

    override init() {
        super.init()
        synthesizer.delegate = self
        NotificationCenter.default.addObserver(self, selector: #selector(audioInterrupted(_:)),
                                               name: AVAudioSession.interruptionNotification, object: nil)
    }

    /// The best en-US voice installed (premium, then enhanced), else the system's default en-US voice.
    private nonisolated static func englishVoice() -> AVSpeechSynthesisVoice? {
        let voices = AVSpeechSynthesisVoice.speechVoices().filter { $0.language == "en-US" }
        return voices.first { $0.quality == .premium }
            ?? voices.first { $0.quality == .enhanced }
            ?? AVSpeechSynthesisVoice(language: "en-US")
    }

    func enqueue(_ text: String) {
        guard !text.isEmpty else { return }
        if outstanding.isEmpty {
            let session = AVAudioSession.sharedInstance()
            if savedCategory == nil { savedCategory = session.category }
            try? session.setCategory(.playback, mode: .spokenAudio)
            try? session.setActive(true)
        }
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = voice
        outstanding[ObjectIdentifier(utterance)] = utterance
        synthesizer.speak(utterance)
    }

    func waitUntilFinished() async {
        // Nothing queued: the reply is done and the queue already drained, so the session is released here.
        guard !outstanding.isEmpty else { return releaseSession() }
        await withCheckedContinuation { waiters.append($0) }
    }

    /// Drops everything queued. Does nothing unless speech is queued, so it never releases a session the
    /// microphone is using.
    func stop() {
        guard !outstanding.isEmpty || savedCategory != nil else { return }
        // Cleared first: the cancel callbacks of the dropped utterances then find nothing and are ignored.
        outstanding.removeAll()
        synthesizer.stopSpeaking(at: .immediate)
        endSpeech()
    }

    private func endSpeech() {
        let pending = waiters
        waiters = []
        pending.forEach { $0.resume() }
        releaseSession()
    }

    /// Gives the audio session back and restores the category; a no-op while it is not held.
    private func releaseSession() {
        guard savedCategory != nil else { return }
        let session = AVAudioSession.sharedInstance()
        try? session.setActive(false, options: .notifyOthersOnDeactivation)
        if let savedCategory {
            try? session.setCategory(savedCategory)
            self.savedCategory = nil
        }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        utteranceEnded(ObjectIdentifier(utterance))
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        utteranceEnded(ObjectIdentifier(utterance))
    }

    /// A call or Siri takes the audio session: the speech ends, so the controller never waits in `.speaking`.
    @objc private func audioInterrupted(_ note: Notification) {
        let type = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
        guard type == AVAudioSession.InterruptionType.began.rawValue else { return }
        Task { @MainActor [weak self] in self?.stop() }
    }

    /// A late callback for an utterance that is no longer queued is ignored. The last one out ends the speech.
    private nonisolated func utteranceEnded(_ id: ObjectIdentifier) {
        Task { @MainActor in
            guard self.outstanding.removeValue(forKey: id) != nil, self.outstanding.isEmpty else { return }
            // A drain mid-reply keeps the session: only a waiting caller (reply done) or `stop()` releases it.
            if !self.waiters.isEmpty { self.endSpeech() }
        }
    }
}

/// The 1.5 s silence timer, on the main actor.
@MainActor
final class TaskTalkTimer: TalkTimer {
    private var task: Task<Void, Never>?

    func schedule(after seconds: TimeInterval, _ action: @escaping @MainActor () -> Void) {
        task?.cancel()
        task = Task { @MainActor in
            try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
            guard !Task.isCancelled else { return }
            action()
        }
    }

    func cancel() {
        task?.cancel()
        task = nil
    }
}

/// Placeholder until the Talk connection exists: every turn fails with the pairing message.
@MainActor
final class UnpairedTalkSender: TalkSending {
    func send(_ text: String, onDelta: @escaping @MainActor (String) -> Void) async throws -> String { throw TalkError.notPaired }
    func resume(requestId: String, onDelta: @escaping @MainActor (String) -> Void) async throws -> String { throw TalkError.notPaired }
    func cancel() {}
}
