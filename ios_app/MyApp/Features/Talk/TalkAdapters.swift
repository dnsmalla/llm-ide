import Foundation
import AVFoundation
import Combine
import Speech

/// Whether this iPhone recognises a practice language on the device (otherwise the audio goes to Apple's servers).
@MainActor
enum TalkSpeech {
    private static var cache: [String: Bool] = [:]
    /// True when recognised on the device, or when the language has no recognizer at all (then nothing is sent).
    static func isOnDevice(_ language: String) -> Bool {
        if let known = cache[language] { return known }
        let value = SFSpeechRecognizer(locale: Locale(identifier: language))?.supportsOnDeviceRecognition ?? true
        cache[language] = value
        return value
    }
}

/// Talk's microphone: the shared SpeechRecognizer, with the events the turn loop needs.
@MainActor
final class SpeechTalkListener: TalkListening {
    var onTranscript: ((String) -> Void)?
    var onFailure: ((String) -> Void)?
    var onEnded: (() -> Void)?
    var onLevel: ((Float) -> Void)?
    /// Barge-in: share the play-and-record session with the voice (set by the controller from interruptBySpeaking).
    var voiceSession = false {
        didSet { speech.voiceSession = voiceSession }
    }
    /// Recognise the practice language whatever the phone's language is.
    var language = "en-US" {
        didSet { speech.setLocale(Locale(identifier: language)) }
    }
    private let speech = SpeechRecognizer(locale: Locale(identifier: "en-US"), addsPunctuation: true)
    private var pendingFinish: CheckedContinuation<String, Never>?
    private var finishTimeout: Task<Void, Never>?
    private var failures: AnyCancellable?

    init() {
        speech.onTranscriptUpdate = { [weak self] text in self?.onTranscript?(text) }
        speech.onLevel = { [weak self] level in self?.onLevel?(level) }
        speech.onEnded = { [weak self] in
            guard let self else { return }
            if self.pendingFinish != nil { self.completeFinish() } else { self.onEnded?() }
        }
        failures = speech.$errorMessage
            .compactMap { $0 }
            .sink { [weak self] message in self?.onFailure?(message) }
    }

    func start() { speech.start() }

