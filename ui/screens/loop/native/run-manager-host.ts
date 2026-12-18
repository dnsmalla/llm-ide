// Wires the factory run manager to the real host, core, file API and project store. The Factory board calls
// installRunManagerHost() on mount; it is idempotent, so runs survive the board unmounting.
import { withShipLock } from "./ship-lock.ts";
import { createHostFs } from "../../explorer/fs";
import { sendToFactory, workItemFromIssue, workItemFromText } from "../../factory/intake.ts";
import { attachRun, readItems, type WorkItemRecord } from "../../factory/items.ts";
import { issueRowsFor, noteRunFinished, pollOnce } from "./bus-runner.ts";
import { startItemRuns } from "./start-item-runs.ts";
import { invokeHost } from "../../shell/host";
import { projectStore } from "../../shell/project-store";
import { core } from "../../shell/runtime";
import { readRepoConfig } from "../../settings/repo-config";
import { approvalStatus, approveLoop } from "./approvals-host.ts";
import { notifyTask } from "../../shell/notify/notify";
import { reportUiIncident } from "../../shell/self-heal";
import { reportFailedCheck } from "../../shell/self-heal-host";
import { factoryRole, repoForIssue } from "./factory.ts";
import { autoShipKind, decodeWorktreeDiff } from "./ship-model.ts";
import { setRunRecordAutoShip, setRunRecordShip } from "./history.ts";
import { issueTarget, issueTrail, runSummaryBody, type IssueTrail, type TrailDeps } from "./issue-trail.ts";
import { closeNoChangeIssue, postsRunSummary } from "./no-change.ts";
import { autoShipRun } from "../../factory/auto-ship.ts";
import { readConflictFixes, readReworkCounts, watchMrsOnce, writeConflictFixes, writeReworkCounts } from "../../factory/mr-watch.ts";
import { autoResumeOnce, readAutoResumed, writeAutoResumed } from "../../factory/auto-resume.ts";
import { NOTE } from "../../factory/columns.ts";
import { isFactoryLoop } from "./factory.ts";
import { isManualOnly, loadLoops } from "./store.ts";
import { coreStatusStore } from "../../shell/runtime";
import { inSshMode, isHostAvailable } from "../../shell/host";
import { chunkShipRequests, decodeWorktreeList } from "../../factory/board-model.ts";
import { decodeShipResults } from "./ship-model.ts";
import type { ShipStatus } from "../../factory/columns.ts";
import { cancelRun, configureRunManager, concurrency, heldRunIds, liveRuns, postRunNotice, projectGuardedFs, setRunNote, startRun } from "./run-manager.ts";
import { sweepLeftoverWorktrees } from "./worktree-sweep.ts";
import { controllerBusy, noteControllerRunFinished } from "../../shell/controller-busy.ts";
import { issuesFromNotesArgs } from "../../autotasks/native/model.ts";
import { runIssueGenerationForLoop, isIssueGenerationLoop, parseIssueTarget } from "./issue-generation-host.ts";
import { registeredProjectId } from "../../tasks/project.ts";

let installed = false;

/** Each live Factory run's issue trail (null when its item is not a hosted issue), so comments land in order. */
const trails = new Map<string, IssueTrail | null>();
// shortcut: kept in memory, so a restart between a posted comment and a failed close posts it once more; move it into the run record if that matters
const noChangeCommented = new Set<string>();

/** Comments and new issues go through the core; Settings → Repositories decides what is allowed. */
const trailDeps: TrailDeps = {
  request: (path, body) => core.requestRaw(path, { method: "POST", body, timeoutMs: 15_000 }),
  allowed: (provider, op) => readRepoConfig().operations[provider].includes(op),
};

function trailFor(runId: string, item: Parameters<typeof issueTarget>[0]): IssueTrail | null {
  if (!trails.has(runId)) {
    const target = issueTarget(item);
    trails.set(runId, target ? issueTrail(trailDeps, target) : null);
  }
  return trails.get(runId) ?? null;
}

