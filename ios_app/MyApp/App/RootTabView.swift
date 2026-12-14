import SwiftUI
import SharedProtocol

/// The paired shell: Talk first, a segmented Talk | Type switch (Talk is voice-only research, no text field; Type is the
/// typed Ask chat), then Work (Execute / Auto Tasks / Loop / Changes behind one segmented switch), Duet (the Hub Agent
/// surface) and Settings. The first tab is the landing tab; Duet keeps its own chat store and surface. History (the last
/// day of Talk conversations) and the desktop's chats live under Settings. Work groups the four host-gated screens so
/// the bar never exceeds iOS's five-tab limit.
struct RootTabView: View {
    let deviceName: String
    @EnvironmentObject var connection: ConnectionService
    @EnvironmentObject var syncStore: SyncStore
    @EnvironmentObject var llmIdeStore: LlmIdeChatStore
    @EnvironmentObject var duetStore: DuetChatStore
    @EnvironmentObject var usageStore: UsageStore
    @EnvironmentObject var projectsStore: ProjectsStore
    @EnvironmentObject var connectionStore: ConnectionStore

    enum Tab: Hashable { case chat, work, duet, settings }
    @State private var selection: Tab = .chat
    @State private var showLiveScanner = false
    /// The Talk server's pairing and turn loop, built once by AppModel (its own store and connection).
    @EnvironmentObject var talk: TalkService

    /// The Work screens this host currently serves, in display order. Each keeps the capability gate the
    /// standalone tab had; the Work tab exists only while at least one is available.
    private var workSections: [WorkSection] {
        let caps = connection.hostCapabilities
        let canCompose = caps?.contains("compose") == true
        let canRead = caps?.contains("read") == true
        var sections: [WorkSection] = []
        // The host refuses Execute without `tool_approvals` ("Execute cannot run from here"): no dead screen.
        if canCompose, caps?.contains("tool_approvals") == true { sections.append(.execute) }
        if canCompose, canRead { sections.append(.tasks) }
        if canCompose, canRead { sections.append(.loop) }
        // Every section reads the same last-known capabilities: a network blip keeps the Work tab (each screen shows
        // its own offline state) instead of the tab vanishing and moving the user off it.
        if canRead { sections.append(.changes) }
        return sections
    }

    /// Never leave the user on a tab whose gate just closed.
    private func leaveWorkIfUnavailable() {
        if workSections.isEmpty, selection == .work { selection = .chat }
    }

    var body: some View {
        TabView(selection: $selection) {
            NavigationStack {
                TalkHubView(deviceName: deviceName, talk: talk, onScan: { showLiveScanner = true })
            }
            .tabItem { Label("Talk", systemImage: "waveform") }
            .badge(TalkHubView.typeNeedsAnswer(llmIdeStore) ? 1 : 0)
            .tag(Tab.chat)

            if !workSections.isEmpty {
                NavigationStack { WorkView(sections: workSections) }
                    .tabItem { Label("Work", systemImage: selection == .work ? "hammer.fill" : "hammer") }
                    .tag(Tab.work)
            }

            NavigationStack { DuetView() }
                .tabItem { Label("Duet", systemImage: "sparkles") }
                .badge(TalkHubView.typeNeedsAnswer(duetStore) ? 1 : 0)
                .tag(Tab.duet)

            NavigationStack { SettingsView() }
                .tabItem { Label("Settings", systemImage: selection == .settings ? "gearshape.fill" : "gearshape") }
                .tag(Tab.settings)
        }
        .tint(DesignSystem.Colors.primary)
        .onChange(of: connection.hostCapabilities) { _ in
            leaveWorkIfUnavailable()
        }
        .sheet(isPresented: $showLiveScanner) {
            QRScannerSheet { scan in
                // The same two codes the first screen takes: a desktop pairing and an offline-sync enrollment.
                if let info = scan.desktop {
                    connectionStore.save(ip: info.ip, pin: info.pin, hostApiOffer: info.hostApiOffer, source: .qrScan, addresses: info.addresses)
                    connection.connect(ip: info.ip, pin: info.pin)
                }
                if let pair = scan.sync { syncStore.startEnrollment(pair) }
            }
        }
        .onAppear { refreshHostData() }
        .onChange(of: connection.connectionStatus) { status in
            if status == .connected { refreshHostData() }
        }
        // The host granted or withdrew a capability, or a different desktop was paired.
        .onChange(of: connection.hostCapabilities) { _ in
            if !connection.servesV1Read { usageStore.resetForNewDevice() }
            refreshHostData()
        }
        // The project picker changed: Settings → Desktop chats shows that project's chats only (API 128).
        .onChange(of: projectsStore.state.selectedId) { _ in
            guard connection.servesV1Read else { return }
            Task { await connection.reads.projectChanged() }
        }
        .onChange(of: connection.servesV1Read) { _ in leaveWorkIfUnavailable() }
    }

