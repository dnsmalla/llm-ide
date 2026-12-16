import SwiftUI
import AVFoundation
import UIKit

/// English speaking practice in voice mode: a large breathing orb that runs the hands-free loop, live captions
/// (the words heard while listening, the last lines while the partner speaks), and a row of Mute, Transcript,
/// Settings and End. The full conversation is one tap away in a sheet. There is no text field on purpose. Until the
/// Talk server is paired, the tab shows the pairing instead.
struct TalkView: View {
    @ObservedObject private var talk: TalkService
    @ObservedObject private var store: ConnectionStore
    @ObservedObject private var controller: TalkController
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @AppStorage(TalkPrefs.interruptKey) private var interruptBySpeaking = false
    @State private var confirmUnpair = false
    @State private var showLanguages = false
    @State private var showSettings = false
    @State private var showTranscript = false
    /// True from the start of a reply until it is cut off or the conversation goes idle: the reply is announced once.
    @State private var replyPending = false

    init(talk: TalkService) {
        _talk = ObservedObject(wrappedValue: talk)
        _store = ObservedObject(wrappedValue: talk.store)
        _controller = ObservedObject(wrappedValue: talk.controller)
    }

    /// Paired means a token: a typed PIN alone is still a pairing in progress.
    private var isPaired: Bool { !store.hostApiToken.isEmpty }

