// One registry task run, for Run Now (Auto Tasks) and for the desktop scheduler, so both take the same path: the Loop
// stage for a shell task, the core route for core-route and agent tasks, a host action for desktop-action. No React
// here; the caller shows and records the outcome. A refusal that is not a failure carries a code in SKIP_CODES.
import { readRepoConfig } from "../settings/repo-config.ts";
import { createHostFs, type FsApi } from "../explorer/fs";
import { inSshMode, invokeHost } from "../shell/host";
import { projectStore } from "../shell/project-store";
import { normaliseProjectRoot } from "#auto-task/custom.ts";
import { changedPathArgs } from "#loop-core/worktree-run.ts";
import { shellBus } from "../shell/bus";
import type { CoreClient } from "../shell/core";
import { repoForIssue } from "#loop-core/factory.ts";
import { projectGuardedFs } from "#loop-core/run-manager.ts";
import { loadLoops } from "#loop-core/store.ts";
import { approveStage, approvalStatus } from "#loop-core/approvals-host.ts";
import { decideRun, resolvePath, type Resolve } from "#auto-task/usage.ts";
import { issuesFromNotesArgs } from "#auto-task/model.ts";
import { needsProjectRoot, taskById, taskFocus } from "./model.ts";
import { hasLinkedRepoFor } from "../../kit/src/repo.ts";
import { registeredProjectId, repoRelativeTo } from "./project.ts";
import { meetingArgs, readAgents } from "../meeting/agents.ts";
import { runTask, type TaskActions } from "./runner.ts";
import type { ScheduledOutcome } from "./schedule.ts";

export interface RegisteredRunInput {
  projectRoot: string;
  /** The user's own focus sentence for an agent task; null = the registry's. */
  promptOverride: string | null;
  /** A scheduled run never opens an approval dialog: it reuses a live approval or is skipped. */
  scheduled: boolean;
  core: Pick<CoreClient, "request">;
  fs?: FsApi;
  signal?: AbortSignal;
  log(line: string): void;
  /** The project open now; the shell's store by default. A run stops once it is no longer the one it started in. */
  activeProject?: () => string | null;
}

/**
 * Whether the project has a linked repository: the one check Auto Tasks other than Source Update need. In ssh mode the
 * clone must lie in the server project folder (see ui/kit/src/repo.ts), because the task runs there.
 */
export function hasLinkedRepo(projectRoot: string | null = null, ssh = false): boolean {
  try { return hasLinkedRepoFor(readRepoConfig().saved, projectRoot, ssh); } catch { return false; }
}

/** Paths git reports as changed right now; null when git cannot say. */
export async function changedPathsNow(projectRoot: string | null): Promise<string[] | null> {
  try { return await invokeHost<string[]>("loop_changed_paths", changedPathArgs(null, projectRoot)); } catch { return null; }
}

/** The Factory's own run path (the bus uses the same functions), loaded on first use as the Issues screen does. */
const taskActions: TaskActions = {
  startFactory: async (ids, root) => (await import("#loop-core/run-manager-host.ts")).startIssueRuns(root, ids),
  factoryItemKeys: async (root) => (await import("#loop-core/run-manager-host.ts")).factoryItemKeys(root),
  issueRunnableHere: (issue, root) => repoForIssue(issue, readRepoConfig().saved, root, inSshMode()) !== null,
  // Opens the pending card on the Factory board (goto-section, as Issues → Send to Factory does); never ships.
  reviewPendingMerge: async () => {
    const [review, anchor] = await Promise.all([import("./ship-review.ts"), import("../factory/anchor.ts")]);
    const pick = await review.loadPendingRun(createHostFs(), () => invokeHost("loop_worktree_list"));
    if (!pick) return null;
    shellBus.publish({ type: "goto-section", section: "conflicts", anchor: anchor.factoryAnchor(pick.itemKey) });
    return { runId: pick.runId, reviewed: true };
  },
};

const refuse = (summary: string, code: string): ScheduledOutcome => ({ ok: false, summary, code });
const PROJECT_CHANGED = "the project changed before this task ran";