/** The autoShip log line ("Draft MR: <url>" / "MR not opened: <why>") as the summary's MR fact. */
function shipLineToMr(line: string): { url: string } | { notOpened: string } | null {
  if (line.startsWith("Draft MR: ")) return { url: line.slice("Draft MR: ".length) };
  if (line.startsWith("MR not opened: ")) return { notOpened: line.slice("MR not opened: ".length) };
  return null;
}

let busRunnerInstalled = false;
let busDeps: Parameters<typeof pollOnce>[0] | null = null;
let polling = false;
const BUS_POLL_MS = 60_000;

/** The `autoShip` event of the run manager (also what a non-Factory loop's run end calls): the one shipper for every loop. */
export type FinishedRunShip = Parameters<NonNullable<Parameters<typeof configureRunManager>[0]["autoShip"]>>[0];

/**
 * Opens the draft MR of a finished run through `autoShipRun`, with every block it has (secret scan in the core, CI/hook
 * files, diff too large, missing GitHub/GitLab setup). Returns "Draft MR: <url>" or "MR not opened: <why>", "" when the
 * run is not one that ships. Used by the Factory and by every other loop; there is no second shipper.
 */
export function shipFinishedRun(e: FinishedRunShip): Promise<string> {
  return withShipLock(e.runId, () => "MR not opened: this run's branch is already being shipped.", () => shipFinishedRunOnce(e));
}

async function shipFinishedRunOnce(e: FinishedRunShip): Promise<string> {
  const hostFs = createHostFs();
  const activeProject = () => projectStore.getSnapshot().project?.root ?? null;
  const kind = e.kind ?? autoShipKind({ mode: e.mode, statusCode: e.statusCode, needsDecision: e.needsDecision, failedRole: e.failedStage ? factoryRole(e.failedStage) : null });
  if (!kind) return "";
  const fs = projectGuardedFs(hostFs, e.projectRoot, activeProject);
  // A non-Factory loop posts its own issue trail from its screen; only a Factory run's trail lives here.
  const trail = e.processName ? null : trailFor(e.runId, e.item);
  const out = await autoShipRun({
    repoConfig: () => readRepoConfig(),
    diff: (runId) => invokeHost<unknown>("loop_worktree_diff", { runId }).then(decodeWorktreeDiff),
    repoBranch: (runId) => invokeHost<string | null>("loop_repo_branch", { runId }),
    readText: (path) => fs.read(path, 200_000).then((r) => (r.status === "ok" ? r.text : null)),
    ship: async (body) => {
      const r = await core.requestRaw("/kb/loop/ship", { method: "POST", body, timeoutMs: 5 * 60_000 });
      const b = (r.body && typeof r.body === "object" ? r.body : {}) as Record<string, unknown>;
      if (r.status >= 200 && r.status < 300 && typeof b.url === "string" && typeof b.commit === "string") return { ok: true, url: b.url, commit: b.commit, reused: b.reused === true };
      const err = (b.error && typeof b.error === "object" ? b.error : {}) as Record<string, unknown>;
      return { ok: false, code: typeof err.code === "string" ? err.code : "error", ...(err.code === "lease_rejected" && typeof err.message === "string" ? { message: err.message } : {}), ...(typeof err.rule === "string" ? { rule: err.rule } : {}) };
    },
    saveShip: (entry, ship) => setRunRecordShip(fs, entry, ship),
    saveBlocked: (entry, reason) => setRunRecordAutoShip(fs, entry, reason, new Date()),
    // A run shipped as it finishes has its MR in the run summary, its one comment; only an approved held run, whose
    // summary was posted earlier, gets a Ship comment of its own.
    comment: async (text) => { if (!e.kind) return; trail?.post(text); await trail?.idle(); },
    now: () => new Date(),
  }, { info: e.info, item: e.item, entry: e.entry, kind, failedStage: e.failedStage?.name ?? null, runPrefix: e.runPrefix, ...(e.stepReviewNote ? { stepReviewNote: e.stepReviewNote } : {}), ...(e.processName ? { processName: e.processName } : {}), ...(e.mergedMr ? { mergedMr: e.mergedMr } : {}) });
  return "shipped" in out ? `Draft MR: ${out.shipped}` : `MR not opened: ${out.blocked}`;
}