    var body: some View {
        Group {
            if isPaired {
                talkContent
            } else {
                TalkPairingView(talk: talk)
            }
        }
        .navigationTitle("Talk")
        .toolbar {
            if isPaired {
                ToolbarItemGroup(placement: .topBarLeading) {
                    Button { Task { await talk.startNewSession() } } label: { Image(systemName: "square.and.pencil") }
                        .accessibilityLabel("New talk")
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Unpair") { confirmUnpair = true }
                        .accessibilityLabel("Unpair Talk server")
                }
            }
        }
        .confirmationDialog("Unpair the Talk server?", isPresented: $confirmUnpair, titleVisibility: .visible) {
            Button("Unpair Talk server", role: .destructive) { unpair() }
        } message: {
            Text("This phone forgets the Talk server only. The desktop's own connection is not affected.")
        }
        .sheet(isPresented: $showLanguages) { TalkLanguageView(talk: talk) }
        .sheet(isPresented: $showSettings) { TalkSettingsView() }
        .sheet(isPresented: $showTranscript) { transcriptSheet }
        // The controller's turn events drive the haptics and the VoiceOver announcement.
        .onAppear {
            controller.interruptBySpeaking = interruptBySpeaking
            controller.onEvent = { event in
                TalkView.haptic(event)
                announceAfter(event)
            }
        }
        .onChange(of: interruptBySpeaking) { value in controller.interruptBySpeaking = value }
        .onChange(of: controller.state) { state in
            if state == .idle { replyPending = false }
        }
        // The mic and the voice must not outlive the tab, the app going to the background, or an audio interruption.
        .onDisappear {
            controller.onEvent = nil
            stopAndClose()
        }
        .onChange(of: scenePhase) { phase in
            if phase == .background { stopAndClose() }
        }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)) { note in
            let type = (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt).flatMap(AVAudioSession.InterruptionType.init(rawValue:))
            if type == .began { controller.stop() }
        }
    }

    /// VoiceOver hears the partner's full reply once, when a finished reply hands back to listening. Not after the
    /// first tap from idle, and not when the reply was cut off by a barge-in.
    private func announceAfter(_ event: TalkEvent) {
        switch event {
        case .startedSpeaking:
            replyPending = true
        case .interrupted:
            replyPending = false
        case .startedListening:
            guard replyPending else { return }
            replyPending = false
            guard let reply = controller.messages.last(where: { $0.role == .partner })?.text,
                  !reply.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
            UIAccessibility.post(notification: .announcement, argument: reply)
        case .endedTurn:
            break
        }
    }

    private var talkContent: some View {
        VStack(spacing: DesignSystem.Spacing.sm) {
            languageBar
            captions
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding(.horizontal, DesignSystem.Layout.marginMobile)
            if let error = controller.errorMessage {
                Text(error)
                    .font(DesignSystem.Typography.captionFont)
                    .foregroundColor(DesignSystem.Colors.danger)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, DesignSystem.Layout.marginMobile)
                    .accessibilityLabel("Error: \(error)")
            }
            Text(stateLabel)
                .font(DesignSystem.Typography.headlineFont)
                .foregroundColor(DesignSystem.Colors.textSecondary)
                .accessibilityHidden(true)
            orbButton
            if controller.isMuted {
                Text("Microphone muted")
                    .font(DesignSystem.Typography.captionFont)
                    .foregroundColor(DesignSystem.Colors.textTertiary)
                    .accessibilityHidden(true)
            }
            controlsRow
        }
        .padding(.bottom, DesignSystem.Spacing.md)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(DesignSystem.Colors.background)
        // Every time the tab shows: the current conversation may have been deleted in Settings → Talk history meanwhile.
        .task { await reloadCurrent() }
    }

    // MARK: Top bar

    private var languageBar: some View {
        VStack(spacing: DesignSystem.Spacing.xs) {
            Button {
                // The mic must not stay on behind the sheet.
                controller.stop()
                showLanguages = true
            } label: {
                Label(languageName, systemImage: "globe")
                    .font(DesignSystem.Typography.captionFont)
            }
            .buttonStyle(.bordered)
            .accessibilityLabel("Practice language, \(languageName)")
            if !TalkSpeech.isOnDevice(talk.language) {
                // Privacy: say so when this iPhone cannot recognise the language itself.
                Text("Your speech in \(languageName) is recognised by Apple's servers on this iPhone.")
                    .font(DesignSystem.Typography.captionFont)
                    .foregroundColor(DesignSystem.Colors.textTertiary)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, DesignSystem.Layout.marginMobile)
            }
        }
        .padding(.top, DesignSystem.Spacing.sm)
    }

    // MARK: Live captions

    /// The words heard so far while listening; otherwise the last lines of the conversation, the newest in full and
    /// the older ones fading. Before the first turn, a hint.
    @ViewBuilder private var captions: some View {
        if controller.state == .listening {
            Text(controller.transcript.isEmpty ? "Start speaking…" : controller.transcript)
                .font(DesignSystem.Typography.titleFont)
                .foregroundColor(controller.transcript.isEmpty ? DesignSystem.Colors.textTertiary : DesignSystem.Colors.textPrimary)
                .multilineTextAlignment(.center)
                .accessibilityLabel(controller.transcript.isEmpty ? "Listening" : "You are saying: \(controller.transcript)")
        } else if recentLines.isEmpty {
            Text("Practise \(languageName). Tap the orb and start talking.")
                .font(DesignSystem.Typography.bodyFont)
                .foregroundColor(DesignSystem.Colors.textTertiary)
                .multilineTextAlignment(.center)
        } else {
            VStack(spacing: DesignSystem.Spacing.sm) {
                ForEach(Array(recentLines.enumerated()), id: \.element.id) { index, line in
                    let age = recentLines.count - 1 - index
                    Text(line.text)
                        .font(age == 0 ? DesignSystem.Typography.headlineFont : DesignSystem.Typography.calloutFont)
                        .foregroundColor(line.role == .learner ? DesignSystem.Colors.textSecondary : DesignSystem.Colors.textPrimary)
                        .multilineTextAlignment(.center)
                        .opacity([1, 0.55, 0.3][min(age, 2)])
                }
            }
            .accessibilityElement(children: .combine)
        }
    }

    /// The last three lines with text (a pending partner line has none yet).
    private var recentLines: [TalkMessage] {
        Array(controller.messages.filter { !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }.suffix(3))
    }

    // MARK: Orb and controls

    private var orbButton: some View {
        Button {
            controller.tap()
        } label: {
            TalkOrb(state: controller.state, level: CGFloat(controller.level), reduceMotion: reduceMotion)
        }
        .buttonStyle(.plain)
        .disabled(controller.state == .sending || talk.startingNew)
        .accessibilityLabel(stateLabel)
        .accessibilityHint(stateHint)
    }

    private var controlsRow: some View {
        HStack(spacing: DesignSystem.Spacing.lg) {
            controlButton(controller.isMuted ? "Unmute" : "Mute", systemImage: controller.isMuted ? "mic.slash.fill" : "mic.fill") {
                controller.toggleMute()
            }
            .accessibilityLabel(controller.isMuted ? "Unmute microphone" : "Mute microphone")
            .accessibilityAddTraits(controller.isMuted ? .isSelected : [])
            controlButton("Transcript", systemImage: "text.bubble") { showTranscript = true }
            controlButton("Settings", systemImage: "gearshape") { showSettings = true }
            controlButton("End", systemImage: "stop.circle.fill") { controller.end() }
                .foregroundColor(DesignSystem.Colors.danger)
                .disabled(controller.state == .idle)
                .accessibilityLabel("End conversation")
                .accessibilityHint("Stops listening and speaking and turns the microphone back on")
        }
        .padding(.horizontal, DesignSystem.Layout.marginMobile)
        // The four controls need their width: cap the text size so the row is not squeezed at the largest sizes.
        .dynamicTypeSize(...DynamicTypeSize.accessibility1)
    }

    /// One icon over a short caption. Colour comes from the surrounding `foregroundColor`.
    private func controlButton(_ title: String, systemImage: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: DesignSystem.Spacing.xs) {
                Image(systemName: systemImage)
                    .font(DesignSystem.Typography.titleFont)
                Text(title)
                    .font(DesignSystem.Typography.captionFont)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }
            .frame(minWidth: 64)
        }
        .buttonStyle(.plain)
        .foregroundColor(DesignSystem.Colors.textPrimary)
    }

    /// The conversation as chat bubbles, newest at the bottom, in the Transcript sheet.
    private var transcriptSheet: some View {
        NavigationStack {
            conversation
                .background(DesignSystem.Colors.background)
                .navigationTitle("Transcript")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .topBarTrailing) { Button("Done") { showTranscript = false } } }
        }
    }

    /// The bubbles, newest at the bottom. The partner's last bubble grows while its reply streams, and the words
    /// heard so far show as a faded learner bubble while listening.
    private var conversation: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: DesignSystem.Spacing.sm) {
                    if controller.messages.isEmpty && controller.state == .idle {
                        Text("Practise \(TalkLanguages.name(for: talk.language)). Tap the orb and start talking.")
                            .font(DesignSystem.Typography.bodyFont)
                            .foregroundColor(DesignSystem.Colors.textTertiary)
                            .multilineTextAlignment(.center)
                            .padding(.top, DesignSystem.Spacing.xl)
                    }
                    ForEach(controller.messages) { message in
                        TalkBubble(text: message.text, isLearner: message.role == .learner,
                                   isPending: message.role == .partner && message.text.isEmpty)
                    }
                    if controller.state == .listening, !controller.transcript.isEmpty {
                        TalkBubble(text: controller.transcript, isLearner: true, isFaded: true)
                    }
                    Color.clear.frame(height: 1).id(Self.bottomId)
                }
                .padding(.horizontal, DesignSystem.Layout.marginMobile)
                .padding(.top, DesignSystem.Spacing.sm)
            }
            .onChange(of: controller.messages) { _ in scrollToBottom(proxy) }
            .onChange(of: controller.transcript) { _ in scrollToBottom(proxy) }
        }
    }

    private static let bottomId = "talk-bottom"

    private func scrollToBottom(_ proxy: ScrollViewProxy) {
        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.15)) {
            proxy.scrollTo(Self.bottomId, anchor: .bottom)
        }
    }

    // MARK: Haptics

    /// Light on listening, soft when a turn closes, medium when the user cuts the partner off. Speaking is silent.
    private static func haptic(_ event: TalkEvent) {
        switch event {
        case .startedListening: UIImpactFeedbackGenerator(style: .light).impactOccurred()
        case .endedTurn: UIImpactFeedbackGenerator(style: .soft).impactOccurred()
        case .startedSpeaking: break
        case .interrupted: UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        }
    }

    // MARK: Data and lifecycle

    /// Shows the current Talk session's lines as the server has them. A failed read keeps what is on screen, and a turn
    /// started while the read was in flight is never overwritten.
    private func reloadCurrent() async {
        let before = controller.messages
        // A turn that ran (or finished) while the read was in flight is newer than the snapshot: keep it.
        guard let history = await talk.loadCurrentMessages(), controller.state == .idle, controller.messages == before else { return }
        controller.showHistory(history)
    }

    /// Closes the Talk socket and its reconnect loop, keeping the pairing: the next turn redials via the sender.
    private func stopAndClose() {
        talk.stopAndClose()
    }

    /// Forgets the Talk pairing only: the desktop's keys and connection are a separate store and connection.
    private func unpair() {
        controller.stop()
        let token = talk.store.hostApiToken
        Task {
            await talk.connection.revokeOnHost(token: token)
            talk.connection.disconnect()
            talk.store.clear()
        }
    }

    private var languageName: String { TalkLanguages.name(for: talk.language) }

    private var stateLabel: String {
        switch controller.state {
        case .idle: return "Tap to talk"
        case .listening: return "Listening…"
        case .sending: return "Thinking…"
        case .speaking: return "Speaking…"
        }
    }

    private var stateHint: String {
        switch controller.state {
        case .idle, .sending: return ""
        case .listening: return "Sends what you have said so far"
        case .speaking: return "Stops the reply and listens"
        }
    }
}

