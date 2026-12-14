import SwiftUI
import SharedProtocol

/// The Talk history screen, now under Settings: the Talk conversations on the Talk server (surface "talk") from the last day, newest first, grouped
/// into Today and Yesterday. The server deletes Talk sessions after one day (`sweepOldTalkSessions`), so this list is
/// the whole history. Swipe to delete, pull to refresh, tap for a read-only transcript. It lists and reads over the
/// Talk connection and never changes where Talk speaks to.
struct TalkHistoryView: View {
    let talk: TalkService
    @ObservedObject private var connection: ConnectionService
    @ObservedObject private var store: ConnectionStore
    @State private var deleteTarget: HostApiChatSessionsResultSessionsItem?
    @Environment(\.scenePhase) private var scenePhase
    /// The last refresh could not reach the Talk server: say so instead of "no conversations".
    @State private var unreachable = false

    init(talk: TalkService) {
        self.talk = talk
        _connection = ObservedObject(wrappedValue: talk.connection)
        _store = ObservedObject(wrappedValue: talk.store)
    }

    private var state: HostApiReadState { connection.readState }
    private var paired: Bool { !store.hostApiToken.isEmpty }
    /// Capabilities arrived and `read` is not among them: the host does not serve history, which is not "no sessions".
    private var notShared: Bool { connection.hostCapabilities != nil && !connection.servesV1Read }

    /// Today first, then Yesterday; anything older (a clock change, a sweep not yet run) goes under Earlier.
    private var groups: [(title: String, sessions: [HostApiChatSessionsResultSessionsItem])] {
        let calendar = Calendar.current
        var today: [HostApiChatSessionsResultSessionsItem] = [], yesterday = today, earlier = today
        for s in state.sessions {
            let d = Self.date(s)
            if calendar.isDateInToday(d) { today.append(s) } else if calendar.isDateInYesterday(d) { yesterday.append(s) } else { earlier.append(s) }
        }
        return [("Today", today), ("Yesterday", yesterday), ("Earlier", earlier)].filter { !$0.1.isEmpty }
    }

    static func date(_ s: HostApiChatSessionsResultSessionsItem) -> Date { Date(epochSeconds: Double(s.updatedAt) / 1000) }

