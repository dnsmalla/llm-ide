import Foundation
import AVFoundation
import Combine

/// Talk's microphone: the shared SpeechRecognizer, with the events the turn loop needs.
@MainActor
final class SpeechTalkListener: TalkListening {
    var onTranscript: ((String) -> Void)?
    var onFailure: ((String) -> Void)?
    var onEnded: (() -> Void)?
    private let speech = SpeechRecognizer()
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

/// Talk's voice: AVSpeechSynthesizer. The audio session is held only while a reply plays, and the category
/// is put back afterwards so the next listen starts from the app's own audio state.
@MainActor
final class SpeechTalkSpeaker: NSObject, TalkSpeaking, AVSpeechSynthesizerDelegate {
    private let synthesizer = AVSpeechSynthesizer()
    private var current: AVSpeechUtterance?
    private var done: CheckedContinuation<Void, Never>?
    private var savedCategory: AVAudioSession.Category?

    override init() {
        super.init()
        synthesizer.delegate = self
        NotificationCenter.default.addObserver(self, selector: #selector(audioInterrupted(_:)),
                                               name: AVAudioSession.interruptionNotification, object: nil)
    }

    func speak(_ text: String) async {
        guard !text.isEmpty else { return }
        // A second speak() must not orphan the first one's continuation: end the first before starting.
        if done != nil {
            current = nil
            synthesizer.stopSpeaking(at: .immediate)
            done?.resume()
            done = nil
        }
        let session = AVAudioSession.sharedInstance()
        if savedCategory == nil { savedCategory = session.category }
        try? session.setCategory(.playback, mode: .spokenAudio)
        try? session.setActive(true)
        let utterance = AVSpeechUtterance(string: text)
        // BCP-47 tag ("en-US") from the user's locale; nil falls back to the system voice.
        utterance.voice = AVSpeechSynthesisVoice(language: Locale.current.identifier.replacingOccurrences(of: "_", with: "-"))
        current = utterance
        await withCheckedContinuation { continuation in
            done = continuation
            synthesizer.speak(utterance)
        }
    }

    /// Does nothing unless a reply is playing, so it never releases a session the microphone is using.
    func stop() {
        guard current != nil else { return }
        synthesizer.stopSpeaking(at: .immediate)
        endSpeech()
    }

    private func endSpeech() {
        current = nil
        done?.resume()
        done = nil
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

    /// A call or Siri takes the audio session: the reply ends, so the controller never waits in `.speaking`.
    @objc private func audioInterrupted(_ note: Notification) {
        let type = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
        guard type == AVAudioSession.InterruptionType.began.rawValue else { return }
        Task { @MainActor [weak self] in self?.stop() }
    }

    /// A late callback for an utterance that is no longer current is ignored.
    private nonisolated func utteranceEnded(_ id: ObjectIdentifier) {
        Task { @MainActor in
            guard let current = self.current, ObjectIdentifier(current) == id else { return }
            self.endSpeech()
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
    func send(_ text: String) async throws -> String { throw TalkError.notPaired }
    func resume(requestId: String) async throws -> String { throw TalkError.notPaired }
    func cancel() {}
}