/// Voice settings: barge-in (beta) and the speaking speed. Both are stored in UserDefaults through `TalkPrefs`.
struct TalkSettingsView: View {
    @AppStorage(TalkPrefs.interruptKey) private var interruptBySpeaking = false
    @AppStorage(TalkPrefs.speechRateKey) private var speechRate = 1.0
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Toggle("Interrupt by speaking (beta)", isOn: $interruptBySpeaking)
                } footer: {
                    Text("Start talking while the partner is speaking to stop the reply and answer.")
                }
                Section("Voice") {
                    HStack {
                        Text("Speaking speed")
                        Spacer()
                        Text(String(format: "%.2f×", speechRate))
                            .monospacedDigit()
                            .foregroundColor(DesignSystem.Colors.textSecondary)
                    }
                    Slider(value: $speechRate, in: 0.8...1.25, step: 0.05)
                        .accessibilityLabel("Speaking speed")
                        .accessibilityValue(String(format: "%.2f times", speechRate))
                }
            }
            .navigationTitle("Talk settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .topBarTrailing) { Button("Done") { dismiss() } } }
        }
    }
}

/// Searchable list of the practice languages, a checkmark on the current one. Picking one keeps the conversation.
struct TalkLanguageView: View {
    @ObservedObject var talk: TalkService
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""

