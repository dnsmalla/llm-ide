// The Master Controller's real wiring: the shell's file API, project, core and host, and the run manager, behind the
// pure engine (run.ts, planner.ts, targets.ts) and the one-run holder (live.ts). This is the only controller file that
// imports the shell; it decides nothing itself, it only connects the pieces the engine is given.
import { isThemeId } from "@llmide/ui-kit";
import { isRecord } from "../../../kit/src/decode.ts";
import { hostErrorMessage } from "../../../kit/src/host-error.ts";
import { createHostFs, type FsApi } from "../../explorer/fs";
import { invokeHost, isHostAvailable } from "../../shell/host";
import { projectStore } from "../../shell/project-store";
import { core } from "../../shell/runtime";
import { setTheme } from "../../shell/theme.ts";
import { notifyUser } from "../../shell/notify/notify";
import { validateCron } from "../../autotasks/native/cron.ts";
import { chatRuntime } from "../../chat/surface";
import { cancelTurn, loadTierRouting, roleRoute, providerNeedsTools, PROVIDER_TOOLS_OFF_MESSAGE } from "../../chat/route";
import { claimSession } from "../../chat/surface-sessions";
import { buildCatalogItems } from "../../chat/slash/items";
import { assistantText, type AssistantMessage, type ChatState, type Message } from "../../chat/state";
import { projectIdFor } from "../../docgen/docs-api";
import { decodeMcpPlugins } from "../../library/extensions/legacy";
import { readRepoConfig } from "../../settings/repo-config";
import { TASKS } from "../../tasks/registry.generated.ts";
import { runRegisteredTask } from "../../tasks/run-registered.ts";
import { approvalStatus } from "#loop-core/approvals-host.ts";
import type { LoopDefinition } from "#loop-core/model.ts";
import { installRunManagerHost, startIssueRuns, startTextRun } from "#loop-core/run-manager-host.ts";
import {
  cancelRun,
  liveRuns,
  projectGuardedFs,
  startRun,
  subscribe,
  subscribeLoopRunEvents,
  takeRunNotice,
} from "#loop-core/run-manager.ts";
import { isFactoryLoop } from "#loop-core/factory.ts";
import { loadLoops } from "#loop-core/store.ts";
import { newRunId } from "#loop-core/worktree-run.ts";
import type { ApprovalFault, CheckWorld } from "./check.ts";
import { DATA_KEYS } from "./key-table.ts";
import { readRoutingTable } from "./keys-settings.ts";
import type { KeyEnv, KeyWorld } from "./data-keys.ts";
import { createLive, type ControllerLive, type LiveDeps } from "./live.ts";
import { listRecords, readRecord, writeRecord, type ControllerLimits, type ControllerRecord } from "./record.ts";
import { revertChanges, type RevertResult } from "./revert.ts";
import { planOnce, verifyOnce, type ReadList } from "./planner.ts";
import { runController, type ControllerDeps, type PlanReply } from "./run.ts";
import { createStartTarget, type AgentChat, type AgentChatView } from "./targets.ts";
import { createMergeApprovals, type MergeFacts } from "./merge-approval.ts";
import { createMergeHost } from "./merge-host.ts";
import { onControllerRunFinished, setControllerBusy } from "./signals.ts";

export { controllerBusy, noteControllerRunFinished } from "./signals.ts";

/** The keys the planner is shown with their current values. Nothing else is read for `current`. */
const READ_KEY_IDS: readonly string[] = ["routing.tiers", "ui.prefs", "desktop.prefs"];

const hostFs = createHostFs();
const activeProject = (): string | null => projectStore.getSnapshot().project?.root ?? null;

function fsFor(projectRoot: string): FsApi {
  return projectGuardedFs(hostFs, projectRoot, activeProject);
}

function keyEnvFor(projectRoot: string): KeyEnv {
  return {
    projectRoot,
    fs: fsFor(projectRoot),
    storage: localStorage,
    core,
    host: invokeHost,
    hostAvailable: isHostAvailable(),
  };
}

/** The loops of the project and the state of its file; a file that is missing or unreadable means there are none. */
async function loadOf(fs: FsApi): Promise<{ loops: readonly LoopDefinition[]; loopFile: KeyWorld["loopFile"] }> {
  const loaded = await loadLoops(fs);
  if (loaded.kind === "ok") return { loops: loaded.store.loops, loopFile: "ok" };
  return { loops: [], loopFile: loaded.kind === "missing" ? "missing" : "corrupt" };
}