export function installRunManagerHost(): void {
  if (installed) return;
  installed = true;
  const hostFs = createHostFs();
  const activeProject = () => projectStore.getSnapshot().project?.root ?? null;
  configureRunManager({
    host: invokeHost,
    core,
    fsFor: (root) => projectGuardedFs(hostFs, root, activeProject),
    approve: async (loopId) => (await approveLoop(loopId))?.token ?? null,
    loopRun: {
      approvalStatus,
      // The Loop page's approval chip is its own state; a background run has nothing to refresh.
      refreshApproval: async () => undefined,
      post: (path, body, timeoutMs) => core.requestRaw(path, { method: "POST", body, timeoutMs }),
      readRepoConfig,
      notify: (passed) => { void notifyTask("loop", passed); },
      reportIncident: (message) => reportUiIncident("loop", message),
      reportFailedCheck,
      // Issue Generation is a run-end gate, not a fire-and-forget side effect: failure must make the record fail.
      afterRun: async ({ projectRoot, loop, outcome }) => {
        if (!isIssueGenerationLoop(loop)) return outcome;
        try {
          const result = await runIssueGenerationForLoop({ projectRoot, loop }, {
            target: () => loop.config.issueTarget ? parseIssueTarget(loop.config.issueTarget) : issuesFromNotesArgs(readRepoConfig(), { root: projectRoot, ssh: inSshMode() }),
            projectId: (root) => registeredProjectId(core, root),
            request: (path, opts) => core.request(path, opts),
          });
          if (!result) return outcome;
          if (result.ok === false) {
            const line = result.summary ?? result.code ?? "the native issue task refused the run.";
            postRunNotice(`Issue Generation failed: ${line}`);
            return { ...outcome, passed: false, errored: true, statusSummary: `Issue Generation failed: ${line}` };
          }
          if (result.result?.preview || result.result?.created || result.result?.updated || result.result?.linked || result.result?.fallback) {
            postRunNotice(`Issue Generation: ${result.summary ?? "filed the accepted plan groups."}`);
          }
          return outcome;
        } catch (err) {
          const line = err instanceof Error ? err.message : "unknown error";
          postRunNotice(`Issue Generation could not run: ${line}`);
          return { ...outcome, passed: false, errored: true, statusSummary: `Issue Generation could not run: ${line}` };
        }
      },
    },
    // An issue runs in the clone Settings → Repositories maps its owner/name slug to (null = not mapped).
    repoForSlug: (provider, slug, projectRoot) => repoForIssue({ provider, repo: slug }, readRepoConfig().saved, projectRoot, inSshMode()),
    activeProject,
    // A stage boundary renews the phone command's lease instead of waiting for the 60 s tick.
    onStage: () => { if (busDeps) kickPoll(busDeps); },
    subscribeProject: (listener) => projectStore.subscribe(listener),
    // Plan found nothing to do: comment its finding on the issue and close it (Settings decides whether closing is allowed).
    // done: the comment landed and, when closing is allowed, the close did too (a non-issue item has nothing to do).
    closeNoChange: async ({ runId, item, finding }) => {
      const target = issueTarget(item);
      if (!target) return { line: "", done: true };
      const r = await closeNoChangeIssue(trailDeps, target, finding, { commented: noChangeCommented.has(runId) });
      if (r.commented) noChangeCommented.add(runId);
      return { line: r.line, done: r.commented && (r.closed || !trailDeps.allowed(target.provider, "closeIssue")) };
    },
    autoShip: shipFinishedRun,
    // The bus runner reports a finished Factory run to the phone's claimed command (B5).
    onRunFinished: (info) => {
      // First, so a controller step that started a loop run hears its end too (the loop return below would skip it).
      noteControllerRunFinished(info.runId, { statusCode: info.statusCode, statusSummary: info.statusSummary, costUsd: info.costUsd });
      // A loop run is no phone claim and has no Factory issue trail; keeping it out of the bus runner's map stops it
      // growing per run. The Issue Generation starter still runs its native issue task once the plan passes.
      if (info.itemKey.startsWith("loop:")) return;
      noteRunFinished(info.runId, info.statusCode, info.statusSummary, info.noChange === true);
      // The run summary is the trail's last comment; the trail is then dropped.
      const trail = trailFor(info.runId, info.item);
      // A nothing-to-do run's one comment is Plan's finding (closeNoChange posts it); a summary on top would say it twice.
      if (postsRunSummary(info)) trail?.post(async () => runSummaryBody({
        process: "Factory", runId: info.runId, statusCode: info.statusCode, statusSummary: info.statusSummary, steps: info.steps,
        changedFiles: await invokeHost<unknown>("loop_worktree_diff", { runId: info.runId }).then((raw) => decodeWorktreeDiff(raw).files, () => null),
        durationSeconds: info.durationSeconds, costUsd: info.costUsd,
        mergeRequest: shipLineToMr(info.shipLine), stepReviews: info.stepReviews, noChange: info.noChange === true,
      }));
      void (trail?.idle() ?? Promise.resolve()).then(() => trails.delete(info.runId));
    },
  });
  installBusRunner();
  installMrWatch(hostFs, activeProject);
  installAutoResume(hostFs, activeProject);
  installWorktreeSweep(activeProject);
}