    private var shown: [TalkLanguage] {
        let all = talk.languages.isEmpty ? [TalkLanguage(id: talk.language, name: TalkLanguages.name(for: talk.language))] : talk.languages
        return query.isEmpty ? all : all.filter { $0.name.localizedCaseInsensitiveContains(query) || $0.id.localizedCaseInsensitiveContains(query) }
    }

    var body: some View {
        NavigationStack {
            List(shown) { language in
                Button {
                    talk.setLanguage(language.id)
                    dismiss()
                } label: {
                    HStack {
                        Text(language.name)
                        Spacer()
                        if language.id == talk.language { Image(systemName: "checkmark") }
                    }
                }
                .foregroundColor(DesignSystem.Colors.textPrimary)
                .accessibilityAddTraits(language.id == talk.language ? .isSelected : [])
            }
            .searchable(text: $query)
            .navigationTitle("Practice language")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .topBarTrailing) { Button("Done") { dismiss() } } }
        }
    }
}

/// One line of a conversation: the learner on the right, the partner on the left.
struct TalkBubble: View {
    let text: String
    let isLearner: Bool
    /// The partner has not said anything yet (the reply is still being written).
    var isPending = false
    /// The words heard so far, before the turn is sent.
    var isFaded = false

    var body: some View {
        HStack {
            if isLearner { Spacer(minLength: DesignSystem.Spacing.xl) }
            Text(isPending ? "…" : text)
                .font(DesignSystem.Typography.bodyFont)
                .foregroundColor(isLearner ? DesignSystem.Colors.onPrimary : DesignSystem.Colors.textPrimary)
                .padding(.horizontal, DesignSystem.Spacing.md)
                .padding(.vertical, DesignSystem.Spacing.sm)
                .background(
                    RoundedRectangle(cornerRadius: DesignSystem.Layout.cornerRadiusL, style: .continuous)
                        .fill(isLearner ? DesignSystem.Colors.primary : DesignSystem.Colors.surfaceSecondary)
                )
                .opacity(isFaded ? 0.5 : 1)
            if !isLearner { Spacer(minLength: DesignSystem.Spacing.xl) }
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .combine)
        .accessibilityLabel((isLearner ? "You: " : "Partner: ") + (isPending ? "thinking" : text))
    }
}