    var body: some View {
        List {
            if let error = state.error {
                Section {
                    Label(error, systemImage: "exclamationmark.triangle.fill")
                        .font(DesignSystem.Typography.footnoteFont)
                        .foregroundColor(DesignSystem.Colors.danger)
                }
            }
            if !paired {
                emptyState("waveform", "Talk is not paired", "Pair the Talk server on the Talk tab. Your conversations will appear here.")
            } else if unreachable && state.sessions.isEmpty {
                emptyState("wifi.exclamationmark", "Talk server not reachable", "Check that Tailscale is on, then pull down to try again.")
            } else if notShared {
                emptyState("lock", "History is not shared", "This computer does not share Talk history with the phone.")
            } else if state.sessions.isEmpty {
                if state.loading { HStack { Spacer(); ProgressView(); Spacer() }.listRowBackground(Color.clear) }
                else { emptyState("waveform", "No conversations yet", "Tap the orb on the Talk tab and start talking. Conversations stay here for one day.") }
            } else {
                ForEach(groups, id: \.title) { group in
                    Section {
                        ForEach(group.sessions, id: \.id) { session in
                            NavigationLink {
                                TalkTranscriptView(connection: connection, id: session.id, title: session.title, date: Self.date(session))
                            } label: { row(session) }
                            .accessibilityHint("Opens this conversation read-only")
                            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                                Button(role: .destructive) { deleteTarget = session } label: { Label("Delete", systemImage: "trash") }
                            }
                        }
                    } header: {
                        Text(group.title)
                    }
                }
                if state.nextOffset != nil {
                    Button("Show more") { Task { await connection.reads.moreSessions() } }
                        .disabled(state.loading)
                }
                Section {} footer: {
                    Label("Conversations are deleted automatically after one day.", systemImage: "clock.badge.xmark")
                        .font(DesignSystem.Typography.footnoteFont)
                        .foregroundColor(DesignSystem.Colors.textTertiary)
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(DesignSystem.Colors.background.ignoresSafeArea())
        .navigationTitle("History")
        .confirmationDialog("Delete this conversation?", isPresented: Binding(
            get: { deleteTarget != nil },
            set: { if !$0 { deleteTarget = nil } }
        ), titleVisibility: .visible) {
            Button("Delete", role: .destructive) {
                // Connect first: a delete on a closed socket was a silent no-op.
                if let target = deleteTarget { Task { if await refresh() { await connection.reads.delete(id: target.id) } } }
                deleteTarget = nil
            }
            Button("Cancel", role: .cancel) { deleteTarget = nil }
        } message: {
            Text(deleteTarget?.phoneChat == true
                 ? "This is the conversation on the Talk tab. It is removed from the Talk server and Talk starts fresh. This cannot be undone."
                 : "The conversation is removed from the Talk server. This cannot be undone.")
        }
        .refreshable { await refresh() }
        .task { if paired { await refresh() } }
        // Listing dials the Talk socket; like the Talk tab, never leave it (and its reconnect loop) running in the background.
        // and reload on return: the close cleared the list, and a closed connection does not redial by itself.
        .onChange(of: scenePhase) { phase in
            if phase == .background { talk.stopAndClose() }
            else if phase == .active, paired { Task { await refresh() } }
        }
    }

    @discardableResult
    private func refresh() async -> Bool {
        let ok = await talk.refreshSessions()
        unreachable = !ok
        return ok
    }

    private func row(_ session: HostApiChatSessionsResultSessionsItem) -> some View {
        HStack(spacing: DesignSystem.Spacing.sm) {
            ZStack {
                Circle().fill(DesignSystem.Colors.primaryLight).frame(width: 36, height: 36)
                Image(systemName: session.phoneChat == true ? "waveform" : "text.bubble")
                    .font(.subheadline.weight(.semibold))
                    .foregroundColor(DesignSystem.Colors.primary)
            }
            .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: session.title)
                    .font(DesignSystem.Typography.bodyFont.weight(.medium))
                    .foregroundColor(DesignSystem.Colors.textPrimary)
                    .lineLimit(2)
                Text(session.phoneChat == true ? "Current conversation" : Self.date(session).formatted(date: .omitted, time: .shortened))
                    .font(DesignSystem.Typography.captionFont)
                    .foregroundColor(session.phoneChat == true ? DesignSystem.Colors.primary : DesignSystem.Colors.textTertiary)
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }

    private func emptyState(_ icon: String, _ title: String, _ message: String) -> some View {
        VStack(spacing: DesignSystem.Spacing.sm) {
            Image(systemName: icon)
                .font(.system(size: 36, weight: .regular))
                .foregroundColor(DesignSystem.Colors.textTertiary)
                .accessibilityHidden(true)
            Text(title)
                .font(DesignSystem.Typography.headlineFont)
                .foregroundColor(DesignSystem.Colors.textPrimary)
            Text(message)
                .font(DesignSystem.Typography.subheadlineFont)
                .foregroundColor(DesignSystem.Colors.textSecondary)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, DesignSystem.Spacing.xl)
        .listRowBackground(Color.clear)
        .accessibilityElement(children: .combine)
    }
}

/// One Talk session, read-only. Shown only while `readState.open` is this session, so a late reply for another
/// session never paints here.
struct TalkTranscriptView: View {
    @ObservedObject var connection: ConnectionService
    let id: String
    let title: String
    var date: Date? = nil

    private var open: HostApiOpenChat? { connection.readState.open?.id == id ? connection.readState.open : nil }

    var body: some View {
        ScrollViewReader { proxy in
        ScrollView {
            LazyVStack(spacing: DesignSystem.Spacing.sm) {
                if let error = connection.readState.error {
                    Label(error, systemImage: "exclamationmark.triangle.fill")
                        .font(DesignSystem.Typography.footnoteFont)
                        .foregroundColor(DesignSystem.Colors.danger)
                }
                if open?.nextBeforeSeq != nil {
                    Button("Show older") { Task { await connection.reads.older() } }
                        .disabled(connection.readState.loading)
                }
                if let open {
                    ForEach(open.messages.filter { $0.role == "user" || $0.role == "assistant" }, id: \.seq) { message in
                        TalkBubble(text: message.content, isLearner: message.role == "user")
                    }
                    Color.clear.frame(height: 1).id("talk-transcript-end")
                } else if connection.readState.loading {
                    ProgressView("Loading session…").font(DesignSystem.Typography.footnoteFont)
                }
            }
            .padding(DesignSystem.Spacing.md)
        }
        // Opens at the newest message; "Show older" prepends without moving the view (only the last seq triggers).
        .onChange(of: open?.messages.last?.seq) { _ in proxy.scrollTo("talk-transcript-end", anchor: .bottom) }
        .onAppear { proxy.scrollTo("talk-transcript-end", anchor: .bottom) }
        }
        .background(DesignSystem.Colors.background.ignoresSafeArea())
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                VStack(spacing: 0) {
                    Text(verbatim: title).font(DesignSystem.Typography.headlineFont).lineLimit(1)
                    if let date {
                        Text(date.formatted(date: .abbreviated, time: .shortened))
                            .font(DesignSystem.Typography.captionFont)
                            .foregroundColor(DesignSystem.Colors.textTertiary)
                    }
                }
                .accessibilityElement(children: .combine)
            }
        }
        .task { await connection.reads.open(id: id, title: title) }
        .onDisappear { connection.reads.close() }
    }
}
