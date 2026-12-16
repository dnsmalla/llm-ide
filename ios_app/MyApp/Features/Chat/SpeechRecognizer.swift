import Foundation
import Speech
import AVFoundation

/// On-device speech-to-text for voice control. Publishes a live transcript
/// while listening; the caller takes the final transcript on finish().
///
/// Session lifecycle is guarded because both permission prompts are async: a
/// second `start()` arriving before the first finishes used to build a SECOND
/// AVAudioEngine and overwrite the first without tearing it down, leaving a
/// running engine holding the microphone (and an orphaned recognition task) for
/// the rest of the process. `finish()` also waits for the recognizer's FINAL
/// result instead of cancelling the task immediately, which previously threw
/// away everything past the last partial.
@MainActor
final class SpeechRecognizer: ObservableObject {
    @Published var transcript: String = ""
    @Published var isListening: Bool = false
    @Published var errorMessage: String?
    /// Every transcript the recognizer reports, partial or final. Talk's turn loop uses it for its silence timer.
    var onTranscriptUpdate: ((String) -> Void)?
    /// Runs once when a session is fully torn down (final result, error, watchdog or cancel).
    var onEnded: (() -> Void)?
    /// Normalised microphone level (0...1) of each captured buffer, for Talk's level meter.
    var onLevel: ((Float) -> Void)?
    /// Talk's barge-in: the session is the shared play-and-record one (`TalkAudioSession`) instead of `.record`.
    var voiceSession = false
    /// Adds punctuation to the transcript (Talk only; Ask-tab dictation keeps the recognizer's default).
    private let addsPunctuation: Bool
    /// How this session took the audio session, recorded at begin so teardown undoes exactly that, whatever
    /// `voiceSession` says by then.
    enum SessionHold { case none, shared, exclusive }
    private(set) var hold: SessionHold = .none

    private var recognizer: SFSpeechRecognizer?
    private var audioEngine: AVAudioEngine?
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    /// The engine's configuration-change observer (input route changed, e.g. AirPods disconnected).
    private var configObserver: NSObjectProtocol?
    /// True from the moment `start()` is called until the session is torn down.
    /// Set SYNCHRONOUSLY — `isListening` only flips after two async permission
    /// callbacks, so it cannot serve as the re-entrancy guard.
    private var isStarting = false
    /// Bumped by every `start()`/teardown. `beginSession` bails when its
    /// captured value is stale, so a Start immediately followed by Stop can no
    /// longer open the mic *after* the user asked it to stop (the permission
    /// callbacks are async and used to call `beginSession()` unconditionally).
    private var startGeneration = 0
    /// Backstop for `finish()`: it keeps the recognition task alive to collect
    /// the final result, so if that result never arrives the audio session
    /// would stay active in `.record` forever.
    private var finishWatchdog: Task<Void, Never>?
    /// Category to restore on teardown: leaving the app in `.record` affects
    /// any later playback.
    private var previousCategory: AVAudioSession.Category?

    /// `locale` pins the recognition language (Talk practises English whatever the phone's language is);
    /// nil follows the system.
    init(locale: Locale? = nil, addsPunctuation: Bool = false) {
        recognizer = locale.flatMap { SFSpeechRecognizer(locale: $0) } ?? SFSpeechRecognizer()
        self.addsPunctuation = addsPunctuation
    }

    /// Switches the recognition language; takes effect from the next `start()` (Talk stops the turn first).
    func setLocale(_ locale: Locale) {
        // Never swap the recognizer under a live task; an unsupported locale keeps the current one.
        guard !isListening, !isStarting, let next = SFSpeechRecognizer(locale: locale) else { return }
        recognizer = next
    }

    func start() {
        guard !isStarting, !isListening else { return }
        isStarting = true
        // A shared hold of the previous recognition (its final result not yet in) would leak its reference.
        if hold == .shared { releaseHeld() }
        startGeneration &+= 1
        let generation = startGeneration
        // A watchdog armed by the PREVIOUS finish() must not fire into this
        // session — it would tear down a live dictation mid-sentence.
        finishWatchdog?.cancel()
        finishWatchdog = nil
        // A task still collecting the previous finish()'s final result would be orphaned once the watchdog is gone.
        task?.cancel()
        task = nil
        transcript = ""
        errorMessage = nil
        SFSpeechRecognizer.requestAuthorization { [weak self] status in
            Task { @MainActor in
                guard let self, generation == self.startGeneration else { return }
                guard status == .authorized else {
                    self.errorMessage = "Speech recognition not allowed. Enable it in Settings → LLM-IDE."
                    self.isStarting = false
                    return
                }
                self.requestMicrophone { granted in
                    Task { @MainActor in
                        guard generation == self.startGeneration else { return }
                        guard granted else {
                            self.errorMessage = "Microphone access needed. Enable it in Settings → LLM-IDE."
                            self.isStarting = false
                            return
                        }
                        self.beginSession(generation: generation)
                    }
                }
            }
        }
    }