/// The voice-mode orb, the one big tap target. Idle breathes slowly, listening swells with the mic `level`, thinking
/// spins a ring, speaking pulses. With Reduce Motion on nothing animates: the size and colour are set statically.
struct TalkOrb: View {
    let state: TalkState
    /// Smoothed mic level, 0...1. Only read while listening.
    let level: CGFloat
    let reduceMotion: Bool
    @ScaledMetric(relativeTo: .title) private var scaledSize: CGFloat = 132
    @State private var breathe = false
    @State private var spin = false
    /// The orb grows with Dynamic Type only up to a cap, so the controls under it keep their room.
    private var size: CGFloat { min(scaledSize, 160) }

    private var color: Color {
        switch state {
        case .idle: return DesignSystem.Colors.primary
        case .listening: return DesignSystem.Colors.danger
        case .sending: return DesignSystem.Colors.primaryDark
        case .speaking: return DesignSystem.Colors.success
        }
    }

    private var icon: String {
        switch state {
        case .idle: return "mic"
        case .listening: return "mic.fill"
        case .sending: return "ellipsis"
        case .speaking: return "waveform"
        }
    }

    /// The inner disc's scale for the current state.
    private var coreScale: CGFloat {
        switch state {
        case .idle: return reduceMotion ? 1 : (breathe ? 1.04 : 0.97)
        case .listening: return reduceMotion ? 1.06 : 1 + 0.25 * level
        case .sending: return 0.96
        case .speaking: return reduceMotion ? 1.04 : (breathe ? 1.08 : 1)
        }
    }

    /// The soft halo behind the disc: it swells with the voice while listening.
    private var haloScale: CGFloat {
        guard state == .listening else { return coreScale }
        return reduceMotion ? 1.1 : 1 + 0.6 * level
    }

    var body: some View {
        ZStack {
            Circle()
                .fill(color.opacity(state == .listening ? 0.14 + 0.2 * Double(level) : 0.16))
                .frame(width: size * 1.45, height: size * 1.45)
                .scaleEffect(haloScale)
            if state == .sending {
                Circle()
                    .trim(from: 0, to: 0.3)
                    .stroke(color, style: StrokeStyle(lineWidth: 5, lineCap: .round))
                    .frame(width: size * 1.2, height: size * 1.2)
                    .rotationEffect(.degrees(spin ? 360 : 0))
            }
            Circle()
                .fill(color)
                .frame(width: size, height: size)
                .scaleEffect(coreScale)
            Image(systemName: icon)
                .font(.system(size: size * 0.38))
                .foregroundColor(DesignSystem.Colors.onPrimary)
        }
        .animation(reduceMotion ? nil : .spring(response: 0.3, dampingFraction: 0.6), value: level)
        .frame(width: size * 1.45, height: size * 1.45)
        .onAppear { restartAnimation() }
        .onChange(of: state) { _ in restartAnimation() }
        .onChange(of: reduceMotion) { _ in restartAnimation() }
        // Off screen the repeating loops stop; they start again on appear.
        .onDisappear { stopAnimation() }
    }

    /// Resets both flags without animating, which also stops any repeating loop.
    private func stopAnimation() {
        var reset = Transaction()
        reset.disablesAnimations = true
        withTransaction(reset) {
            breathe = false
            spin = false
        }
    }

    /// Restarts the loop for the current state on the next turn of the run loop.
    private func restartAnimation() {
        stopAnimation()
        guard !reduceMotion else { return }
        DispatchQueue.main.async {
            switch state {
            case .idle:
                withAnimation(.easeInOut(duration: 3.2).repeatForever(autoreverses: true)) { breathe = true }
            case .speaking:
                withAnimation(.easeInOut(duration: 0.6).repeatForever(autoreverses: true)) { breathe = true }
            case .sending:
                withAnimation(.linear(duration: 1.6).repeatForever(autoreverses: false)) { spin = true }
            case .listening:
                break
            }
        }
    }
}

/// Talk's preferences, shared by the screen and the speaker. Keys are the UserDefaults keys behind @AppStorage.
enum TalkPrefs {
    static let interruptKey = "talk.interruptBySpeaking"
    static let speechRateKey = "talk.speechRate"

    /// Speaking speed as a multiplier, 0.8...1.25; 1 when never set. The speaker must apply this to its rate.
    static var speechRate: Float {
        let value = UserDefaults.standard.double(forKey: speechRateKey)
        guard value > 0 else { return 1 }
        return Float(min(max(value, 0.8), 1.25))
    }
}
