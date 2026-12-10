import SwiftUI
import SharedProtocol

/// Execute chat: sends execute turns to the desktop, which does the work in the project and streams the result.
/// It is its own chat on the desktop (`surface: "execute"`), separate from the Ask tab's, with its own
/// New chat and Clear controls.
struct ExplorerChatView: View {
    @EnvironmentObject var connection: ConnectionService
    @EnvironmentObject var store: ExecuteChatStore
    @EnvironmentObject var projects: ProjectsStore
    @EnvironmentObject var askStore: LlmIdeChatStore
    @State private var text = ""
    @State private var showClearConfirm = false
    @FocusState private var isInputFocused: Bool

    private var canSend: Bool {
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !store.isStreaming
            && !askStore.isStreaming && connection.connectionStatus == .connected
    }

    private var transcript: some View {
        ScrollViewReader { proxy in
            ScrollView {
                // Spacing is 0: `ChatBubble` owns its own top gap so same-sender turns can sit closer together.
                LazyVStack(alignment: .leading, spacing: 0) {
                    if store.llmIdeMessages.isEmpty {
                        EmptyChatState(icon: "hammer", title: "Run a code change",
                                       subtitle: "Describe it; the desktop edits the project and reports back.")
                    }
                    ForEach(Array(store.llmIdeMessages.enumerated()), id: \.element.id) { index, message in
                        bubble(message, at: index)
                    }
                    approvalCard
                    Color.clear.frame(height: 1).id("bottom")
                }
                .padding(DesignSystem.Spacing.md)
            }
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: store.llmIdeMessages.last?.text) { _ in
                withAnimation { proxy.scrollTo("bottom", anchor: .bottom) }
            }
        }
    }

    private func bubble(_ message: ChatMessage, at index: Int) -> some View {
        let streaming = store.isStreaming && message.id == store.llmIdeMessages.last?.id
        let group = ChatBubble.grouping(in: store.llmIdeMessages, at: index)
        return ChatBubble(message: message, isFirstInGroup: group.isFirst, isLastInGroup: group.isLast,
                          isStreaming: streaming).id(message.id)
    }

    @ViewBuilder
    private var approvalCard: some View {
        if let request = store.pendingApproval {
            ApprovalQuestionCard(request: request) { selection in store.submitApproval(selection: selection) }
                .padding(.top, DesignSystem.Spacing.sm)
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            transcript
            if let tool = store.pendingToolApproval {
                ToolApprovalCard(request: tool, enabled: connection.connectionStatus == .connected) { store.submitToolApproval(allow: $0) }
                    .padding(.horizontal, DesignSystem.Spacing.md)
            }
            // Same composer as the Ask tab, so both chat surfaces look and feel identical. `canSend` is
            // re-checked here because the bar's return key also submits.
            ChatInputBar(text: $text, placeholder: "Describe the code change…", canSend: canSend,
                         isFocused: $isInputFocused) {
                guard canSend else { return }
                let prompt = text.trimmingCharacters(in: .whitespacesAndNewlines)
                Task { if await store.sendLlmideChat(prompt, mode: "execute"), text.trimmingCharacters(in: .whitespacesAndNewlines) == prompt { text = "" } }
            }
        }
        .hostScreenChrome(isBusy: store.isStreaming)
        .navigationTitle("Execute")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Button { store.newChat() } label: { Label("New chat", systemImage: "square.and.pencil") }
                        .disabled(store.isStreaming || !connection.supports(HostApiCommand.chatNew.capability))
                    Button(role: .destructive) { showClearConfirm = true } label: { Label("Delete this chat", systemImage: "trash") }
                        .disabled(store.llmIdeMessages.isEmpty || !connection.supports(HostApiCommand.chatHistoryClear.capability))
                } label: { Image(systemName: "ellipsis.circle") }
                .accessibilityLabel("Execute chat options")
            }
            if store.isStreaming {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(role: .destructive) { store.cancelStreaming() } label: { Image(systemName: "stop.fill") }
                        .accessibilityLabel("Stop the run")
                }
            }
        }
        .confirmationDialog("Delete this Execute chat?", isPresented: $showClearConfirm, titleVisibility: .visible) {
            Button("Delete on this iPhone and the desktop", role: .destructive) { store.clearLlmIdeChat() }
            Button("Cancel", role: .cancel) {}
        } message: { Text("The Ask chat is not affected. This can't be undone.") }
        .onAppear { store.loadSharedHistory() }
        .onChange(of: connection.connectionStatus) { status in if status == .connected { store.loadSharedHistory() } }
        .onChange(of: projects.state.selectedId) { _ in store.loadSharedHistory() }
        .background(DesignSystem.Colors.background.ignoresSafeArea())
    }
}
