import SwiftUI

struct HelpView: View {
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: DesignSystem.Spacing.lg) {
                VStack(alignment: .leading, spacing: DesignSystem.Spacing.xs) {
                    Text("Help & FAQ")
                        .font(DesignSystem.Typography.titleFont.weight(.bold))
                        .foregroundColor(DesignSystem.Colors.textPrimary)
                    Text("Get help with LLM-IDE")
                        .font(DesignSystem.Typography.bodyFont)
                        .foregroundColor(DesignSystem.Colors.textSecondary)
                }

                VStack(alignment: .leading, spacing: DesignSystem.Spacing.lg) {
                    HelpSection(
                        title: "Pair with your desktop",
                        content: """
                        1. On the desktop: LLM-IDE → Settings → Phone and browser → "Live Chat pairing". It shows a QR code and a PIN.
                        2. On iPhone: tap Scan QR Code and point it at that QR. The QR carries the desktop's address and its security identity, which this iPhone pins.
                        3. When status shows Live, use the Type tab for the normal chat, or Duet for the Hub Agent. Talk history is under Settings → Talk history; the desktop's chats are under Settings → Desktop chats.
                        """
                    )
                    HelpSection(
                        title: "Changes",
                        content: """
                        • Work → Changes lists the files changed in the desktop's project. Tap a file to see its diff.
                        • Type a commit message and tap Commit all changed files, then Push branch to send the current branch to its upstream. Both ask you to confirm first.
                        • Viewing changes and diffs works with any pairing. Commit and Push need the desktop switch "Allow remote edits, commit, push and tests" (Settings → Phone and browser → Host API). It is off by default. After you turn it on, restart the core and scan the pairing QR again.
                        """
                    )
                    HelpSection(
                        title: "Offline sync",
                        content: """
                        • On the desktop: Settings → Phone and browser → Offline sync → Add a device for offline sync shows an enrollment QR.
                        • On iPhone: Settings → Sync → Scan a sync code. Chats, meetings and plans then arrive through the storage you chose (MEGA, your own server or Box), even while the desktop is off.
                        """
                    )
                    HelpSection(
                        title: "Permissions",
                        content: """
                        • Camera — to scan the pairing QR codes.
                        • Local Network — to reach the desktop on your Wi‑Fi. iOS asks the first time.
                        • Microphone and Speech Recognition — only to dictate chat messages.
                        """
                    )
                    HelpSection(
                        title: "Different networks",
                        content: "Install Tailscale on both devices. The desktop lists its Tailscale address first in the pairing QR, so a QR scanned on the tailnet keeps working away from home."
                    )
                    HelpSection(
                        title: "Can't connect?",
                        content: """
                        • LLM-IDE must be running on the desktop, on the same Wi‑Fi or Tailscale.
                        • "Security identity changed": the desktop's certificate changed — scan its pairing QR again.
                        • "Removed on the host": this iPhone was unpaired on the desktop — scan the QR again.
                        • Commit or Push shows an error such as "denied" or "capability unavailable": turn on "Allow remote edits, commit, push and tests" on the desktop, restart the core, then scan the QR again.
                        """
                    )
                }
                .padding(DesignSystem.Spacing.lg)
                .background(DesignSystem.Colors.surface)
                .cornerRadius(DesignSystem.Layout.cornerRadiusL)
                .shadow(color: .black.opacity(DesignSystem.Layout.shadowOpacity), radius: DesignSystem.Layout.shadowRadius, x: 0, y: 2)
            }
            .padding(DesignSystem.Layout.marginMobile)
        }
        .background(DesignSystem.Colors.background)
        .navigationTitle("Help")
        .navigationBarTitleDisplayMode(.large)
    }
}

private struct HelpSection: View {
    let title: String
    let content: String

    var body: some View {
        VStack(alignment: .leading, spacing: DesignSystem.Spacing.sm) {
            Text(title)
                .font(DesignSystem.Typography.bodyFont.weight(.semibold))
                .foregroundColor(DesignSystem.Colors.textPrimary)
            Text(content)
                .font(DesignSystem.Typography.bodyFont)
                .foregroundColor(DesignSystem.Colors.textSecondary)
            Divider()
        }
    }
}