    /// The mic is off as soon as this is called. It returns once the recognizer's final result has landed
    /// (or the recognizer's own watchdog has torn the session down).
    func finish() async -> String {
        guard speech.isListening else { return speech.transcript }
        return await withCheckedContinuation { continuation in
            // A second finish() must not orphan the first continuation: release it with what was heard so far.
            completeFinish()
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

/// Talk's voice: AVSpeechSynthesizer, in the practice language (default en-US) whatever the phone's language is. Utterances queue behind
/// each other, so a reply can be spoken sentence by sentence while it is still streaming. The audio session is
/// held only while something is queued, and the category is put back afterwards so the next listen starts from
/// the app's own audio state.
@MainActor
final class SpeechTalkSpeaker: NSObject, TalkSpeaking, AVSpeechSynthesizerDelegate {
    private let synthesizer = AVSpeechSynthesizer()
    var language = "en-US" {
        didSet { voice = SpeechTalkSpeaker.bestVoice(for: language) }
    }
    private var voice = SpeechTalkSpeaker.bestVoice(for: "en-US")
    /// Barge-in: hold the shared play-and-record session (`TalkAudioSession`) instead of switching the category.
    var voiceSession = false
    /// Called when an utterance actually starts playing (the barge-in echo guard starts here).
    var onUtteranceStarted: (() -> Void)?
    /// Called (asynchronously) when the voice cannot play; the controller ends the turn with the message.
    var onFailure: ((String) -> Void)?
    /// Utterances queued or playing. Holding them keeps their object identity unique for the delegate callbacks.
    private var outstanding: [ObjectIdentifier: AVSpeechUtterance] = [:]
    private var waiters: [CheckedContinuation<Void, Never>] = []
    private var savedCategory: AVAudioSession.Category?
    /// True while the speech holds the audio session.
    private var sessionHeld = false
    /// How the session was held, fixed at hold time, so a flip of `voiceSession` cannot unbalance the release.
    private var heldShared = false

    override init() {
        super.init()
        synthesizer.delegate = self
        NotificationCenter.default.addObserver(self, selector: #selector(audioInterrupted(_:)),
                                               name: AVAudioSession.interruptionNotification, object: nil)
    }

    /// Best installed voice: exact locale premium, then enhanced, then the system default for it, else any
    /// voice of the same language in another region.
    private nonisolated static func bestVoice(for identifier: String) -> AVSpeechSynthesisVoice? {
        let all = AVSpeechSynthesisVoice.speechVoices()
        let exact = all.filter { $0.language == identifier }
        if let premium = exact.first(where: { $0.quality == .premium }) { return premium }
        if let enhanced = exact.first(where: { $0.quality == .enhanced }) { return enhanced }
        if let standard = AVSpeechSynthesisVoice(language: identifier) { return standard }
        let base = identifier.split(separator: "-").first.map(String.init) ?? identifier
        let sameLanguage = all.filter { $0.language.hasPrefix(base + "-") }
        return sameLanguage.first { $0.quality == .premium }
            ?? sameLanguage.first { $0.quality == .enhanced }
            ?? sameLanguage.first
    }

    func enqueue(_ text: String) {
        guard !text.isEmpty else { return }
        if outstanding.isEmpty, !holdSession() { return }
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = voice
        // The Settings sheet's speed is a multiplier of the system's default speaking rate.
        utterance.rate = min(max(AVSpeechUtteranceDefaultSpeechRate * TalkPrefs.speechRate, AVSpeechUtteranceMinimumSpeechRate), AVSpeechUtteranceMaximumSpeechRate)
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
        guard !outstanding.isEmpty || sessionHeld else { return }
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

    /// Returns false when the shared session could not be set up (reported through `onFailure`).
    private func holdSession() -> Bool {
        guard !sessionHeld else { return true }
        heldShared = voiceSession
        if heldShared {
            do {
                try TalkAudioSession.acquire()
            } catch {
                let reason = error.localizedDescription
                Task { @MainActor in self.onFailure?("Could not start the voice audio: \(reason)") }
                return false
            }
            sessionHeld = true
            return true
        }
        sessionHeld = true
        let session = AVAudioSession.sharedInstance()
        savedCategory = session.category
        try? session.setCategory(.playback, mode: .spokenAudio)
        try? session.setActive(true)
        return true
    }

    /// Gives the audio session back (restoring the category when it was not shared); a no-op while it is not held.
    private func releaseSession() {
        guard sessionHeld else { return }
        sessionHeld = false
        if heldShared {
            TalkAudioSession.release()
            return
        }
        // Another holder (a barge-in mic) may still need the shared session: then it is left alone.
        guard TalkAudioSession.users == 0 else {
            savedCategory = nil
            return
        }
        let session = AVAudioSession.sharedInstance()
        try? session.setActive(false, options: .notifyOthersOnDeactivation)
        if let savedCategory {
            try? session.setCategory(savedCategory)
            self.savedCategory = nil
        }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didStart utterance: AVSpeechUtterance) {
        Task { @MainActor in self.onUtteranceStarted?() }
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

/// One practice language Talk can both hear and speak.
struct TalkLanguage: Identifiable, Hashable {
    /// BCP-47 identifier, e.g. "ja-JP".
    let id: String
    /// Name in the phone's language, with the region, e.g. "Japanese (Japan)".
    let name: String
}

enum TalkLanguages {
    static let defaultId = "en-US"
    static let storageKey = "talk.language"

    static func name(for identifier: String) -> String {
        Locale.current.localizedString(forIdentifier: identifier) ?? identifier
    }

    /// Languages with both speech recognition and an installed voice (matched on language and region).
    /// English (US) and Japanese first, then alphabetical. Nepali and other unsupported ones never appear.
    nonisolated static func supported() -> [TalkLanguage] {
        let heard = Set(SFSpeechRecognizer.supportedLocales().map { $0.identifier.replacingOccurrences(of: "_", with: "-") })
        let spoken = Set(AVSpeechSynthesisVoice.speechVoices().map(\.language))
        let ids = heard.intersection(spoken)
        let pinned = [defaultId, "ja-JP"]
        let rest = ids.subtracting(pinned).map { TalkLanguage(id: $0, name: name(for: $0)) }
            .sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
        return pinned.filter(ids.contains).map { TalkLanguage(id: $0, name: name(for: $0)) } + rest
    }
}
