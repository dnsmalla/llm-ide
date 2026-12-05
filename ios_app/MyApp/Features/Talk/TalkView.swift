import SwiftUI
import AVFoundation

/// Voice-only research: one large mic button that runs the hands-free loop, the live transcript and the last
/// answer as captions, and Stop. There is no text field on purpose. Until the Talk server is paired, the tab
/// shows the pairing instead.
struct TalkView: View {
    let talk: TalkService
    @ObservedObject private var store: ConnectionStore
    @ObservedObject private var controller: TalkController
    @Environment(\.scenePhase) private var scenePhase
    @State private var confirmUnpair = false

    init(talk: TalkService) {
        self.talk = talk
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
        VStack(spacing: DesignSystem.Spacing.lg) {
            ScrollView {
                VStack(alignment: .leading, spacing: DesignSystem.Spacing.md) {
                    if !controller.transcript.isEmpty {
                        Text(controller.transcript)
                            .font(DesignSystem.Typography.bodyFont)
                            .foregroundColor(DesignSystem.Colors.textSecondary)
                            .accessibilityLabel("You said: \(controller.transcript)")
                    }
                    if !controller.lastAnswer.isEmpty {
                        Text(controller.lastAnswer)
                            .font(DesignSystem.Typography.bodyFont)
                            .foregroundColor(DesignSystem.Colors.textPrimary)
                            .accessibilityLabel("Answer: \(controller.lastAnswer)")
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }

            if let error = controller.errorMessage {
                Text(error)
                    .font(DesignSystem.Typography.captionFont)
                    .foregroundColor(DesignSystem.Colors.danger)
                    .multilineTextAlignment(.center)
                    .accessibilityLabel("Error: \(error)")
            }

            micButton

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
        .padding(DesignSystem.Layout.marginMobile)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(DesignSystem.Colors.background)
    }

    /// Closes the Talk socket and its reconnect loop, keeping the pairing: the next turn redials via the sender.
    private func stopAndClose() {
        controller.stop()
        talk.connection.closeConnection()
    }

    /// Forgets the Talk pairing only: the desktop's keys and connection are a separate store and connection.
    private func unpair() {
        controller.stop()
        talk.connection.disconnect()
        talk.store.clear()
    }

    private var micButton: some View {
        Button {
            controller.tap()
        } label: {
            VStack(spacing: DesignSystem.Spacing.sm) {
                Image(systemName: controller.state == .listening ? "mic.fill" : "mic")
                    .font(.system(size: 44))
                Text(stateLabel)
                    .font(DesignSystem.Typography.headlineFont)
            }
            .foregroundColor(DesignSystem.Colors.onPrimary)
            .frame(width: 180, height: 180)
            .background(Circle().fill(controller.state == .listening ? DesignSystem.Colors.danger : DesignSystem.Colors.primary))
        }
        .buttonStyle(.plain)
        .disabled(controller.state == .sending)
        .accessibilityLabel(stateLabel)
        .accessibilityHint(stateHint)
    }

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
