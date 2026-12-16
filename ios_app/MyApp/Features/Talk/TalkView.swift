import SwiftUI
import AVFoundation
import UIKit

/// English speaking practice: the conversation as chat bubbles, one large mic orb that runs the hands-free loop,
/// a one-line state caption and Stop. There is no text field on purpose. Until the Talk server is paired, the tab
/// shows the pairing instead.
struct TalkView: View {
    @ObservedObject private var talk: TalkService
    @ObservedObject private var store: ConnectionStore
    @ObservedObject private var controller: TalkController
    @Environment(\.scenePhase) private var scenePhase
    @State private var confirmUnpair = false
    @State private var showLanguages = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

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
        // The mic and the voice must not outlive the tab, the app going to the background, or an audio interruption.
        .onDisappear { stopAndClose() }
        .onChange(of: scenePhase) { phase in
            if phase == .background { stopAndClose() }
        }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)) { note in
            let type = (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt).flatMap(AVAudioSession.InterruptionType.init(rawValue:))
            if type == .began { controller.stop() }
        }
    }

    private var talkContent: some View {
        VStack(spacing: DesignSystem.Spacing.sm) {
            conversation
            if let error = controller.errorMessage {
                Text(error)
                    .font(DesignSystem.Typography.captionFont)
                    .foregroundColor(DesignSystem.Colors.danger)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, DesignSystem.Layout.marginMobile)
                    .accessibilityLabel("Error: \(error)")
            }
            controls
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(DesignSystem.Colors.background)
        // Every time the tab shows: the current conversation may have been deleted in Settings → Talk history meanwhile.
        .task { await reloadCurrent() }
        .onChange(of: controller.state) { _ in
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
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

    private var controls: some View {
        VStack(spacing: DesignSystem.Spacing.sm) {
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
            }
            Text(stateLabel)
                .font(DesignSystem.Typography.headlineFont)
                .foregroundColor(DesignSystem.Colors.textSecondary)
                .accessibilityHidden(true)
            Button {
                controller.tap()
            } label: {
                TalkOrb(state: controller.state, reduceMotion: reduceMotion)
            }
            .buttonStyle(.plain)
            .disabled(controller.state == .sending || talk.startingNew)
            .accessibilityLabel(stateLabel)
            .accessibilityHint(stateHint)
            Button {
                controller.stop()
            } label: {
                Label("Stop", systemImage: "stop.circle")
                    .font(DesignSystem.Typography.bodyFont.weight(.semibold))
            }
            .buttonStyle(.bordered)
            .disabled(controller.state == .idle)
            .accessibilityLabel("Stop talking")
        }
        .padding(.bottom, DesignSystem.Spacing.md)
    }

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

/// The big round mic button. Listening breathes, thinking spins a ring, speaking pulses; with Reduce Motion on
/// nothing moves and only the colour and icon change.
struct TalkOrb: View {
    let state: TalkState
    let reduceMotion: Bool
    @ScaledMetric(relativeTo: .title) private var size: CGFloat = 132
    @State private var pulse = false
    @State private var spin = false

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

    var body: some View {
        ZStack {
            Circle()
                .fill(color.opacity(0.18))
                .frame(width: size * 1.45, height: size * 1.45)
                .scaleEffect(state == .listening && pulse ? 1.12 : 1)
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
                .scaleEffect(state == .speaking && pulse ? 1.08 : 1)
            Image(systemName: icon)
                .font(.system(size: size * 0.38))
                .foregroundColor(DesignSystem.Colors.onPrimary)
        }
        .frame(width: size * 1.45, height: size * 1.45)
        .onAppear { restartAnimation() }
        .onChange(of: state) { _ in restartAnimation() }
    }

    /// Resets both flags without animating, then starts the loop for the new state on the next turn of the run loop.
    private func restartAnimation() {
        var reset = Transaction()
        reset.disablesAnimations = true
        withTransaction(reset) {
            pulse = false
            spin = false
        }
        guard !reduceMotion, state != .idle else { return }
        DispatchQueue.main.async {
            if state == .sending {
                withAnimation(.linear(duration: 1).repeatForever(autoreverses: false)) { spin = true }
            } else {
                let duration = state == .listening ? 1.2 : 0.5
                withAnimation(.easeInOut(duration: duration).repeatForever(autoreverses: true)) { pulse = true }
            }
        }
    }
}