    /// `AVAudioSession.requestRecordPermission` is deprecated from iOS 17.
    private func requestMicrophone(_ completion: @escaping @Sendable (Bool) -> Void) {
        if #available(iOS 17.0, *) {
            AVAudioApplication.requestRecordPermission(completionHandler: completion)
        } else {
            AVAudioSession.sharedInstance().requestRecordPermission(completion)
        }
    }

    /// Stop listening and keep the current transcript for the caller.
    ///
    /// Stops feeding audio and closes the request, but leaves the recognition
    /// task running so its `isFinal` result can land — the old code cancelled
    /// the task here, so the caller only ever got the last PARTIAL
    /// transcription. `stopCapture` makes the mic release immediate either way.
    func finish() {
        guard isListening || isStarting else { return }
        // No generation bump here: the recognition callback drops results from a stale generation, and the
        // final result must still land. A start() still in flight is cancelled by `isStarting = false` below.
        stopCapture()
        request?.endAudio()
        request = nil
        isListening = false
        isStarting = false
        // `task` intentionally left alive; the recognitionTask callback clears
        // it once it reports a final result or an error. If neither ever
        // arrives, this watchdog restores the audio session anyway.
        guard task != nil else { return }
        let watchdogGeneration = startGeneration
        finishWatchdog?.cancel()
        finishWatchdog = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            guard !Task.isCancelled, let self,
                  // Only clean up the session this watchdog was armed for.
                  watchdogGeneration == self.startGeneration,
                  self.task != nil else { return }
            self.tearDown()
        }
    }

    /// Stop listening and discard the transcript.
    func cancel() {
        transcript = ""
        tearDown()
    }

    private func beginSession(generation: Int) {
        // Second guard: `start()`'s permission callbacks are async, so this can
        // still be reached twice, and a `finish()`/`cancel()` may have landed in
        // between. An engine already exists, or a newer/cancelled generation →
        // never build another.
        guard generation == startGeneration, isStarting, audioEngine == nil else {
            isStarting = false
            return
        }
        guard let recognizer, recognizer.isAvailable else {
            errorMessage = "Speech recognition is not available on this device."
            isStarting = false
            return
        }
        do {
            if voiceSession {
                try TalkAudioSession.acquire()
                hold = .shared
            } else {
                let session = AVAudioSession.sharedInstance()
                // Keep the first capture: a session still winding down from finish() is in `.record`,
                // and capturing that would make teardown restore `.record` instead of the app's category.
                if previousCategory == nil { previousCategory = session.category }
                hold = .exclusive
                // No `.duckOthers`: it is a playback/mixing option and has no
                // meaning for a `.record` category.
                try session.setCategory(.record, mode: .measurement)
                try session.setActive(true, options: .notifyOthersOnDeactivation)
            }

            let engine = AVAudioEngine()
            let request = SFSpeechAudioBufferRecognitionRequest()
            request.shouldReportPartialResults = true
            if recognizer.supportsOnDeviceRecognition {
                request.requiresOnDeviceRecognition = true
            }
            if addsPunctuation { request.addsPunctuation = true }

            let input = engine.inputNode
            // Echo cancellation for the barge-in mic: the voice's own output is removed from the input. Failure is
            // ignored; the mic still works without it.
            if voiceSession {
                try? input.setVoiceProcessingEnabled(true)
                // Other audio (the voice's playback) is only lowered slightly while the mic is on, so the reply stays loud.
                if #available(iOS 17.0, *) {
                    input.voiceProcessingOtherAudioDuckingConfiguration = AVAudioVoiceProcessingOtherAudioDuckingConfiguration(
                        enableAdvancedDucking: false, duckingLevel: .min)
                }
            }
            let format = input.outputFormat(forBus: 0)
            // installTap raises an uncatchable Objective-C exception on a zero-rate format (no mic route).
            guard format.sampleRate > 0, format.channelCount > 0 else {
                throw NSError(domain: "SpeechRecognizer", code: 1,
                              userInfo: [NSLocalizedDescriptionKey: "No microphone input is available"])
            }
            // Levels are computed only when someone listens (Ask-tab dictation has no meter).
            let wantsLevel = onLevel != nil
            input.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
                request.append(buffer)
                guard wantsLevel else { return }
                let level = Self.level(of: buffer)
                Task { @MainActor in self?.onLevel?(level) }
            }
            engine.prepare()
            try engine.start()

            audioEngine = engine
            self.request = request
            // The tap stops feeding audio after a route change: end the session instead of "listening" to nothing.
            configObserver = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { [weak self] _ in
                Task { @MainActor in
                    guard let self, generation == self.startGeneration else { return }
                    self.tearDown()
                }
            }
            isListening = true
            isStarting = false

            task = recognizer.recognitionTask(with: request) { [weak self] result, error in
                Task { @MainActor in
                    guard let self else { return }
                    // A STALE task's final result must not tear down (and bump
                    // the generation of) whatever session is live now — that
                    // silently cancelled the next start().
                    guard generation == self.startGeneration else { return }
                    if let result {
                        self.transcript = result.bestTranscription.formattedString
                        self.onTranscriptUpdate?(self.transcript)
                        if result.isFinal {
                            self.task = nil
                            self.tearDown()
                        }
                    }
                    if let error {
                        // Surfaced, not swallowed: listening used to die
                        // silently while the UI kept an error slot unused.
                        // "No speech detected" is a quiet turn, not a failure: tearDown's onEnded lets Talk listen again.
                        if self.isListening && !Self.isNoSpeech(error) {
                            self.errorMessage = "Speech recognition stopped: \(error.localizedDescription)"
                        }
                        self.task = nil
                        self.tearDown()
                    }
                }
            }
        } catch {
            errorMessage = "Could not start the microphone: \(error.localizedDescription)"
            tearDown()
        }
    }

    /// Release the microphone (engine + tap) without touching the recognition
    /// task — shared by `finish()` (which still wants the final result) and
    /// `tearDown()`.
    private func stopCapture() {
        audioEngine?.stop()
        audioEngine?.inputNode.removeTap(onBus: 0)
        audioEngine = nil
    }

    /// RMS of the buffer's first channel in dB, mapped from -50...-10 dB to 0...1.
    nonisolated static func level(of buffer: AVAudioPCMBuffer) -> Float {
        guard let samples = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return 0 }
        var sum: Float = 0
        for i in 0..<Int(buffer.frameLength) { sum += samples[i] * samples[i] }
        let rms = (sum / Float(buffer.frameLength)).squareRoot()
        let db = 20 * log10(max(rms, 1e-6))
        return min(max((db + 50) / 40, 0), 1)
    }

    /// Undoes how this recognizer took the session. An exclusive session is deactivated only when nobody else
    /// (the voice, in barge-in) holds the shared one.
    private func releaseHeld() {
        let taken = hold
        hold = .none
        switch taken {
        case .none:
            return
        case .shared:
            TalkAudioSession.release()
        case .exclusive:
            guard TalkAudioSession.users == 0 else { previousCategory = nil; return }
            let session = AVAudioSession.sharedInstance()
            try? session.setActive(false, options: .notifyOthersOnDeactivation)
            // Restore whatever category the app had before recording.
            if let previousCategory { try? session.setCategory(previousCategory) }
            previousCategory = nil
        }
    }

    /// Test seam: sets the recorded hold without starting a microphone, to check teardown after a flag change.
    func setHoldForTesting(_ hold: SessionHold) { self.hold = hold }

    /// The recognizer's "No speech detected" end (kAFAssistantErrorDomain 1110), reported after a silent wait.
    nonisolated static func isNoSpeech(_ error: Error) -> Bool {
        let e = error as NSError
        return e.domain == "kAFAssistantErrorDomain" && e.code == 1110
    }

    private func tearDown() {
        startGeneration &+= 1
        if let configObserver { NotificationCenter.default.removeObserver(configObserver) }
        configObserver = nil
        finishWatchdog?.cancel()
        finishWatchdog = nil
        stopCapture()
        task?.cancel()
        task = nil
        request = nil
        isListening = false
        isStarting = false
        releaseHeld()
        onEnded?()
    }
}