    private func refreshHostData() {
        guard connection.connectionStatus == .connected else { return }
        // `projects.list` is a `host` command (not gated on `read`): load the picker even when this
        // host serves no read screens. A failed list leaves the v1 team chat available.
        projectsStore.refresh()
        guard connection.servesV1Read else { return }
        usageStore.refresh()
        Task { await connection.reads.refresh() }
    }
}

// MARK: — Talk tab

/// The first tab: Talk (voice-only research) or Type (the typed Ask chat), behind one segmented switch. Only the
/// selected segment is shown, so its onDisappear runs on a switch: TalkView stops the voice loop and closes its
/// connection, and the Type chat cancels dictation. Each segment sets its own title and toolbar while shown.
struct TalkHubView: View {
    let deviceName: String
    let talk: TalkService
    let onScan: () -> Void
    @EnvironmentObject var connection: ConnectionService
    @EnvironmentObject var connectionStore: ConnectionStore
    @EnvironmentObject var llmIdeStore: LlmIdeChatStore

    enum Mode: Hashable { case talk, type }
    @State private var mode: Mode = .talk

    /// A pending command or tool approval, either one, means the desktop needs an answer in Type.
    static func typeNeedsAnswer(_ store: LlmIdeChatStore) -> Bool {
        store.pendingApproval != nil || store.pendingToolApproval != nil
    }

    var body: some View {
        Group {
            if mode == .talk {
                TalkView(talk: talk)
            } else {
                typeChat
            }
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            Picker("Talk or type", selection: $mode) {
                Text("Talk").tag(Mode.talk)
                Text(Self.typeNeedsAnswer(llmIdeStore) ? "Type •" : "Type").tag(Mode.type)
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, DesignSystem.Spacing.md)
            .padding(.vertical, DesignSystem.Spacing.xs)
            .background(.bar)
        }
    }

    /// The former Ask tab, unchanged.
    @ViewBuilder
    private var typeChat: some View {
        if connectionStore.hasDevice, !connection.requiresRepair {
            LlmIdeControlView(embedded: true)
                .safeAreaInset(edge: .top, spacing: 0) {
                    ContextBar(deviceName: deviceName)
                }
        } else {
            LiveChatPairingView(message: connection.requiresRepair ? connection.errorMessage : nil, onScan: onScan)
        }
    }
}

// MARK: — Work tab

/// The screens grouped under the Work tab.
enum WorkSection: Hashable, CaseIterable {
    case execute, tasks, loop, changes

    var title: String {
        switch self {
        case .execute: return "Execute"
        case .tasks:   return "Tasks"
        case .loop:    return "Loop"
        case .changes: return "Changes"
        }
    }
}

/// Hosts the Work screens behind a segmented switch. The screens are unchanged: each still contributes its own
/// title and toolbar to the enclosing `NavigationStack`, so switching segments swaps the nav bar with it.
/// The switch hides when the host serves a single screen, since a one-option control is noise.
struct WorkView: View {
    let sections: [WorkSection]
    @State private var chosen: WorkSection = .execute

    /// `chosen` can name a screen whose capability was withdrawn while it was selected.
    private var current: WorkSection {
        sections.contains(chosen) ? chosen : (sections.first ?? .execute)
    }

    /// Sections opened at least once. They stay mounted (only hidden) so a segment switch keeps their @State — an Execute
    /// draft, a commit message, a running task sheet — the way separate tabs did. Mounting waits for the first visit so
    /// launching the app does not run every screen's loads.
    @State private var visited: Set<WorkSection> = []

    @ViewBuilder
    private func screen(for section: WorkSection) -> some View {
        switch section {
        case .execute: ExplorerChatView()
        case .tasks:   TasksView()
        case .loop:    LoopView()
        case .changes: ChangesView()
        }
    }

    var body: some View {
        ZStack {
            ForEach(sections, id: \.self) { section in
                if section == current || visited.contains(section) {
                    screen(for: section)
                        .opacity(section == current ? 1 : 0)
                        .allowsHitTesting(section == current)
                        .accessibilityHidden(section != current)
                }
            }
        }
        .onAppear { visited.insert(current) }
        .onChange(of: current) { newValue in visited.insert(newValue) }
        .safeAreaInset(edge: .top, spacing: 0) {
            if sections.count > 1 {
                Picker("Work", selection: Binding(get: { current }, set: { chosen = $0 })) {
                    ForEach(sections, id: \.self) { section in
                        Text(section.title).tag(section)
                    }
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, DesignSystem.Spacing.md)
                .padding(.vertical, DesignSystem.Spacing.xs)
                .background(.bar)
            }
        }
    }
}

