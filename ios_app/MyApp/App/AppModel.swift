import SwiftUI
import Combine
import SharedProtocol

/// The one place the app's object graph is built. The connection is created first; each feature store takes it
/// as its `HostContext` and registers itself as an event sink. `MyAppApp` owns a single `AppModel`, so adding a
/// feature means adding it here and nowhere else in the wiring.
@MainActor
final class AppModel: ObservableObject {
    let connectionStore = ConnectionStore()
    let connection = ConnectionService()
    /// The Talk server's own pairing (ADR 0024): separate keys and a separate connection, used only by the Talk tab;
    /// it never sends a project id (it has no projects store) or drives push.
    let talkConnectionStore = ConnectionStore(keyPrefix: "talk_")
    let talkConnection = ConnectionService(drivesPush: false, readSurface: "talk")
    let talk: TalkService
    let llmIdeStore: LlmIdeChatStore
    let executeStore: ExecuteChatStore
    let duetStore: DuetChatStore
    let usageStore: UsageStore
    let projectsStore: ProjectsStore
    let syncStore = SyncStore()
    let sourceReadStore = SourceReadStore()
    let tasksStore: TasksStore
    let loopStore: LoopStore
    private var projectsSink: AnyCancellable?

    init() {
        connection.connectionStore = connectionStore
        talkConnection.connectionStore = talkConnectionStore
        talk = TalkService(store: talkConnectionStore, connection: talkConnection)
        PushRegistrar.shared.connection = connection
        llmIdeStore = LlmIdeChatStore(context: connection)
        executeStore = ExecuteChatStore(context: connection)
        duetStore = DuetChatStore(context: connection)
        usageStore = UsageStore(connection: connection)
        projectsStore = ProjectsStore(connection: connection, connectionStore: connectionStore)
        tasksStore = TasksStore(context: connection)
        loopStore = LoopStore(context: connection)
        // Weak links, so a Forget (resetStoresForNewDevice) clears the Tasks and Loop screens too.
        connection.tasksStore = tasksStore
        connection.loopStore = loopStore
        // Remember the live project list for the offline-sync queue's picker (ids and names only).
        // `noteProjects` ignores an empty list, so a failed or still-loading session never erases it.
        projectsSink = projectsStore.$state.sink { [weak syncStore] state in
            syncStore?.noteProjects(state.projects.map { ($0.id, $0.name) }, selected: state.selectedId)
        }
        // One QR scan pairs both connections: a pairing PIN works once, so without this a code scanned on the Talk tab
        // paired Talk only and the Work tab (Execute, Tasks, Loop) never appeared, and the reverse left Talk unpaired.
        // Only a fresh pairing is copied, and only into an empty store, so a Forget is never undone by a reconnect.
        connection.onNewPairing = { [weak self] in
            guard let self, self.talkConnectionStore.adoptPairing(from: self.connectionStore) else { return }
            self.talkConnection.connect(ip: self.talkConnectionStore.deviceIP, pin: "")
        }
        talkConnection.onNewPairing = { [weak self] in
            guard let self, self.connectionStore.adoptPairing(from: self.talkConnectionStore) else { return }
            self.connection.connect(ip: self.connectionStore.deviceIP, pin: "")
        }
    }
}

extension View {
    /// Hands every store to the view tree by type, so screens read what they need with `@EnvironmentObject`.
    func injecting(_ model: AppModel) -> some View {
        environmentObject(model.connectionStore)
            .environmentObject(model.connection)
            .environmentObject(model.llmIdeStore)
            .environmentObject(model.executeStore)
            .environmentObject(model.duetStore)
            .environmentObject(model.usageStore)
            .environmentObject(model.projectsStore)
            .environmentObject(model.syncStore)
            .environmentObject(model.sourceReadStore)
            .environmentObject(model.tasksStore)
            .environmentObject(model.loopStore)
            .environmentObject(model.talk)
    }
}