async function loopsOf(fs: FsApi): Promise<readonly LoopDefinition[]> {
  return (await loadOf(fs)).loops;
}

/** Whether a valid host approval covers the loop's commands, and if not, why. Never opens a dialog. */
async function approvalOf(loopId: string): Promise<{ approved: boolean; reason: ApprovalFault | null }> {
  try {
    const status = await approvalStatus(loopId);
    if (status.approved) return { approved: true, reason: null };
    const expired = status.expiresAtMs !== null && status.expiresAtMs <= Date.now();
    return { approved: false, reason: expired ? "expired" : "never" };
  } catch (error: unknown) {
    console.warn("The Loop approval could not be read.", error);
    return { approved: false, reason: "error" };
  }
}

/** The project's Factory loop among `loops`, read only: loadOrCreateFactoryLoop would write the project's loop file. */
function factoryOf(loops: readonly LoopDefinition[]): LoopDefinition | null {
  return loops.find(isFactoryLoop) ?? null;
}

/** The stored routing, or null when it cannot be read: the routing check refuses then. A GET only. */
async function routingNow(env: KeyEnv): Promise<CheckWorld["routing"]> {
  try {
    return await readRoutingTable(env);
  } catch {
    return null;
  }
}

/** Settings → Repositories → Merge MR / PR (Controller only), per provider; off unless a person turned it on. */
function mergeAllowedNow(): { github: boolean; gitlab: boolean } {
  const ops = readRepoConfig().operations;
  return { github: ops.github.includes("mergePR"), gitlab: ops.gitlab.includes("mergePR") };
}

/** The world the checks use. Read-only: one load of the loop file, shared by every field that needs it. */
async function worldFor(fs: FsApi, env: KeyEnv): Promise<CheckWorld> {
  const { loops, loopFile } = await loadOf(fs);
  const factoryLoop = factoryOf(loops);
  const candidates = factoryLoop === null ? loops : [...loops, factoryLoop];
  const approvals = await Promise.all(candidates.map(async (loop) => [loop.id, await approvalOf(loop.id)] as const));
  return {
    loops,
    loopFile,
    factoryLoop,
    taskIds: new Set(TASKS.filter((task) => task.schedule.schedulable).map((task) => task.id)),
    validCron: validateCron,
    hostAvailable: isHostAvailable(),
    loopApproved: new Map(approvals.map(([id, a]) => [id, a.approved])),
    loopApprovalFault: new Map(approvals.flatMap(([id, a]) => (a.reason === null ? [] : [[id, a.reason] as const]))),
    routing: await routingNow(env),
    mergeAllowed: mergeAllowedNow(),
  };
}

async function currentValues(env: KeyEnv): Promise<Record<string, unknown>> {
  const current: Record<string, unknown> = {};
  for (const key of DATA_KEYS) {
    if (!READ_KEY_IDS.includes(key.id)) continue;
    try {
      current[key.id] = await key.read(env, key.example);
    } catch {
      // A key that cannot be read is left out: the planner then sees no current value for it.
    }
  }
  return current;
}

/** The user's enabled skills, read the way the Chat "/" menu reads them. A failed read is an unreadable list, never an error. */
async function skillList(): Promise<ReadList> {
  try {
    const skills = buildCatalogItems(await core.request<unknown>("/kb/agent/catalog")).skills;
    return { items: skills.map((s) => ({ name: s.label, description: s.detail })), readable: true };
  } catch {
    return { items: [], readable: false };
  }
}

/** The MCP servers the user has switched on and consented to. A failed read is an unreadable list, never an error. */
async function mcpList(): Promise<ReadList> {
  try {
    const rows = decodeMcpPlugins(await core.request<unknown>("/auth/me/mcp-plugins"));
    const items = rows.filter((r) => r.enabled && r.consented).map((r) => ({ name: r.name, description: `${r.transport} · ${r.runs}` }));
    return { items, readable: true };
  } catch {
    return { items: [], readable: false };
  }
}