/// The one play-and-record session shared by Talk's microphone and voice while barge-in is on: echo cancellation
/// (`.voiceChat`) needs both directions in one session. Reference-counted: the first user sets it up, and the last
/// one to let go gives it back with the app's category restored.
@MainActor
enum TalkAudioSession {
    /// Holders of the session right now (read by tests).
    private(set) static var users = 0
    private static var savedCategory: AVAudioSession.Category?

    /// Throws the real setup error. The count is only kept when the session is up, so a failed acquire leaves it balanced.
    static func acquire() throws {
        users += 1
        guard users == 1 else { return }
        let session = AVAudioSession.sharedInstance()
        savedCategory = session.category
        do {
            try session.setCategory(.playAndRecord, mode: .voiceChat,
                                    options: [.defaultToSpeaker, .allowBluetooth, .allowBluetoothA2DP])
            // Haptics from the Talk UI are felt while the mic is on.
            try session.setAllowHapticsAndSystemSoundsDuringRecording(true)
            try session.setActive(true)
        } catch {
            users -= 1
            if let savedCategory { try? session.setCategory(savedCategory) }
            self.savedCategory = nil
            throw error
        }
    }

    static func release() {
        guard users > 0 else { return }
        users -= 1
        guard users == 0 else { return }
        let session = AVAudioSession.sharedInstance()
        try? session.setActive(false, options: .notifyOthersOnDeactivation)
        if let savedCategory { try? session.setCategory(savedCategory) }
        savedCategory = nil
    }
}