let autoResumeInstalled = false;

/**
 * Resumes a run the app's quit interrupted (factory/auto-resume.ts): once shortly after launch and on each project
 * change. The delay lets the run manager flush held records first, so a finished run is not taken for an interrupted one.
 */
function installAutoResume(hostFs: ReturnType<typeof createHostFs>, activeProject: () => string | null): void {
  if (autoResumeInstalled) return;
  autoResumeInstalled = true;
  let busy = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const tick = () => {
    if (busy) return;
    busy = true;
    const root = activeProject();
    void autoResumeOnce({
      projectRoot: activeProject,
      fs: (r) => projectGuardedFs(hostFs, r, activeProject),
      worktrees: () => invokeHost<unknown>("loop_worktree_list").then(decodeWorktreeList, () => new Map()),
      live: () => liveRuns(),
      localSpawnedCore: () => isHostAvailable() && coreStatusStore.getSnapshot().status?.trust === "spawned",
      loopIsManualOnly: async () => {
        if (!root) return true;
        const loaded = await loadLoops(projectGuardedFs(hostFs, root, activeProject)).catch(() => null);
        const loop = loaded?.kind === "ok" ? loaded.store.loops.find(isFactoryLoop) : undefined;
        // No readable Factory loop: nothing is known about it, so nothing is resumed.
        return !loop || isManualOnly(loop);
      },
      changedFiles: (runId) => invokeHost<unknown>("loop_worktree_diff", { runId }).then((raw) => decodeWorktreeDiff(raw).files.length),
      start: startRun,
      readResumed: readAutoResumed,
      writeResumed: writeAutoResumed,
      notice: postRunNotice,
      markResuming: (runId) => setRunNote(runId, NOTE.continuingAutomatically),
    }).finally(() => { busy = false; });
  };
  const schedule = (ms: number) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(tick, ms);
    (timer as unknown as { unref?: () => void }).unref?.();
  };
  schedule(5_000);
  projectStore.subscribe(() => schedule(2_000));
}

let sweepInstalled = false;
const SWEEP_FIRST_MS = 10 * 60 * 1000;
const SWEEP_EVERY_MS = 6 * 60 * 60 * 1000;