function planFor(projectRoot: string): ControllerDeps["plan"] {
  return async (goal, world, problems, remainingUsd, signal, again): Promise<PlanReply> => {
    const current = await currentValues(keyEnvFor(projectRoot));
    // The planner runs in the work root; without one (the host call failed) it runs in the project root, as the scheduler does.
    const repoRoot = await invokeHost<string>("loop_work_root").catch(() => projectRoot);
    const [skills, mcp] = await Promise.all([skillList(), mcpList()]);
    return planOnce({ goal, world, keys: DATA_KEYS, current, problems, skills, mcp, again, repoRoot, remainingUsd, signal }, core);
  };
}

/** The last assistant message of a chat, or null when it has none. */
function lastAssistant(messages: readonly Message[]): AssistantMessage | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "assistant") return m;
  }
  return null;
}

/** A chat's state as the agent step reads it. */
function agentViewOf(state: ChatState): AgentChatView {
  const last = lastAssistant(state.messages);
  return {
    busy: state.phase === "streaming" || state.phase === "aborting",
    waiting: state.pendingApprovals.length > 0,
    error: state.error?.message ?? null,
    stoppedInChat: last?.status === "aborted",
    finished: last?.status === "done",
    reply: last ? assistantText(last) : "",
    costUsd: last?.costUsd ?? null,
  };
}

/** The desktop Chat runtime as an agent step uses it. The runtime is read per call, so nothing loads at boot. */
function agentChatFor(projectRoot: string): AgentChat {
  // The provider and model each step chat runs on: Settings → Tiers & Roles' Loop role, read when the chat is made
  // (ADR 0026), so a step can run on any provider; none set or usable keeps the default model.
  const routes = new Map<string, { provider: string; model: string }>();
  return {
    create: async (title) => {
      // The chat runtime sends a turn in the root it was last told; the Controller names its own before the first turn.
      if (projectStore.getSnapshot().project?.root !== projectRoot) throw new Error("The project changed; run the goal again.");
      const rt = chatRuntime("chat");
      rt.root.current = projectRoot;
      // Resolve the route before creating the chat: a catalog role with provider tools off must refuse the step, not
      // leave an empty step chat behind or degrade to a tool-less turn.
      const route = roleRoute(await loadTierRouting(rt.transport), "loop");
      if (route && providerNeedsTools(route.provider)) {
        const catalog = await rt.transport.json<{ settings?: { toolsEnabled?: boolean } }>("GET", "/kb/providers/catalog")
          .catch(() => null);
        if (catalog?.settings?.toolsEnabled !== true) throw new Error(PROVIDER_TOOLS_OFF_MESSAGE);
      }
      const session = await rt.store.createSession({ title, projectId: await projectIdFor(projectRoot), mode: "execute" });
      claimSession("chat", session.id);
      if (route) routes.set(session.id, route);
      return session.id;
    },
    send: (chatId, prompt, maxTurnUsd) => {
      // create() checked the project before its await; a turn must not run in another project's root.
      if (projectStore.getSnapshot().project?.root !== projectRoot) throw new Error("The project changed; run the goal again.");
      const rt = chatRuntime("chat");
      rt.root.current = projectRoot; // the chat runtime's root may have drifted since create
      rt.controller.send(chatId, prompt, { mode: "execute", permissionMode: "ask", maxTurnUsd, ...routes.get(chatId) });
    },
    view: (chatId) => agentViewOf(chatRuntime("chat").controller.getState(chatId)),
    subscribe: (listener) => chatRuntime("chat").controller.subscribe(listener),
    stop: (chatId) => {
      const rt = chatRuntime("chat");
      rt.controller.abort(chatId);
      // The same core call the Chat's own Stop makes: the core turn ends even when the chat no longer follows it.
      void cancelTurn(rt.transport, chatId).catch(() => undefined);
    },
    clearQueue: (chatId) => {
      const rt = chatRuntime("chat");
      const queue = rt.controller.getState(chatId).queue;
      for (let i = queue.length - 1; i >= 0; i--) rt.controller.dropQueued(chatId, i);
    },
  };
}

/** The one pending merge approval (the Controller runs one step at a time); the screen reads and answers it. */
const mergeApprovals = createMergeApprovals({
  setTimeout: (fn, ms) => window.setTimeout(fn, ms),
  clearTimeout: (id) => window.clearTimeout(id),
  // A desktop notification (Approvals category; the host skips it while the Task screen is in front). The store's key
  // is new per approval and valid for the host; the host builds every word from its fixed table.
  onAsk: (_facts, key) => { void notifyUser("approval_merge", { key }); },
});