/** Runs one registry task. Throws only for a bad registry entry; every other outcome is an answer. */
export async function runRegisteredTask(id: string, input: RegisteredRunInput): Promise<ScheduledOutcome> {
  const task = taskById(id);
  if (!task?.runner) return refuse(`Task "${id}" has no runner.`, "TASK_NOT_AVAILABLE");
  const { projectRoot, core } = input;
  // A scheduled run can outlive a project switch. The host answers for the open project, so each call below that depends
  // on it is made only while the project this run started in is still the open one; otherwise the run ends refused.
  // Only the comparison uses the normalised root: the scheduler and the store spell one root differently (trailing
  // slash, Windows separators). Paths sent to the host stay the raw projectRoot.
  const root = normaliseProjectRoot(projectRoot);
  const openRoot = (): string | null => {
    const open = (input.activeProject ?? (() => projectStore.getSnapshot().project?.root ?? null))();
    return open === null ? null : normaliseProjectRoot(open);
  };
  const stillOpen = (): boolean => openRoot() === root;
  const changed = (): ScheduledOutcome => refuse(PROJECT_CHANGED, "PROJECT_CHANGED");
  const fs = projectGuardedFs(input.fs ?? createHostFs(), root, openRoot);
  if (!stillOpen()) return changed();
  const workRoot = await invokeHost<string>("loop_work_root");
  // The host mints approvals only for a stage it resolves from system/loop.json, so use the project's real Regression loop.
  let approvalToken: string | null = null;
  if (task.runner.kind === "shell") {
    if (!stillOpen()) return changed();
    const loaded = await loadLoops(fs);
    const regression = loaded.kind === "ok" ? loaded.store.loops.find((l) => l.defaultKey === "regression") : null;
    if (!regression) return refuse("No Regression loop exists in this project. Open Loop → Regression once, then run again.", "NO_REGRESSION_LOOP");
    if (!stillOpen()) return changed();
    if (input.scheduled) {
      const status = await approvalStatus(regression.id);
      if (status.approved && status.token) approvalToken = status.token;
    } else {
      // Approve only the Regression stage's fault-verify commands, not every shell command in the loop.
      const stage = regression.config.stages.find((s) => s.kind === "regressionSweep");
      const approval = stage ? await approveStage(stage.id, regression.id) : null;
      if (approval) approvalToken = approval.token;
    }
    if (!approvalToken) return refuse("Regression needs its fault commands approved once in Loop.", "NEEDS_APPROVAL");
  }
  // Sources -> Issue files into the active saved repository; the core refuses a repository that is not on the board.
  const tracked = task.runner.kind === "core-route" && (task.runner.route === "issues-from-notes" || task.runner.route === "issues-generate");
  const tracker = tracked ? issuesFromNotesArgs(readRepoConfig(), task.runner.route === "issues-generate" ? { root: projectRoot, ssh: inSshMode() } : undefined) : null;
  if (tracked && !tracker) return refuse("Make a saved repository active in Settings → Repositories first.", "NO_REPOSITORY");
  // The status meeting runs with the attendee list the Duet → Agent meeting tab keeps for this project.
  const meeting = task.runner.kind === "core-route" && task.runner.route === "status-meeting" ? meetingArgs(readAgents(projectRoot)) : null;
  const isAgent = task.runner.kind === "agent";
  const focusOverride = isAgent && input.promptOverride && input.promptOverride.trim() !== (taskFocus(id) ?? "").trim() ? input.promptOverride : undefined;
  let agentArgs: Record<string, unknown> = {};
  if (isAgent) {
    // The server's model caps decide first: a paused chain stops the task, an engaged one picks the model. A failed
    // check runs on the default model, and the log says so.
    const decision = await decideRun(() => core.request<Resolve>(resolvePath("anthropic")));
    if (decision.proceed && decision.warning) input.log(decision.warning);
    if (!decision.proceed) { input.log(decision.notice); return refuse(decision.notice, "PAUSED_BY_LIMITS"); }
    const repo = repoRelativeTo(projectRoot, workRoot);
    agentArgs = {
      ...(focusOverride ? { focusText: focusOverride } : {}),
      ...(decision.model ? { model: decision.model } : {}),
      ...(repo !== null ? { repo } : {}),
    };
  }
  const needsProject = isAgent || tracker !== null || needsProjectRoot(task);
  if (!stillOpen()) return changed();
  const result = await runTask(id, {
    projectRoot,
    ...(needsProject ? { projectId: await registeredProjectId(core, projectRoot), args: tracker ?? meeting ?? agentArgs } : {}),
    core,
    // Refused, not sent, once another project is open: the task's own host calls name the project it started in.
    host: <T>(command: string, args?: Record<string, unknown>): Promise<T> =>
      stillOpen() ? invokeHost<T>(command, args) : Promise.reject(new Error(PROJECT_CHANGED)),
    fs,
    log: input.log,
    ...(input.signal ? { signal: input.signal } : {}),
    approvalToken: async () => approvalToken,
    // Both name the project the task started in: after a project switch the host refuses, so this task can never
    // revert the other project's uncommitted edits.
    changedPaths: () => changedPathsNow(projectRoot),
    revert: async (paths, created) => { await invokeHost("loop_revert_paths", { paths, created, ...changedPathArgs(null, projectRoot) }); },
    actions: taskActions,
  });
  input.log(result.output);
  // A failure after the switch is the switch's doing (the guarded calls refused), not a fault of the task.
  if (!result.ok && !stillOpen()) return changed();
  return {
    ok: result.ok,
    summary: result.summary,
    ...(result.code ? { code: result.code } : {}),
    ...(result.costUsd !== undefined ? { costUsd: result.costUsd } : {}),
  };
}