/** Removes empty leftover worktrees of the open project (worktree-sweep.ts): 10 minutes after launch, then every 6 hours. */
function installWorktreeSweep(activeProject: () => string | null): void {
  if (sweepInstalled) return;
  sweepInstalled = true;
  let busy = false;
  const tick = () => {
    const root = activeProject();
    if (busy || !root) return;
    busy = true;
    void sweepLeftoverWorktrees({
      worktreeRunIds: () => invokeHost<unknown>("loop_worktree_list").then((raw) => decodeWorktreeList(raw).keys()),
      liveRunIds: () => new Set(liveRuns().map((r) => r.runId)),
      heldRunIds: () => heldRunIds(root),
      removeIfEmpty: (runId) => invokeHost<unknown>("loop_worktree_remove_if_empty", { runId }).then((r) => r === true),
      now: () => Date.now(),
    }).catch(() => [] as string[]).finally(() => { busy = false; });
  };
  const first = setTimeout(tick, SWEEP_FIRST_MS);
  const timer = setInterval(tick, SWEEP_EVERY_MS);
  (first as unknown as { unref?: () => void }).unref?.();
  (timer as unknown as { unref?: () => void }).unref?.();
}

let mrWatchInstalled = false;
const MR_WATCH_MS = 5 * 60 * 1000;

/** The background MR watch (factory/mr-watch.ts): every 5 minutes, and once shortly after the app starts. */
function installMrWatch(hostFs: ReturnType<typeof createHostFs>, activeProject: () => string | null): void {
  if (mrWatchInstalled) return;
  mrWatchInstalled = true;
  let busy = false;
  const tick = () => {
    if (busy) return;
    busy = true;
    void watchMrsOnce({
      projectRoot: activeProject,
      fs: (root) => projectGuardedFs(hostFs, root, activeProject),
      worktrees: () => invokeHost<unknown>("loop_worktree_list").then(decodeWorktreeList, () => new Map()),
      live: () => liveRuns(),
      shipStatus: async (requests) => {
        const out = new Map<string, ShipStatus | "error">();
        for (const chunk of chunkShipRequests(requests)) {
          const r = await core.requestRaw("/kb/loop/ship-status", { method: "POST", body: { requests: chunk }, timeoutMs: 30_000 });
          // Rate limited or failed: nothing is decided from a status that was not read.
          if (r.status !== 200) return new Map();
          for (const [url, st] of decodeShipResults(r.body)) out.set(url, st);
        }
        return out;
      },
      readCounts: readReworkCounts,
      writeCounts: writeReworkCounts,
      readFixes: readConflictFixes,
      writeFixes: writeConflictFixes,
      closeSuperseded: async (url, supersededBy) => {
        const r = await core.requestRaw("/kb/loop/close-superseded", { method: "POST", body: { url, supersededBy }, timeoutMs: 30_000 });
        // A 200 or a refused request is final; a missing token, the push switch or a provider failure is retried.
        const body = r.body as { closed?: unknown; error?: { code?: unknown } } | null;
        if (r.status === 200) return body?.closed === true ? "closed" : "kept";
        return r.status === 400 && body?.error?.code === "VALIDATION_FAILED" ? "kept" : "retry";
      },
      cancel: cancelRun,
      start: startRun,
      notice: postRunNotice,
    }).finally(() => { busy = false; });
  };
  const first = setTimeout(tick, 30_000);
  const timer = setInterval(tick, MR_WATCH_MS);
  (first as unknown as { unref?: () => void }).unref?.();
  (timer as unknown as { unref?: () => void }).unref?.();
}