/** The facts a running merge step is waiting for the person to approve, or null. */
export function controllerMergePending(): MergeFacts | null {
  return mergeApprovals.pending();
}

/** The person's answer on the Controller screen: Merge or Don't merge. Ignored when nothing is pending. */
export function answerControllerMerge(answer: "merge" | "decline"): void {
  mergeApprovals.answer(answer);
}

export function subscribeControllerMerge(listener: () => void): () => void {
  return mergeApprovals.subscribe(listener);
}

function startTargetFor(projectRoot: string, fs: FsApi): ControllerDeps["startTarget"] {
  const merge = createMergeHost({ fs, requestRaw: (path, init) => core.requestRaw(path, init) });
  return createStartTarget({
    projectRoot,
    agentChat: agentChatFor(projectRoot),
    loops: () => loopsOf(fs),
    factoryApproved: async () => {
      try {
        const factory = factoryOf(await loopsOf(fs));
        return factory === null ? false : (await approvalOf(factory.id)).approved;
      } catch {
        return false;
      }
    },
    liveRunIds: () => liveRuns().map((r) => r.runId),
    subscribeRuns: subscribe,
    takeRunNotice,
    startRun: (root, item) => startRun(root, item, "full"),
    cancelRun,
    subscribeLoopRunEvents,
    onRunFinished: onControllerRunFinished,
    startIssueRuns,
    startTextRun,
    runTask: (taskId, signal) => runRegisteredTask(taskId, {
      projectRoot,
      promptOverride: null,
      scheduled: true,
      core,
      fs,
      signal,
      log: () => undefined,
    }),
    mergeAllowed: mergeAllowedNow,
    isFactoryMr: merge.isFactoryMr,
    readMrFacts: merge.readMrFacts,
    mergeMr: merge.mergeMr,
    mergeApproval: mergeApprovals.approval,
    setTimeout: (fn, ms) => window.setTimeout(fn, ms),
    clearTimeout: (id) => window.clearTimeout(id),
  });
}

function depsFor(projectRoot: string, onChange: (record: ControllerRecord) => void): ControllerDeps {
  const keyEnv = keyEnvFor(projectRoot);
  const fs = fsFor(projectRoot);
  return {
    now: () => new Date(),
    keys: DATA_KEYS,
    keyEnv,
    world: () => worldFor(fs, keyEnv),
    plan: planFor(projectRoot),
    // The agent steps worked in the project root, so the check reads it; the core may allow only the work root.
    verify: (goal, summary, steps, remainingUsd, signal) => verifyOnce({ goal, summary, steps, repoRoot: projectRoot, remainingUsd, signal, fallbackRoot: () => invokeHost<string>("loop_work_root") }, core),
    startTarget: startTargetFor(projectRoot, fs),
    save: (record) => writeRecord(fs, record),
    onChange,
  };
}

/**
 * A theme the run set is applied to the open window when the run ends. The preference itself is already saved by the
 * desktop.prefs step; this only makes the open window show it now, through the store Settings uses.
 */
function applyRecordedTheme(record: ControllerRecord): void {
  let theme: unknown = undefined;
  for (const change of record.changes) {
    if (change.key === "desktop.prefs" && isRecord(change.after) && change.after.theme !== undefined) {
      theme = change.after.theme;
    }
  }
  applyTheme(theme);
}

/** Shows a theme in the open window; a value that is not a theme id is ignored. */
function applyTheme(theme: unknown): void {
  if (isThemeId(theme)) setTheme(theme);
}

function liveDeps(): LiveDeps {
  return {
    activeProject,
    newId: () => newRunId(new Date(), Math.random),
    now: () => new Date(),
    setTimeout: (fn, ms) => window.setTimeout(fn, ms),
    clearTimeout: (id) => window.clearTimeout(id),
    onBusy: setControllerBusy,
    // async: a throw while the deps are built becomes a rejection, which the holder already handles.
    run: async (input, onChange) => {
      const record = await runController(input, depsFor(input.projectRoot, onChange));
      applyRecordedTheme(record);
      return record;
    },
  };
}