/// Shown on the Chat tab when only offline sync is enrolled: sync is read-only, so live Chat needs a Host API pairing.
struct LiveChatPairingView: View {
    /// Why a saved pairing needs replacing (the desktop's identity changed); replaces the offline-sync explanation.
    var message: String?
    let onScan: () -> Void
    var body: some View {
        VStack(spacing: DesignSystem.Spacing.lg) {
            Image(systemName: "bubble.left.and.bubble.right")
                .font(.largeTitle)
                .foregroundColor(DesignSystem.Colors.primary)
            Text("Live Chat needs the desktop")
                .font(DesignSystem.Typography.titleFont.weight(.bold))
                .foregroundColor(DesignSystem.Colors.textPrimary)
                .multilineTextAlignment(.center)
            Text(message ?? "Offline sync only copies chats and history to this iPhone. To send messages, questions and approvals, pair the desktop's live connection.")
                .font(DesignSystem.Typography.bodyFont)
                .foregroundColor(DesignSystem.Colors.textSecondary)
                .multilineTextAlignment(.center)
            Button(action: onScan) {
                Label("Scan live pairing QR", systemImage: "qrcode.viewfinder")
                    .font(DesignSystem.Typography.bodyFont.weight(.semibold))
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 12)
            }
            .buttonStyle(.borderedProminent)
            Text("Desktop: Settings → Phone and browser → Live Chat pairing.")
                .font(DesignSystem.Typography.captionFont)
                .foregroundColor(DesignSystem.Colors.textTertiary)
                .multilineTextAlignment(.center)
        }
        .padding(DesignSystem.Layout.marginMobile)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(DesignSystem.Colors.background)
    }
}

// MARK: — Connection strip

/// Slim strip under the Chat nav bar: which desktop this is, whether the link is live, and a one-tap
/// Reconnect when it isn't.
struct ContextBar: View {
    let deviceName: String
    @EnvironmentObject var connection: ConnectionService
    @EnvironmentObject var connectionStore: ConnectionStore
    @EnvironmentObject var usageStore: UsageStore

    var body: some View {
        HStack(spacing: DesignSystem.Spacing.sm) {
            if !deviceName.isEmpty {
                HStack(spacing: 6) {
                    Image(systemName: "desktopcomputer")
                    Text(deviceName).lineLimit(1)
                }
                .font(DesignSystem.Typography.captionFont.weight(.medium))
                .foregroundColor(DesignSystem.Colors.textSecondary)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(DesignSystem.Colors.surfaceSecondary, in: Capsule())
                .accessibilityLabel("Desktop \(deviceName)")
            }

            Spacer(minLength: 0)

            if connection.connectionStatus == .disconnected, connectionStore.hasDevice {
                Button("Reconnect") {
                    connection.connect(ip: connectionStore.deviceIP, pin: connectionStore.devicePIN)
                }
                .font(DesignSystem.Typography.captionFont.weight(.semibold))
                .buttonStyle(.bordered)
                .controlSize(.small)
            }
            if let mode = UsageStore.permissionLabel(usageStore.permissionMode) {
                Text(mode.text)
                    .font(DesignSystem.Typography.captionFont.weight(.semibold))
                    .padding(.horizontal, 8).padding(.vertical, 3)
                    .foregroundColor(mode.isRisky ? .white : DesignSystem.Colors.textSecondary)
                    .background(mode.isRisky ? DesignSystem.Colors.danger : DesignSystem.Colors.surfaceSecondary,
                                in: Capsule())
                    .accessibilityLabel("Desktop permission mode: \(mode.text)")
            }
            StatusPill(status: connection.connectionStatus)
        }
        .padding(.horizontal, DesignSystem.Spacing.md)
        .padding(.vertical, DesignSystem.Spacing.xs)
        .background(DesignSystem.Colors.background)
        .overlay(alignment: .bottom) { Divider() }
    }
}

struct StatusPill: View {
    let status: ConnectionService.ConnectionStatus

    private var color: Color {
        switch status {
        case .connected:    return DesignSystem.Colors.success
        case .connecting:   return DesignSystem.Colors.warning
        case .disconnected: return DesignSystem.Colors.danger
        }
    }
    private var label: String {
        switch status {
        case .connected:    return "Live"
        case .connecting:   return "Connecting"
        case .disconnected: return "Offline"
        }
    }

    var body: some View {
        HStack(spacing: 5) {
            Circle().fill(color).frame(width: 7, height: 7)
            Text(label)
                .font(DesignSystem.Typography.captionFont.weight(.medium))
                .foregroundColor(DesignSystem.Colors.textSecondary)
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Connection \(label)")
    }
}
