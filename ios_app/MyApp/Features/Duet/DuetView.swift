import SwiftUI
import SharedProtocol

/// The Duet tab: the Hub Agent surface on the phone. It uses its own store so its conversation never mixes with
/// Type or Execute; the desktop host adds the Hub Agent system instructions for the "duet" surface.
struct DuetView: View {
    @EnvironmentObject var duetStore: DuetChatStore

    private let prompts: [(label: String, prompt: String)] = [
        ("Morning brief", "Give me a concise morning brief for the open project. Cover what changed, open risks, today's priorities and follow-ups to prepare for."),
        ("Plan my day", "Turn my open work into a realistic plan for today. Separate what must happen now from what can wait, and propose the first concrete step."),
        ("What changed?", "Summarize what changed in the open project recently, including relevant meetings, sources and code. Call out anything that needs my decision."),
        ("Prep next meeting", "Find the next meeting or event relevant to the project. Prepare a short agenda, the decisions to make and the follow-ups to confirm."),
        ("Find follow-ups", "Search the Library for commitments and follow-ups that are due or at risk. Show the owner and the next action for each."),
    ]

    var body: some View {
        // Register the Duet store as the base chat store so the shared chat screen reads this surface.
        LlmIdeControlView(
            embedded: true,
            screenTitle: "Duet",
            emptyIcon: "sparkles",
            emptyTitle: "What should I handle?",
            emptySubtitle: "Ask for a brief, a plan, what changed or meeting prep.",
            placeholder: "Message Duet",
            quickPrompts: prompts
        )
        .environmentObject(duetStore as LlmIdeChatStore)
    }
}