const live = createLive(liveDeps());
let installed = false;
/** True while a revert call is going: a run must not start over the data that revert is putting back. */
let reverting = false;
const REVERT_GOING = "A revert is going. Wait until it ends.";
const ANOTHER_RUN_GOING = "Another run is going. Wait until it ends, or stop it first.";

/** Installs the run manager host and follows the open project. Idempotent: the Shell calls it once per session. */
export function installControllerHost(): void {
  if (installed) return;
  installRunManagerHost();
  let lastRoot = activeProject();
  projectStore.subscribe(() => {
    const root = activeProject();
    if (root === lastRoot) return;
    lastRoot = root;
    live.projectChanged();
  });
  // Set last: a call that threw above is retried by the next call.
  installed = true;
}

export function controllerLive(): ControllerLive {
  return live.get();
}

export function subscribeController(listener: () => void): () => void {
  return live.subscribe(listener);
}

export function startController(goal: string, limits: Partial<ControllerLimits>): { ok: true } | { ok: false; reason: string } {
  if (reverting) return refused(REVERT_GOING);
  // A controller step would queue behind a run the owner started, and that run's screen is view-only: refuse instead.
  if (liveRuns().length > 0) return refused(ANOTHER_RUN_GOING);
  installControllerHost();
  return live.start(goal, limits);
}

export function stopController(): void {
  live.stop();
}

export type RevertReply =
  | { ok: true; result: RevertResult; record: ControllerRecord }
  | { ok: false; reason: string };

function refused(reason: string): { ok: false; reason: string } {
  return { ok: false, reason };
}

/** Puts back the data a saved run changed, in the open project. Never throws: every failure is a reason to show.
 *
 * Preconditions: none; `id` is the run's id as the screen shows it.
 * Postconditions: on success the record on disk and the live holder carry the reverted marks, and a reverted theme is
 * shown in the open window. Work a run did on the code is not undone.
 */
export async function revertController(id: string): Promise<RevertReply> {
  // A second call while one is going is refused at once, so the flag is never cleared under a call still writing.
  if (reverting) return refused(REVERT_GOING);
  reverting = true;
  try {
    return await revertRun(id);
  } catch (error: unknown) {
    return refused(hostErrorMessage(error) || "The run could not be reverted.");
  } finally {
    reverting = false;
  }
}

async function revertRun(id: string): Promise<RevertReply> {
  if (live.get().busy) return refused("A controller run is going. Wait until it ends.");
  const root = activeProject();
  if (root === null) return refused("Open a project first.");
  const fs = fsFor(root);
  const env = keyEnvFor(root);
  const record = await readRecord(fs, id).catch(() => null);
  if (record === null) return refused("That run was not found in this project.");
  if (record.projectRoot !== root) return refused("Open that run's project first.");
  const world = await worldFor(fs, env);
  const { record: next, result } = await revertChanges(record, DATA_KEYS, env, world, () => new Date());
  try {
    await writeRecord(fs, next);
  } catch (error: unknown) {
    return refused(`The changes were put back, but the record could not be saved: ${hostErrorMessage(error)}`);
  }
  live.replaceRecord(next);
  applyRevertedTheme(record, next);
  return { ok: true, result, record: next };
}

/** The theme the revert put back: the oldest newly reverted desktop.prefs change's "before" theme, since the oldest
 * change is reverted last and its value is what stays stored. revertChanges keeps the order of the changes, so an
 * index names the same change in both records. */
function applyRevertedTheme(before: ControllerRecord, next: ControllerRecord): void {
  const undone = next.changes.filter((c, i) => c.revertedAt !== undefined && before.changes[i]?.revertedAt === undefined);
  const oldest = undone.find((c) => c.key === "desktop.prefs" && isRecord(c.before) && c.before.theme !== undefined);
  if (oldest !== undefined && isRecord(oldest.before)) applyTheme(oldest.before.theme);
}

/** The most recent saved runs of the open project, newest first. Empty when no project is open or the read fails. */
export async function pastControllerRuns(limit = 50): Promise<ControllerRecord[]> {
  const root = activeProject();
  if (root === null) return [];
  try {
    return await listRecords(fsFor(root), limit);
  } catch {
    return [];
  }
}
