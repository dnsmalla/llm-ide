import SwiftUI
import SharedProtocol

/// The Talk sessions on the host (surface "talk"): title and relative date, swipe to delete, pull to refresh, tap
/// for a read-only transcript. It lists and reads over the Talk connection and never changes where Talk speaks to.
struct TalkSessionsView: View {
    let talk: TalkService
    @ObservedObject private var connection: ConnectionService
    @Environment(\.dismiss) private var dismiss
    @State private var deleteTarget: HostApiChatSessionsResultSessionsItem?

    init(talk: TalkService) {
        self.talk = talk
        _connection = ObservedObject(wrappedValue: talk.connection)
    }

    private var state: HostApiReadState { connection.readState }

    /// Capabilities arrived and `read` is not among them: the host does not serve history, which is not "no sessions".
    private var emptyMessage: String {
        connection.hostCapabilities != nil && !connection.servesV1Read
            ? "This computer does not share Talk history with the phone."
            : "No Talk sessions yet."
    }

    var body: some View {
        NavigationStack {
            List {
                if let error = state.error {
                    Section {
                        Label(error, systemImage: "exclamationmark.triangle.fill")
                            .font(DesignSystem.Typography.footnoteFont)
                            .foregroundColor(DesignSystem.Colors.danger)
                    }
                }
                Section {
                    if state.sessions.isEmpty {
                        Text(state.loading ? "Loading sessions…" : emptyMessage)
                            .font(DesignSystem.Typography.footnoteFont)
                            .foregroundColor(DesignSystem.Colors.textTertiary)
                    }
                    ForEach(state.sessions, id: \.id) { session in
                        NavigationLink {
                            TalkTranscriptView(connection: connection, id: session.id, title: session.title)
                        } label: {
                            row(session)
                        }
                        .accessibilityHint("Opens this session read-only")
                        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                            Button(role: .destructive) { deleteTarget = session } label: {
                                Label("Delete", systemImage: "trash")
                            }
                        }
                    }
                    if state.nextOffset != nil {
                        Button("More sessions") { Task { await connection.reads.moreSessions() } }
                            .disabled(state.loading)
                    }
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(DesignSystem.Colors.background.ignoresSafeArea())
            .navigationTitle("Talk sessions")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                }
            }
            .confirmationDialog("Delete this session?", isPresented: Binding(
                get: { deleteTarget != nil },
                set: { if !$0 { deleteTarget = nil } }
            ), titleVisibility: .visible) {
                Button("Delete", role: .destructive) {
                    if let target = deleteTarget { Task { await connection.reads.delete(id: target.id) } }
                    deleteTarget = nil
                }
                Button("Cancel", role: .cancel) { deleteTarget = nil }
            } message: {
                Text("The session and its messages are removed from the Talk server. This cannot be undone.")
            }
            .refreshable { await talk.refreshSessions() }
            .task { await talk.refreshSessions() }
        }
    }

    private func row(_ session: HostApiChatSessionsResultSessionsItem) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(verbatim: session.title).font(DesignSystem.Typography.bodyFont).lineLimit(2)
            Text(Date(epochSeconds: Double(session.updatedAt) / 1000).relativeTimeShort())
                .font(DesignSystem.Typography.captionFont)
                .foregroundColor(DesignSystem.Colors.textTertiary)
        }
        .accessibilityElement(children: .combine)
    }
}

/// One Talk session, read-only. Shown only while `readState.open` is this session, so a late reply for another
/// session never paints here.
struct TalkTranscriptView: View {
    @ObservedObject var connection: ConnectionService
    let id: String
    let title: String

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
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .task { await connection.reads.open(id: id, title: title) }
        .onDisappear { connection.reads.close() }
    }
}
