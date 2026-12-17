import Foundation
import Combine

/// Loop from the phone: start a Factory run for chosen open issues, watch it, cancel it. A start waits for the
/// desktop's approval; the desktop claims and runs it, and Ship stays a desktop click. The phone sends issue ids only.
@MainActor
public final class LoopStore: ObservableObject {
    @Published public private(set) var runs: [HostApiLoopListResultRunsItem] = []
    @Published public private(set) var issues: [HostApiLoopIssuesResultIssuesItem] = []
    /// The desktop's own Loop journal for the project (Regression, Test, Factory… runs), newest first.
    @Published public private(set) var history: [HostApiLoopHistoryResultRunsItem] = []
    @Published public private(set) var loading = false
    @Published public var error: String?
    private weak var context: HostContext?
    /// Bumped by `reset()`: an answer that was still on its way then belongs to the old desktop and is dropped.
    private var epoch = 0

    public init(context: HostContext) { self.context = context }

    /// A forgotten or replaced desktop must not leave its runs on screen or keep polling for them.
    public func reset() {
        epoch += 1
        runs = []
        issues = []
        history = []
        loading = false
        error = nil
    }

    private var host: HostConnection? {
        guard context?.isConnected == true else { return nil }
        return context?.host
    }

    public func refresh(projectId: String?) async {
        guard let host else { return }
        let mine = epoch
        do {
            let list = try await host.send(.loopList, HostApiLoopListRequest(projectId: projectId), as: HostApiLoopListResult.self).runs
            guard mine == epoch else { return }
            runs = list
            if let projectId {
                let past = try await host.send(.loopHistory, HostApiLoopHistoryRequest(projectId: projectId), as: HostApiLoopHistoryResult.self).runs
                guard mine == epoch else { return }
                history = past
            } else { history = [] }
            error = nil
        } catch {
            guard mine == epoch else { return }
            self.error = error.hostApiText
        }
    }

    public func loadIssues(projectId: String?) async {
        // Never offer another project's issues: the list is cleared first and stays empty on a failure.
        issues = []
        guard let host else { error = "Not connected to the desktop."; return }
        loading = true
        let mine = epoch
        do {
            let list = try await host.send(.loopIssues, HostApiLoopIssuesRequest(limit: 50, projectId: projectId), as: HostApiLoopIssuesResult.self).issues
            guard mine == epoch else { return }
            issues = list
            error = nil
        } catch {
            guard mine == epoch else { return }
            self.error = error.hostApiText
        }
        loading = false
    }

    /// True when the desktop accepted the run (it then waits for approval on the desktop).
    @discardableResult
    public func start(issueIds: [String], projectId: String) async -> Bool {
        guard let host else { error = "Not connected to the desktop — the run was not started."; return false }
        do {
            _ = try await host.send(.loopStart, HostApiLoopStartRequest(issueIds: issueIds, projectId: projectId), as: HostApiLoopStartResult.self)
            error = nil
            await refresh(projectId: projectId)
            return true
        } catch { self.error = error.hostApiText; return false }
    }

    public func cancel(_ run: HostApiLoopListResultRunsItem, projectId: String?) async {
        guard let host else { return }
        do {
            _ = try await host.send(.loopCancel, HostApiLoopCancelRequest(id: run.id), as: HostApiLoopCancelResult.self)
            error = nil
        } catch { self.error = error.hostApiText }
        await refresh(projectId: projectId)
    }
}