/** The Factory's own path for issues: store each as a card and start one `full` run per issue (bus and Auto Task). */
export async function startIssueRuns(projectRoot: string, issueIds: readonly string[]): Promise<{ runIds: string[]; missing: string[] }> {
  installRunManagerHost();
  const fs = projectGuardedFs(createHostFs(), projectRoot, () => projectStore.getSnapshot().project?.root ?? null);
  // The phone names cached issues by the core's id; only the Factory's own cards become runs.
  // Both providers the Issues screen imports; the phone's picker lists the same two.
  const pages = await Promise.all(["github", "gitlab"].map((p) => core.requestRaw(`/kb/issues?state=open&provider=${p}&limit=100`, { method: "GET" }).catch(() => null)));
  const merged = { issues: pages.flatMap((r) => (r?.status === 200 && r.body && typeof r.body === "object" && Array.isArray((r.body as { issues?: unknown }).issues) ? (r.body as { issues: unknown[] }).issues : [])) };
  const { rows, missing } = issueRowsFor(merged, issueIds);
  const items: WorkItemRecord[] = rows.map((row) => workItemFromIssue({
    id: String(row.id), provider: String(row.provider ?? ""), repo: String(row.repo ?? ""),
    number: typeof row.number === "number" ? row.number : null, title: String(row.title),
    body: typeof row.body === "string" ? row.body : "", url: typeof row.url === "string" ? row.url : "",
  }));
  await sendToFactory(fs, items, { runIntake: false, projectRoot, start: startRun });
  // The attach only links the board card to the run (best-effort); the caller needs the id to wait for and cancel it.
  const started = await startItemRuns(items, (item) => startRun(projectRoot, item, "full"), (item, runId) => attachRun(fs, item.key, runId));
  // A partial start reports the items that did not start as missing; the claim still tracks the runs that did.
  return { runIds: started.runIds, missing: [...missing, ...started.notStarted] };
}

/** The Factory's own path for typed work: stores it as a card and starts one `full` run, as startIssueRuns does for an issue. */
export async function startTextRun(projectRoot: string, title: string, body: string): Promise<{ runId: string | null; reason?: string }> {
  installRunManagerHost();
  const fs = projectGuardedFs(createHostFs(), projectRoot, () => projectStore.getSnapshot().project?.root ?? null);
  try {
    const item = workItemFromText(title, body);
    // runIntake false: nothing starts here, and a text card has a fresh key, so `existing` cannot name a live card.
    await sendToFactory(fs, [item], { runIntake: false, projectRoot, start: startRun });
    const runId = startRun(projectRoot, item, "full");
    // Best-effort: the attach only links the board card to the run; the caller needs the id to wait for and cancel it.
    await attachRun(fs, item.key, runId).catch(() => undefined);
    return { runId };
  } catch (error) {
    return { runId: null, reason: error instanceof Error ? error.message : String(error) };
  }
}

/** The keys of every card on the Factory board for a project (any column), so a task never starts an issue twice. */
export async function factoryItemKeys(projectRoot: string): Promise<Set<string>> {
  const fs = projectGuardedFs(createHostFs(), projectRoot, () => projectStore.getSnapshot().project?.root ?? null);
  return new Set((await readItems(fs)).map((r) => r.key));
}

/**
 * Starts the 60 s poll for desktop-claimed bus commands (`issues.implement`). The desktop's Factory runs the
 * work; the core created the job on the phone's T2 approval and never runs it. Idempotent: one timer per app.
 */
function kickPoll(deps: Parameters<typeof pollOnce>[0]): void {
  // A controller run holds the bus: a phone-queued command stays queued on the core and is claimed after the run.
  if (controllerBusy()) return;
  if (polling) return; // one poll at a time: a stage boundary and the timer must not race a claim
  polling = true;
  void pollOnce(deps).catch(() => undefined).finally(() => { polling = false; });
}

function installBusRunner(): void {
  if (busRunnerInstalled) return;
  busRunnerInstalled = true;
  const deps: Parameters<typeof pollOnce>[0] = {
      requestRaw: (path, opts) => core.requestRaw(path, opts as Parameters<typeof core.requestRaw>[1]),
      activeProject: () => projectStore.getSnapshot().project?.root ?? null,
      live: () => liveRuns(),
      concurrency: () => concurrency(),
      now: () => Date.now(),
      sendItems: startIssueRuns,
      cancelRun,
  };
  busDeps = deps;
  const timer = setInterval(() => kickPoll(deps), BUS_POLL_MS);
  (timer as unknown as { unref?: () => void }).unref?.();
}
