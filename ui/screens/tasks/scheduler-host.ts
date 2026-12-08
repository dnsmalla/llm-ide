// Starts the one desktop scheduler for the open project (mounted by the shell, so a schedule fires while any section is
// open). Wires the scheduler core to the registry runner, the custom-task runner, the shared Auto Task lock, the Loop's
// write-run check and the two run histories.
import { core } from "../shell/runtime";
import { invokeHost } from "../shell/host";
import { changedPathArgs } from "../loop/native/worktree-run.ts";
import { createHostFs } from "../explorer/fs";
import { notifyTask } from "../shell/notify/notify";
import { tryAcquireAutoTask, releaseAutoTask } from "../autotasks/native/lock.ts";
import { runCustomTask } from "../autotasks/native/run-custom.ts";
import { beginScheduledPass, beginScheduledRun, endScheduledRun, scheduledPassStopped } from "../autotasks/native/scheduled-run.ts";
import { appendCustomRun } from "../autotasks/native/custom-schedule.ts";
import { normaliseProjectRoot, type CustomAutoTask } from "../autotasks/native/custom.ts";
import { liveRuns } from "../loop/native/run-manager.ts";
import { controllerBusy } from "../controller/engine/signals.ts";
import { taskById } from "./model.ts";
import { loadTaskState } from "./store.ts";
import { hasLinkedRepo, runRegisteredTask } from "./run-registered.ts";
import { appendTaskRun } from "./run-history.ts";
import { startTaskScheduler, type ScheduledItem, type ScheduledOutcome, type ScheduledRecord } from "./schedule.ts";

async function runCustom(task: CustomAutoTask, root: string, signal: AbortSignal): Promise<ScheduledOutcome> {
  const result = await runCustomTask(task, {
    signal,
    request: (path, init) => core.request(path, init as never),
    workRoot: () => invokeHost<string>("loop_work_root"),
    // A scheduled task can outlive a project switch: both calls name the project it started in, and the host refuses
    // once another project is active (it would otherwise revert that project's uncommitted edits).
    changedPaths: async () => { try { return await invokeHost<string[]>("loop_changed_paths", changedPathArgs(null, root)); } catch { return null; } },
    revert: async (paths, created) => { await invokeHost("loop_revert_paths", { paths, created, ...changedPathArgs(null, root) }); },
  });
  const firstLine = result.reply.trim().split("\n")[0]?.slice(0, 260) ?? "";
  const summary = `${firstLine || result.error || (result.ok ? "completed" : "failed")}${result.writes.length ? ` (left: ${result.writes.join(", ")})` : ""}`.slice(0, 300);
  return { ok: result.ok, summary, ...(result.paused ? { code: "PAUSED_BY_LIMITS" } : {}) };
}

function record(rec: ScheduledRecord): void {
  const ok = rec.status === "ok";
  const durationSeconds = Math.max(0, Math.round((Date.now() - Date.parse(rec.at)) / 1000));
  if (rec.item.kind === "custom") {
    const task = rec.item.task;
    appendCustomRun({ id: crypto.randomUUID(), taskId: task.id, task: task.name, projectRoot: rec.projectRoot, at: rec.at, ok, summary: rec.summary, trigger: "cron" });
  } else {
    const label = taskById(rec.item.id)?.label ?? rec.item.id;
    appendTaskRun({ id: crypto.randomUUID(), taskId: rec.item.id, task: label, at: rec.at, ok, ...(rec.status === "skipped" ? { skipped: true } : {}), summary: rec.summary, durationSeconds });
  }
  if (rec.status !== "skipped") void notifyTask("autotask", ok);
}

async function runItem(item: ScheduledItem, root: string, signal: AbortSignal): Promise<ScheduledOutcome> {
  if (item.kind === "custom") return runCustom(item.task, root, signal);
  const config = loadTaskState(root).configs[item.id];
  return runRegisteredTask(item.id, {
    projectRoot: root,
    promptOverride: config?.promptOverride ?? null,
    scheduled: true,
    core,
    fs: createHostFs(),
    signal,
    log: () => undefined,
  });
}

/** Publishes the run to the Auto Tasks page (what is running, and Stop) for as long as it holds the shared lock. */
async function run(item: ScheduledItem, root: string): Promise<ScheduledOutcome> {
  const label = item.kind === "custom" ? item.task.name : taskById(item.id)?.label ?? item.id;
  const abort = beginScheduledRun(label);
  try {
    const outcome = await runItem(item, root, abort.signal);
    // A run the user stopped is not a failure: no failed-task notification, and the history says what happened.
    return abort.signal.aborted ? { ok: false, code: "STOPPED", summary: "Stopped by the user." } : outcome;
  } finally { endScheduledRun(abort); }
}

/**
 * Starts the scheduler for `projectRoot`; the returned function stops it. `sshMode` says the project is a folder on an
 * ssh server, so the task env refuses what has no server path. Hub mode keeps the local env it always had.
 */
export function startDesktopScheduler(projectRoot: string, sshMode = false): () => void {
  const normalised = normaliseProjectRoot(projectRoot);
  return startTaskScheduler(projectRoot, {
    now: () => new Date(),
    mode: sshMode ? "ssh" : "local",
    hasRepo: () => hasLinkedRepo(projectRoot, sshMode),
    // A Loop-page run is external to the manager but still writes this project; it counts too.
    // NOTE: liveRuns() sees only runs this app started or tracks. In ssh mode a run another computer started in the same
    // server folder, or work left there after a reconnect, is invisible here, so a scheduled read-only task
    // (revertWrites) can revert it. A known limit, documented in docs/how-to/connect-over-ssh.md ("Auto Tasks on the
    // server"); a cross-client lock is not built.
    writeRunLive: () => controllerBusy() || liveRuns().some((r) => normaliseProjectRoot(r.projectRoot) === normalised),
    acquire: () => { const ok = tryAcquireAutoTask(); if (ok) beginScheduledPass(); return ok; },
    release: releaseAutoTask,
    run,
    record,
    shouldStop: scheduledPassStopped,
  });
}
