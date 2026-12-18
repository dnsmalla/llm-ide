import SwiftUI
import SharedProtocol

struct SettingsView: View {
    @EnvironmentObject var connectionStore: ConnectionStore
    @EnvironmentObject var connection: ConnectionService
    @EnvironmentObject var syncStore: SyncStore
    @EnvironmentObject var talk: TalkService

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: DesignSystem.Spacing.lg) {

                VStack(alignment: .leading, spacing: DesignSystem.Spacing.sm) {
                    Text("CONNECTION")
                        .font(DesignSystem.Typography.footnoteFont.weight(.semibold))
                        .foregroundColor(DesignSystem.Colors.textTertiary)
                        .padding(.leading, DesignSystem.Spacing.xs)

                    if connectionStore.hasDevice {
                        VStack(spacing: 0) {
                            HStack(spacing: DesignSystem.Spacing.md) {
                                ZStack {
                                    Circle()
                                        .fill(statusColor.opacity(0.12))
                                        .frame(width: 40, height: 40)
                                    Image(systemName: "desktopcomputer")
                                        .font(.body)
                                        .foregroundColor(statusColor)
                                }
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(connectionStore.deviceIP)
                                        .font(DesignSystem.Typography.bodyFont
                                            .weight(.semibold).monospaced())
                                        .foregroundColor(DesignSystem.Colors.textPrimary)
                                    HStack(spacing: 4) {
                                        Circle()
                                            .fill(statusColor)
                                            .frame(width: 6, height: 6)
                                        Text(statusLabel)
                                            .font(DesignSystem.Typography.footnoteFont)
                                            .foregroundColor(DesignSystem.Colors.textSecondary)
                                    }
                                }
                                Spacer()
                                Text(connectionStore.hostApiPort > 0 ? ":\(connectionStore.hostApiPort)" : "")
                                    .font(DesignSystem.Typography.footnoteFont.monospaced())
                                    .foregroundColor(DesignSystem.Colors.textTertiary)
                            }
                            .padding(DesignSystem.Spacing.md)

                            Divider().padding(.horizontal, DesignSystem.Spacing.md)

                            hostFeatures

                            Divider().padding(.horizontal, DesignSystem.Spacing.md)

                            Button {
                                if connection.connectionStatus == .disconnected {
                                    connection.connect(ip: connectionStore.deviceIP, pin: connectionStore.devicePIN)
                                } else {
                                    connection.closeConnection()
                                }
                            } label: {
                                HStack {
                                    Image(systemName: connection.connectionStatus == .disconnected
                                          ? "arrow.clockwise" : "wifi.slash")
                                    Text(connection.connectionStatus == .disconnected
                                         ? "Reconnect" : "Close connection")
                                        .font(DesignSystem.Typography.bodyFont.weight(.medium))
                                }
                                .frame(maxWidth: .infinity)
                                .padding(DesignSystem.Spacing.md)
                                .foregroundColor(DesignSystem.Colors.primary)
                            }
                            .buttonStyle(.plain)

                            Divider().padding(.horizontal, DesignSystem.Spacing.md)

                            Button(role: .destructive) {
                                let token = connectionStore.hostApiToken
                                // One scan pairs both, so Forget must not leave this desktop in the Talk store. Talk paired
                                // with another host (an SSH server) is not this desktop and stays.
                                let talkToo = !talk.store.hostApiPin.isEmpty && talk.store.hostApiPin == connectionStore.hostApiPin
                                let talkToken = talk.store.hostApiToken
                                if talkToo { talk.controller.stop() }
                                Task {
                                    await connection.revokeOnHost(token: token)
                                    connection.disconnect()
                                    connectionStore.clear()
                                    connection.resetStoresForNewDevice()
                                    guard talkToo else { return }
                                    await talk.connection.revokeOnHost(token: talkToken)
                                    // A re-pair during the awaits stores a new token; clearing then would wipe that pairing.
                                    guard talk.store.hostApiToken == talkToken else { return }
                                    talk.connection.disconnect()
                                    talk.store.clear()
                                }
                            } label: {
                                HStack {
                                    Image(systemName: "xmark.circle")
                                    Text("Forget this desktop")
                                        .font(DesignSystem.Typography.bodyFont.weight(.medium))
                                }
                                .frame(maxWidth: .infinity)
                                .padding(DesignSystem.Spacing.md)
                                .foregroundColor(DesignSystem.Colors.danger)
                            }
                            .buttonStyle(.plain)
                        }
                        .background(DesignSystem.Colors.surface)
                        .clipShape(RoundedRectangle(cornerRadius: DesignSystem.Layout.cornerRadiusL, style: .continuous))
                        .shadow(color: .black.opacity(DesignSystem.Layout.shadowOpacity),
                                radius: DesignSystem.Layout.shadowRadius, x: 0, y: 2)
                    }
                }

                SyncSettingsCard()

                SourceReadSettingsCard()

                // Talk history was the History tab; it lives here now, next to the desktop chat archive.
                linkRow("clock.arrow.circlepath", "Talk history") { TalkHistoryView(talk: talk) }

                // The desktop's chats (live read or offline sync), formerly the History tab.
                if connection.servesV1Read || syncStore.phase != .off {
                    linkRow("bubble.left.and.bubble.right.fill", "Desktop chats") { ReadChatsView() }
                }

                if connection.servesV1Read {
                    linkRow("gauge.with.dots.needle.67percent", "Usage & limits") { UsageView() }
                }

                linkRow("questionmark.circle.fill", "Help & FAQ") { HelpView() }

                VStack(spacing: 0) {
                    HStack(spacing: DesignSystem.Spacing.md) {
                        Image(systemName: "info.circle.fill")
                            .font(.title3)
                            .foregroundColor(DesignSystem.Colors.primary)
                        Text("Version")
                            .font(DesignSystem.Typography.bodyFont.weight(.medium))
                            .foregroundColor(DesignSystem.Colors.textPrimary)
                        Spacer()
                        Text(appVersion)
                            .font(DesignSystem.Typography.subheadlineFont.monospaced())
                            .foregroundColor(DesignSystem.Colors.textTertiary)
                    }
                    .padding(DesignSystem.Spacing.md)

                    Divider().padding(.horizontal, DesignSystem.Spacing.md)

                    Text("LLM-IDE connects directly to your desktop over an encrypted, certificate-pinned link on Wi‑Fi or Tailscale. Offline sync and Box / GitLab reads go straight to the storage you chose — no LLM-IDE cloud.")
                        .font(DesignSystem.Typography.footnoteFont)
                        .foregroundColor(DesignSystem.Colors.textSecondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(DesignSystem.Spacing.md)
                }
                .background(DesignSystem.Colors.surface)
                .clipShape(RoundedRectangle(cornerRadius: DesignSystem.Layout.cornerRadiusL, style: .continuous))
            }
            .padding(DesignSystem.Layout.marginMobile)
        }
        .background(DesignSystem.Colors.background)
        .navigationTitle("Settings")
        .navigationBarTitleDisplayMode(.large)
    }

    /// A card row that opens `destination`: icon, title and a disclosure chevron.
    private func linkRow<D: View>(_ icon: String, _ title: String, @ViewBuilder destination: @escaping () -> D) -> some View {
        NavigationLink {
            destination()
        } label: {
            HStack(spacing: DesignSystem.Spacing.md) {
                Image(systemName: icon)
                    .font(.title3)
                    .foregroundColor(DesignSystem.Colors.primary)
                Text(title)
                    .font(DesignSystem.Typography.bodyFont.weight(.medium))
                    .foregroundColor(DesignSystem.Colors.textPrimary)
                Spacer()
                Image(systemName: "chevron.right")
                    .font(.footnote.weight(.semibold))
                    .foregroundColor(DesignSystem.Colors.textTertiary)
            }
            .padding(DesignSystem.Spacing.md)
            .background(DesignSystem.Colors.surface)
            .clipShape(RoundedRectangle(cornerRadius: DesignSystem.Layout.cornerRadiusL, style: .continuous))
        }
        .buttonStyle(.plain)
    }

    /// What the paired desktop says it serves, so a missing feature is explained rather than mysterious.
    @ViewBuilder
    private var hostFeatures: some View {
        if let caps = connection.hostCapabilities {
            let labels: [(String, String)] = [
                (HostApiCommand.chatSend.capability, "Chat"), (HostApiCommand.approvalsAnswer.capability, "Questions"),
                (HostApiCommand.toolApprovalsAnswer.capability, "Tool approvals"),
                (HostApiCommand.chatSessions.capability, "History & usage"),
            ]
            let missing = labels.filter { !caps.contains($0.0) }.map(\.1)
            VStack(alignment: .leading, spacing: 4) {
                Text("Desktop features")
                    .font(DesignSystem.Typography.footnoteFont.weight(.semibold))
                    .foregroundColor(DesignSystem.Colors.textSecondary)
                Text(labels.filter { caps.contains($0.0) }.map(\.1).joined(separator: " · "))
                    .font(DesignSystem.Typography.footnoteFont)
                    .foregroundColor(DesignSystem.Colors.textPrimary)
                if !missing.isEmpty {
                    Text("Off or not supported on this desktop: \(missing.joined(separator: ", ")).")
                        .font(DesignSystem.Typography.captionFont)
                        .foregroundColor(DesignSystem.Colors.textTertiary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(DesignSystem.Spacing.md)
        }
    }

    private var appVersion: String {
        let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "1.0"
        let build = Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "1"
        return "\(version) (\(build))"
    }

    private var statusColor: Color {
        switch connection.connectionStatus {
        case .connected:    return DesignSystem.Colors.success
        case .connecting:   return DesignSystem.Colors.primary
        case .disconnected: return DesignSystem.Colors.textTertiary
        }
    }

    private var statusLabel: String {
        switch connection.connectionStatus {
        case .connected:    return "Connected"
        case .connecting:   return "Connecting…"
        case .disconnected: return "Disconnected"
        }
    }
}
