// Native Loop screen, first port slice: the Mac three-pane structure over the committed system/loop.json.
// Editing/runner arrive next; every field shown here comes from the file, never from the bridge.
import { isCheckOnlyLoop, opensMergeRequest, CHECK_ONLY_REASON } from "./check-only.ts";
import { notifyTask } from "../../shell/notify/notify";
import { reportUiIncident } from "../../shell/self-heal";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type SetStateAction } from "react";
import { listen } from "@tauri-apps/api/event";
import type { SectionProps } from "@llmide/screens/shell";
import { COPY_SERVER_PATH_LABEL, fileManagerActionFor } from "../../shell/server-path.ts";
import { createHostFs } from "../../explorer/fs";
import { isImeKey, StatusBanner } from "@llmide/ui-kit";
import { invokeHost } from "../../shell/host";
import { core } from "../../shell/runtime";
import { decodeSkillChoices, type SkillChoice } from "./SkillIdField";
import { StepEditor } from "./StepEditor.tsx";
import { stageCheck, stageKindLabel } from "./stage-labels.ts";
import { isBatchSkill, loadLoops, batchRollbackReason, primaryLoop, saveLoops, type LoopLoad } from "./store.ts";
import { persistEnsuredDefaults } from "./defaults-save.ts";
import { MAX_ITERATIONS, MIN_ITERATIONS, clampIterations, isNativeRunnable, maxPassesOf, reviewEveryRunsOf, stepLimitOf, type LoopDefinition, type LoopProjectStore } from "./model.ts";
import { setLearnedWriteHook } from "./lessons.ts";
import { REVIEW_MODE_OPTIONS, finalReviewUnavailableReason, setReviewMode } from "./review-ui.ts";
import { RUN_COMMAND_MAX } from "./run-command.ts";
import { loopbackLogLine } from "./loopback.ts";
import { loopUsesInputPath, normalizeInputPath } from "./input-path.ts";
import { pickInputPath } from "./pick-input-path-host.ts";
import { BUILT_IN_TEMPLATES, applyTemplate, deleteCustomTemplate, factoryLoop, initialProjectStore, loadCustomTemplatesState, resetCustomTemplates, saveCustomTemplate, type LoopTemplate } from "./templates.ts";
import { checkLoopStructure, type Issue } from "./structure.ts";
import { insertProcess, moveStage, removeStage, runStageRefusal, selectionAfterRemove } from "./compose.ts";
import type { ProcessId } from "./processes.ts";
import { StructurePanel } from "./StructurePanel";
import { ProcessPicker } from "./ProcessPicker";
import { SaveTemplatePanel } from "./SaveTemplatePanel";
import { GenerateLoopPanel } from "./GenerateLoopPanel";
import type { LoopSpec } from "../../../../loop-kit/packages/generator/src/index.ts";
import { loopFromGeneratedSpec } from "./generated-loop.ts";
import { detectProjectTestCommand, detectTestCommand } from "./environment.ts";
import { runStatusCode, type RunnerDeps } from "./runner.ts";
import { runLoopWithDriver, stepDriverOf, withBaselineFor } from "./loop-drivers.ts";
import { shellBus } from "../../shell/bus";
import { loopIdFromAnchor } from "./loop-anchor.ts";
import { approvalStatus, approveLoop, approveStage, type LoopApprovalStatus } from "./approvals-host.ts";
import { archiveRoot, writeRunArchive } from "./summary.ts";
import { takeLegacyQueue } from "./queue.ts";
import { decodePrefsView, type LoopDefaults } from "../../shell/host-prefs.ts";
import { loopEditSignals, postSignal, runSignalPayload } from "./improve/signals.ts";
import { ImprovementsPanel } from "./improve/ImprovementsPanel.tsx";
import { runningLoopIdsOf } from "./improve/panel-model.ts";
import { cancelRun, isLoopRun, liveRuns, loopIdOfRun, loopRunItem, setRunPaused, startRun, subscribe as subscribeRuns, subscribeLoopRunEvents, trackExternalRun } from "./run-manager.ts";

import { appendRunRecord, decodeFactoryFields, loadRunRecord, readRecentRuns, runRecordPath, runTrigger, setRunRecordShip, type FactoryRunFields, type LoopRunIndexEntry } from "./history.ts";
import { finishLoopRun } from "./run-finish.ts";
import { prepareLoopRun } from "./run-start.ts";
import { missingSkillsRefusal } from "./required-skills.ts";
import { branchDiscardRefusal, lastShipUrl } from "./loop-branch.ts";
import { loadRunTombstones, tombstonesOfLoop, withTombstones } from "./run-tombstones.ts";
import { setupNeeded } from "./loop-setup.ts";
import { changedPathArgs, loopBranchSlug, newRunId, repoPrefixFor, runRoot, loopRunsInWorktree, stageHostArgs, type RunInfo } from "./worktree-run.ts";
import { FACTORY_INTAKE_SKILL, FACTORY_TEMPLATE, configFor, factoryStartRefusal, factoryVerifyProblem, isFactoryLoop, needsDecisionSummary, taskMarkdown, withDetectedVerify, type WorkItem } from "./factory.ts";
import { createStageDeps, runOneStage, type StageExecContext } from "./stage-exec.ts";
import { FactoryPicker } from "./FactoryPicker.tsx";
import { ShipPanel } from "./ShipPanel.tsx";
import { copyReadiness, readinessCopyPath } from "./readiness-copy.ts";
import { shipTarget, type WorktreeDiff } from "./ship-model.ts";
import { stageIdForLogLine } from "./stage-follow.ts";
import { runSummaryBody, stepCommentBody, summarizeSteps, trailForRun, type TrailDeps } from "./issue-trail.ts";
import { readRepoConfig } from "../../settings/repo-config";
import { repoSlug } from "../../issues/issues-model";
import { appendRunLog, capRunLog } from "./run-log.ts";
import { createStartGate } from "./start-gate.ts";
import { unsavedWork } from "../../shell/unsaved-work.ts";
import "./native-loop.css";
import { isRecord } from "../../../kit/src/decode.ts";
import { REGRESSIONS_DIR, faultsRootsFor, listRegressionChecks, regressionInputs, type RegressionCheck } from "./regression.ts";
import { browserStorage } from "../../../kit/src/storage.ts";
import { SCHEDULE_REMOVED_TEXT, dismissScheduleRemovedNotice, scheduleRemovedNotice } from "./schedule-removed.ts";
import { displayText, plural } from "../../../kit/src/format.ts";
import { REGRESSION_OUTPUT, syncRegressionIndex } from "../../settings/self-improvement-model.ts";

/** Per-viewer memory of deleted runs; a blocked storage just means none are remembered. */
const deletedRunsStorage = (): Storage | null => { try { return window.localStorage; } catch { return null; } };

/** The run's budgets as the run used them (the record's config snapshot), in the Mac inspector's wording. */
function budgetsLine(config: unknown): string {
  const c = (config ?? {}) as Partial<Record<string, unknown>>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const wall = num(c.wallClockBudgetSeconds);
  const pause = num(c.pauseTimeoutSeconds);
  return `Budgets: ${num(c.maxIterations) ?? "?"} iter · stop after ${num(c.consecutiveFailureStop) ?? "?"} non-improving · ${wall === null ? "no limit" : `${Math.round(wall / 60)} min`} · ${num(c.maxRepairsPerStage) ?? "?"} repairs/stage · pause timeout: ${pause === null ? "unknown" : pause === 0 ? "none" : `${Math.round(pause / 60)} min`} · protected: ${typeof c.protectedPathPolicy === "string" ? c.protectedPathPolicy : "unknown"}`;
}

/** What each protected-path policy does when an agent edit hits a protected or out-of-scope path (the Mac's copy). */
function protectedPolicyCopy(policy: string): string {
  switch (policy) {
    case "revert": return "The edit is undone and the run stops as blocked. A stage that only passed because of such an edit is never reported as fixed.";
    case "stop": return "The edit is left in place for you to inspect and the run stops as blocked.";
    case "warn": return "The edit is logged and the run keeps going, so the stage may then pass because of it.";
    case "off": return "No check at all. A repair can delete the failing test and the run will report success.";
    default: return "";
  }
}

/** The selected loop's sections: the same tabs, in the same order, for every loop. */
type LoopTab = "overview" | "input" | "steps" | "settings" | "output" | "improvements";
const LOOP_TABS: readonly { id: LoopTab; label: string }[] = [
  { id: "overview", label: "Overview" }, { id: "input", label: "Input" }, { id: "steps", label: "Steps" },
  { id: "settings", label: "Settings" }, { id: "output", label: "Output" },
  { id: "improvements", label: "Improvements" },
];

/** Padlock glyph for built-in loops (inline SVG, no emoji). */
const LOCK_ICON = <svg width="9" height="9" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path fill="currentColor" d="M4 7V5a4 4 0 1 1 8 0v2h1v8H3V7h1zm2 0h4V5a2 2 0 1 0-4 0v2z" /></svg>;

function cloneStore(store: LoopProjectStore): LoopProjectStore {
  return structuredClone(store);
}

/** A pending confirmation, shown as an in-app bar where it was asked: the desktop webview shows no window.confirm. */
interface Ask { /** What is asked; the bar shows only while this still names the selection. */ key: string; label: string; text: string }

// Cancel takes the focus, so a stray Enter does not delete.
function ConfirmBar({ ask, run, onDone }: { ask: Ask; /** The action as it is NOW, not as it was when asked. */ run: () => void; onDone: () => void }): ReactNode {
  return (
    <div className="loop-confirm" role="alertdialog" aria-label={ask.label} onKeyDown={(e) => { if (e.key === "Escape") onDone(); }}>
      <p className="loop-warn">{ask.text}</p>
      <div className="loop-inline">
        <button type="button" className="loop-btn" autoFocus onClick={onDone}>Cancel</button>
        <button type="button" className="loop-btn loop-btn-primary" onClick={() => { onDone(); run(); }}>{ask.label}</button>
      </div>
    </div>
  );
}

/** The issue trail goes through the core; Settings → Repositories decides what is allowed. */
const loopTrailDeps: TrailDeps = {
  request: (path, body) => core.requestRaw(path, { method: "POST", body, timeoutMs: 15_000 }),
  allowed: (provider, op) => readRepoConfig().operations[provider].includes(op),
};

export function NativeLoopScreen({ projectRoot, active, mode }: SectionProps): ReactNode {
  const fs = useMemo(() => createHostFs(), []);
  const [load, setLoad] = useState<LoopLoad | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const [loopDefaults, setLoopDefaults] = useState<LoopDefaults | undefined>(undefined);
  const [selectedLoopId, setSelectedLoopId] = useState<string | null>(null);
  const [selectedStageId, setSelectedStageId] = useState<string | null>(null);
  const [tab, setTab] = useState<LoopTab>("overview");
  /** A step the user picks opens in the Steps tab; a run following its stage only moves the selection. */
  const openStep = (stageId: string) => { setSelectedStageId(stageId); setTab("steps"); setPicking(false); };
  const [dirty, setDirty] = useState(false);
  const [skillChoices, setSkillChoices] = useState<SkillChoice[] | null>(null);
  useEffect(() => {
    if (!active) return;
    const ac = new AbortController();
    void core.request<unknown>("/kb/agent/skill-library", { signal: ac.signal }).then((r) => { if (!ac.signal.aborted) setSkillChoices(decodeSkillChoices(r)); }, () => { if (!ac.signal.aborted) setSkillChoices(null); });
    return () => ac.abort();
  }, [active]);
  const [saving, setSaving] = useState(false);
  const [notice, setNoticeState] = useState<string | null>(null);
  const setNotice = setNoticeState;
  /** What the input-path field shows while typing; the loop keeps only the last valid value. */
  const [inputDraft, setInputDraft] = useState<{ loopId: string; text: string; error: string | null } | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [testCommand, setTestCommand] = useState<string | null>(null);
  /** False until the project's test command has been looked for: edits that insert it wait, so they never insert an empty command. */
  const [testCommandChecked, setTestCommandChecked] = useState(false);
  // The install command that matches the project's lockfile, found with the test command.
  const [setupCommand, setSetupCommand] = useState<string | null>(null);
  const [envReason, setEnvReason] = useState("Checking the project environment…");
  const [checkingEnv, setCheckingEnv] = useState(false);
  const [envVersions, setEnvVersions] = useState<{ python: string | null; node: string | null; git: string | null } | null>(null);
  const [runLog, setRunLogRaw] = useState<string[]>([]);
  // Streamed output waits here for the next flush. Every log write folds it in first, so a line pushed at the end of a
  // stage cannot land before the stage's last output.
  const pendingLog = useRef("");
  const setRunLog = (u: SetStateAction<string[]>) => {
    const t = pendingLog.current;
    pendingLog.current = "";
    setRunLogRaw((l) => { const base = t ? appendRunLog(l, t) : l; return capRunLog(typeof u === "function" ? u(base) : u); });
  };
  // The live log follows new lines while the reader is at its bottom; scrolling up to read stops the follow.
  const logRef = useRef<HTMLPreElement | null>(null);
  const followLogRef = useRef(true);
  useEffect(() => {
    if (runLog.length === 0) followLogRef.current = true; // a cleared log starts following again
    const el = logRef.current;
    if (el && followLogRef.current) el.scrollTop = el.scrollHeight;
  }, [runLog]);
  const [runningStage, setRunningStage] = useState(false);
  const runningStageRef = useRef(false);
  runningStageRef.current = runningStage;
  /** Host-side approval state for the selected loop; null when the host cannot answer (browser fallback). */
  const [, setApprovalState] = useState<LoopApprovalStatus | null>(null);
  const runningRef = useRef(false);
  const cancelledRef = useRef(false);
  /** Aborts the active run's in-flight agent call (skill or repair stage); Stop and leaving the screen both use it. */
  const runAbortRef = useRef<AbortController | null>(null);
  /** The isolated worktree of the run in progress; null for a main-tree run and between runs. */
  const activeRunRef = useRef<RunInfo | null>(null);
  /** True while a run is being set up (approval done, worktree being prepared); blocks a double start. */
  const startingRef = useRef(false);
  // Stop pressed while a Factory run was still being prepared: there is nothing to cancel yet, so the run is told not to begin.
  const stopStartRef = useRef(false);
  const startGateRef = useRef(createStartGate());
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  // A project change remounts this screen: the run in flight is cancelled and unsaved loop edits are gone. The shell
  // asks first.
  useEffect(() => unsavedWork.register(() => (runningRef.current ? "A Loop run in progress (it would be stopped)" : dirtyRef.current ? "Unsaved Loop changes" : null)), []);
  /** Set when the screen unmounts, so a finishing run does not start the next queued one in a stale project. */
  const unmountedRef = useRef(false);
  const pausedRef = useRef(false);
  const [paused, setPaused] = useState(false);
  const [loopRunning, setLoopRunning] = useState(false);
  // Improvements: the loop this page is running, a tick after each run's signal, and suggestion counts per loop (badge).
  const [activeLoopId, setActiveLoopId] = useState<string | null>(null);
  // Mirrors the start gate so the panel re-renders: a start holds it from the click until the run has ended.
  const [starting, setStarting] = useState(false);
  const [improveTick, setImproveTick] = useState(0);
  const [improveCounts, setImproveCounts] = useState<Record<string, number>>({});
  const [, setRunsTick] = useState(0);
  useEffect(() => subscribeRuns(() => setRunsTick((t) => t + 1)), []);
  // A non-Factory loop's run executes in the background run manager (run-manager.ts); this page starts it and observes it.
  const managedRuns = projectRoot ? liveRuns().filter((r) => r.projectRoot === projectRoot && isLoopRun(r)) : [];
  const managedActive = managedRuns.find((r) => r.state !== "queued") ?? null;
  const managedQueued = managedRuns.filter((r) => r.state === "queued");
  const queued = managedQueued.length;
  const managedActiveRef = useRef(managedActive);
  managedActiveRef.current = managedActive;
  const [finishedTick, setFinishedTick] = useState(0);
  // While this project's Loop page is open, the desktop's own writes to system/self-improvement/ are announced to the
  // core first (its shell guard then never undoes them) and a folder it creates is claimed with the real root.
  useEffect(() => {
    if (!projectRoot) return undefined;
    setLearnedWriteHook(() => core.request("/kb/agent/self-improvement/claim", { method: "POST", body: { workspaceRoot: projectRoot } }));
    return () => setLearnedWriteHook(null);
  }, [projectRoot]);
  // "One item I name": the task text per loop id. Component state only, never saved to loop.json.
  const [runCommands, setRunCommands] = useState<Record<string, string>>({});
  const runCommandsRef = useRef(runCommands);
  runCommandsRef.current = runCommands;
  const queueMigrated = useRef(false);
  const [runs, setRuns] = useState<LoopRunIndexEntry[]>([]);
  const [runsLoaded, setRunsLoaded] = useState(false);
  const [workRoot, setWorkRoot] = useState<string | null>(null);
  const [selectedRun, setSelectedRun] = useState<LoopRunIndexEntry | null>(null);
  // Back from a past run, the live log is mounted again at its top: show its end and follow it.
  useEffect(() => {
    if (selectedRun !== null) return;
    followLogRef.current = true;
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [selectedRun]);
  const [runRecord, setRunRecord] = useState<Record<string, unknown> | null>(null);
  const [runRecordLoaded, setRunRecordLoaded] = useState(false);
  /** The run whose worktree is open in the Review and Ship panel. */
  const [shipRun, setShipRun] = useState<{ info: RunInfo; item: WorkItem; entry: LoopRunIndexEntry; passed: boolean; diff?: WorktreeDiff; reviewedPatchId?: string | null; requestProvider?: "github" | "gitlab" | null; processName?: string; branchDiscard?: boolean; mergedMr?: string | null; stepReviewNote?: string } | null>(null);
  /** The Factory loop waiting for its work item; the picker is shown while this is set. */
  const [pickerLoop, setPickerLoop] = useState<LoopDefinition | null>(null);
  // A picker card for a loop the user has since left must not start that loop over the one now shown.
  useEffect(() => { setPickerLoop(null); setPicking(false); setTemplatePanel(null); }, [selectedLoopId]);
  const openSeq = useRef(0);
  const [customLoad] = useState(() => loadCustomTemplatesState());
  const [customTemplates, setCustomTemplates] = useState(customLoad.templates);
  /** Stored recipes could not be read, so saving and deleting are refused until the user resets them. */
  const [templatesUnreadable, setTemplatesUnreadable] = useState(customLoad.problem !== null);
  const [generatePanel, setGeneratePanel] = useState(false);
  /** The Loops column's template panels: saving the selected loop, or the list of saved templates. */
  const [templatePanel, setTemplatePanel] = useState<"save" | "manage" | null>(null);
  const [templateError, setTemplateError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);

  useEffect(() => {
    let live = true;
    setLoad(null);
    setOpenError(null);
    if (!projectRoot) return undefined;
    void loadLoops(fs).then(async (r) => {
      if (!live) return;
      // Read the host defaults for BOTH a normal store and the first-creation ("missing") path.
      const prefs = await invokeHost<unknown>("get_prefs").catch(() => null);
      if (!live) return;
      const defaults = prefs === null ? undefined : decodePrefsView(prefs)?.stored.loopDefaults;
      setLoopDefaults(defaults);
      // Mac parity: a missing default loop is added AND written on open, so a scheduled run never silently sees
      // an unsaved file. A failed write keeps the loops in memory and asks for the normal Save retry.
      let next = r;
      let added: string[] = [];
      let saved = false;
      let saveError: string | null = null;
      if (r.kind === "ok") {
        if (r.lessonsProblem) setNotice(r.lessonsProblem);
        const env = await detectProjectTestCommand(fs).catch(() => ({ command: null, reason: "", prefix: "", setup: undefined }));
        if (!live) return;
        const persisted = await persistEnsuredDefaults(fs, r, env.command, defaults, env.setup ?? null);
        if (!live) return;
        next = persisted.load;
        if (next.kind === "ok" && env.command) {
          const factory = next.store.loops.find(isFactoryLoop) ?? null;
          const filled = factory ? withDetectedVerify(factory, env.command) : null;
          if (filled?.changed) {
            const store = { ...next.store, loops: next.store.loops.map((l) => (l.id === filled.loop.id ? filled.loop : l)) };
            next = { ...next, store };
          }
        }
        added = persisted.added;
        saved = persisted.saved;
        saveError = persisted.error;
      }
      setLoad(next);
      if (next.kind === "ok") {
        const loop = primaryLoop(next.store);
        setSelectedLoopId(loop?.id ?? null);
        setSelectedStageId(loop?.config.stages[0]?.id ?? null);
        setDirty(added.length > 0 && !saved);
        if (added.length) setNotice(saveError
          ? `Added the missing default loop(s): ${added.join(", ")}. They could not be saved: ${saveError}`
          : `Added and saved the missing default loop(s): ${added.join(", ")}.`);
      }
    }, (e: unknown) => live && setOpenError(e instanceof Error ? e.message : "The Loop file could not be read."));
    return () => { live = false; };
  }, [fs, projectRoot]);

  useEffect(() => {
    // `live` guards the race where the screen unmounts before listen() resolves: the listener is then removed on resolve.
    let live = true;
    let un: (() => void) | null = null;
    // A burst of chunks becomes one state update per 50 ms (a timer, not a frame: frames stop while the window is hidden).
    let timer: number | null = null;
    const flush = () => { timer = null; setRunLog((l) => l); };
    void listen<{ stageId: string; runId?: string | null; stream: "stdout" | "stderr"; text: string }>("loop-stage-output", (e) => {
      const text = e.payload.text;
      if (!text) return;
      // The host tags each chunk with its run. Factory runs started elsewhere stream too: only this page's run is shown.
      // A single "Run stage" has no run id and does not mark the loop as running, but its output is this page's too.
      const mine = runningRef.current ? (e.payload.runId ?? null) === (activeRunRef.current?.runId ?? null) : runningStageRef.current && (e.payload.runId ?? null) === null;
      if (!mine) return;
      pendingLog.current += text;
      if (timer === null) timer = window.setTimeout(flush, 50);
    }).then((fn) => { if (live) un = fn; else fn(); }).catch(() => undefined);
    return () => { live = false; if (un) un(); if (timer !== null) window.clearTimeout(timer); };
  }, []);

  // A project switch remounts this screen (the shell keys it by project). A run still in flight would keep editing the
  // project with no screen to show it, so leaving the screen cancels it, as Stop does; the queue is kept for the next mount.
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      if (runningRef.current) cancelActiveRun();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!projectRoot) { setWorkRoot(null); return; }
    let live = true;
    void invokeHost<string>("loop_work_root").then((p) => { if (live) setWorkRoot(p); }).catch(() => { if (live) setWorkRoot(null); });
    return () => { live = false; };
  }, [projectRoot]);

  // The queue an older build persisted for this project is answered once, never silently restarted.
  useEffect(() => {
    if (!projectRoot || !load || load.kind !== "ok" || queueMigrated.current) return;
    queueMigrated.current = true;
    const dropped = takeLegacyQueue(projectRoot, load.store.loops);
    if (dropped) setNoticeState(dropped);
  }, [projectRoot, load]);

  useEffect(() => {
    if (!projectRoot) { setRuns([]); setRunsLoaded(false); return; }
    let live = true;
    const done = (r: LoopRunIndexEntry[]) => { if (live) { setRuns(r); setRunsLoaded(true); } };
    void readRecentRuns(fs, 50).then(done, () => done([]));
    return () => { live = false; };
  }, [fs, projectRoot, notice, finishedTick]);

  // The run the manager is executing is mirrored into this page's run log (so Copy and Clear keep working) and its step is
  // followed in the Process pane. The end of a run is announced as an event: its final log, notice and Ship offer.
  const mirroredRef = useRef<{ runId: string; log: readonly string[] } | null>(null);
  const activeRunSeenRef = useRef<string | null>(null);
  const loopIdRef = useRef<string | null>(null);
  useEffect(() => {
    const run = managedActive;
    if (!run) { activeRunSeenRef.current = null; return; }
    // A run becoming active owns the live log, including one that was queued while a past run was open on the page.
    if (activeRunSeenRef.current !== run.runId) {
      activeRunSeenRef.current = run.runId;
      if (!runningStageRef.current) {
        setSelectedRun(null);
        setRunRecord(null);
        setRunRecordLoaded(false);
      }
    }
    // A single "Run stage" owns the log while it runs.
    if (runningStageRef.current || mirroredRef.current?.log === run.log) return;
    mirroredRef.current = { runId: run.runId, log: run.log };
    setRunLogRaw(capRunLog([...run.log]));
    const now = loadRef.current;
    const runLoopId = loopIdOfRun(run);
    const followed = runLoopId && now?.kind === "ok" ? now.store.loops.find((l) => l.id === runLoopId) : undefined;
    const stageName = run.progress?.stageName;
    const stageId = stageName ? followed?.config.stages.find((st) => st.enabled && st.name === stageName)?.id : undefined;
    if (stageId && followed && loopIdRef.current === followed.id) setSelectedStageId(stageId);
  }, [managedActive]);
  useEffect(() => subscribeLoopRunEvents((e) => {
    if (e.projectRoot !== projectRoot) return;
    if (e.type === "signal") { setImproveTick((t) => t + 1); return; }
    setFinishedTick((t) => t + 1);
    mirroredRef.current = { runId: e.runId, log: e.log };
    setRunLogRaw(capRunLog([...e.log]));
    if (e.notice) setNoticeState(e.notice);
    if (loopIdRef.current === e.loopId) void refreshApprovalRef.current(e.loopId);
    const ship = e.manualShip;
    if (ship) setShipRun({ info: ship.info, item: ship.item, entry: ship.entry, passed: true, reviewedPatchId: ship.reviewedPatchId, requestProvider: null, processName: ship.processName, branchDiscard: true, mergedMr: ship.mergedMr, stepReviewNote: ship.stepReviewNote, ...(ship.diff ? { diff: ship.diff } : {}) });
  }), [projectRoot]);

  const openRun = useCallback(async (entry: LoopRunIndexEntry) => {
    const seq = ++openSeq.current;
    setSelectedRun(entry);
    setRunRecord(null);
    setRunRecordLoaded(false);
    const record = await loadRunRecord(fs, entry.id, entry.startedAt);
    if (seq !== openSeq.current) return;
    setRunRecord(record);
    setRunRecordLoaded(true);
  }, [fs]);

  // The selected loop owns the visible log while no run is starting/running; a live run keeps its log.
  const loopLogSeenRef = useRef<string | null>(null);
  useEffect(() => {
    if (!runsLoaded) return;
    if (selectedLoopId === null) { loopLogSeenRef.current = null; return; }
    if (loopLogSeenRef.current === selectedLoopId) return;
    loopLogSeenRef.current = selectedLoopId;
    if (runningRef.current || runningStageRef.current || startingRef.current || startGateRef.current.held || managedActive !== null) return;
    setRunLog([]);
    const latest = runs.find((r) => r.loopId === selectedLoopId);
    if (latest) { void openRun(latest); return; }
    openSeq.current += 1;
    setSelectedRun(null);
    setRunRecord(null);
    setRunRecordLoaded(false);
  }, [runsLoaded, selectedLoopId, runs, managedActive, openRun]);

  /** Back to the live log. Nothing about the run is discarded; the journal still has it. */
  const closeRun = () => {
    openSeq.current += 1;
    setSelectedRun(null);
    setRunRecord(null);
    setRunRecordLoaded(false);
  };

  /** Opens Review and Ship for a past run whose worktree still exists (Discard is always offered, Ship only after a pass). */
  const reopenWorktree = async (entry: LoopRunIndexEntry, fields: FactoryRunFields) => {
    if (!fields.worktree) return;
    const runId = fields.worktree.runId;
    let list: RunInfo[];
    try { list = await invokeHost<RunInfo[]>("loop_worktree_list"); } catch (e) { setNotice(e instanceof Error ? e.message : "The worktrees could not be listed."); return; }
    const info = list.find((r) => r.runId === runId);
    if (!info) { setNotice("This run's worktree was removed; only its record is left."); return; }
    // A loop's branch (loop/…) is shared by all its runs: no panel from an older run, and none while the loop runs or its worktree is in use.
    const inUse = activeRunRef.current?.runId === info.runId ? entry.loopId : null;
    // Runs a Done or Discard on a board deleted still count for "newest": the journal no longer lists them.
    const newestRuns = withTombstones(runs, tombstonesOfLoop(loadRunTombstones(deletedRunsStorage()), entry.loopId));
    const refusal = branchDiscardRefusal(info, newestRuns, entry, activeLoopId ?? (managedActive ? loopIdOfRun(managedActive) : null) ?? inUse);
    if (refusal) { setNotice(refusal); return; }
    const w = fields.workItem;
    const item: WorkItem = w ? { source: w.source, id: w.id, title: w.title, body: "", repo: null } : { source: "text", id: null, title: entry.loopName, body: "", repo: null };
    setShipRun({ info, item, entry, passed: entry.statusCode === "success" || entry.statusCode === "awaiting_review", reviewedPatchId: fields.diffSummary?.patchId ?? null, requestProvider: fields.ship?.provider ?? null, processName: fields.workItem ? undefined : entry.loopName, branchDiscard: info.branch.startsWith("loop/"), ...(fields.stepReviewNote ? { stepReviewNote: fields.stepReviewNote } : {}) });
  };

  // ssh mode: the run records and worktree are on the server, so the buttons copy the server path instead.
  const serverFiles = mode === "ssh";
  const fileAction = fileManagerActionFor(serverFiles, projectRoot, (rel) => invokeHost("reveal_in_os", { relPath: rel }));
  const revealText = (local: string) => (serverFiles ? COPY_SERVER_PATH_LABEL : local);
  const revealRunRecord = (entry: LoopRunIndexEntry) => {
    void fileAction?.run(runRecordPath(entry.id, entry.startedAt))
      .catch(() => setNotice("Could not show the run record in the file manager."));
  };

  const checkToolchain = async () => {
    setCheckingEnv(true);
    try { setEnvVersions(await invokeHost<{ python: string | null; node: string | null; git: string | null }>("loop_environment_check")); }
    catch { setEnvVersions({ python: null, node: null, git: null }); }
    finally { setCheckingEnv(false); }
  };

  const checkEnvironment = async () => {
    setCheckingEnv(true);
    try {
      const r = await detectTestCommand(fs);
      setTestCommand(r.command);
      setSetupCommand(r.setup ?? null);
      setEnvReason(r.reason);
    } catch (e) {
      // A failed read is not "no test command": say the check failed instead of showing a false absence.
      setTestCommand(null);
      setSetupCommand(null);
      setEnvReason(`The test command could not be checked: ${e instanceof Error ? e.message : String(e)}`);
    } finally { setCheckingEnv(false); setTestCommandChecked(true); }
  };

  useEffect(() => {
    if (!projectRoot) return;
    setTestCommandChecked(false);
    void checkEnvironment();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fs, projectRoot]);

  /** The working tree as a project-relative path, for reveal_in_os (which resolves inside the project root). */
  const workRelative = workRoot && projectRoot ? repoPrefixFor(projectRoot, workRoot) : "";

  // Output rows (the Mac's OUTPUT section): a row is "not yet" until its path exists. Re-checked after each run.
  const [outputExists, setOutputExists] = useState<Record<string, boolean>>({});
  // The Regression step's actual input, shown on the page instead of only in a run's collapsed output.
  const [regressionChecks, setRegressionChecks] = useState<readonly RegressionCheck[] | null>(null);
  const [regressionCounts, setRegressionCounts] = useState<{ checks: number; faults: number } | null>(null);
  // The fault folders the Regression step reads that exist now (the project's, plus a code/<repo> work tree's).
  const [faultRoots, setFaultRoots] = useState<readonly string[]>([]);
  useEffect(() => {
    if (!projectRoot) return;
    let live = true;
    const exists = async (path: string, list: boolean): Promise<boolean> => {
      try { if (list) await fs.list(path); else await fs.read(path, 1); return true; } catch { return false; }
    };
    void Promise.all([exists("system/loop-runs", true), exists("system/faults.csv", false), exists("llm-doc/loop", true), exists(REGRESSION_OUTPUT, true)])
      .then(([journal, faults, summaries, regressionReports]) => { if (live) setOutputExists({ journal, faults, summaries, regressionReports }); });
    return () => { live = false; };
  }, [fs, projectRoot, runs, workRoot]);
  useEffect(() => {
    if (!projectRoot) { setRegressionChecks(null); setRegressionCounts(null); setFaultRoots([]); return; }
    let live = true;
    const roots = faultsRootsFor(workRelative);
    void Promise.all([
      listRegressionChecks(fs),
      regressionInputs(fs, roots),
      Promise.all(roots.map((r) => fs.list(r).then(() => r, () => null))),
    ]).then(([checks, counts, found]) => {
      if (!live) return;
      setRegressionChecks(checks);
      setRegressionCounts(counts);
      setFaultRoots(found.filter((r): r is string => r !== null));
      // Keep the managed input/output index current even when the user came straight to the Loop page.
      void syncRegressionIndex(fs, checks);
    },
      () => { if (live) { setRegressionChecks([]); setRegressionCounts(null); setFaultRoots([]); } });
    return () => { live = false; };
  }, [fs, projectRoot, runs, workRoot, workRelative]);
  const revealRel = (rel: string) => { void fileAction?.run(rel).catch(() => setNotice("Could not show that in the file manager.")); };

  const store = load?.kind === "ok" ? load.store : null;
  const [removedNotice, setRemovedNotice] = useState(false);
  useEffect(() => { setRemovedNotice(projectRoot && store ? scheduleRemovedNotice(browserStorage(), projectRoot, store.loops) : false); }, [projectRoot, store]);
  const loop = store?.loops.find((l) => l.id === selectedLoopId) ?? store?.loops[0] ?? null;
  // loop-kit's archiveRoot decides where this loop's run reports go; a Regression loop reports under llm-doc/regression.
  const reportRoot = loop ? archiveRoot(loop) : "llm-doc/loop/runs";
  const hasRegressionStage = reportRoot === REGRESSION_OUTPUT;
  // The Controller's "Open loop" can arrive before loop.json has loaded; keep the id until the store is ready.
  // Pending is taken once on mount, as the other sections do: a reload of loop.json must not eat another section's jump.
  const [requestedLoopId, setRequestedLoopId] = useState<string | null>(null);
  useEffect(() => {
    const take = (ev: { section: string; anchor?: string } | null): void => {
      if (ev?.section !== "loop") return;
      const id = loopIdFromAnchor(ev.anchor);
      if (id !== null) setRequestedLoopId(id);
    };
    take(shellBus.takePending("goto-section"));
    return shellBus.subscribe("goto-section", (ev) => {
      if (ev.section === "loop") shellBus.takePending("goto-section");
      take(ev);
    });
  }, []);
  useEffect(() => {
    if (requestedLoopId === null || !store?.loops.some((l) => l.id === requestedLoopId)) return;
    setNotice(null);
    setSelectedLoopId(requestedLoopId);
    setRequestedLoopId(null);
  }, [store, requestedLoopId]);

  // The Board tab follows the loop selected here. Persist the name (the Board may mount later) and notify it live.
  useEffect(() => {
    if (!loop) return;
    // Loop names are not unique (the same template can be added twice), so the board also gets the id.
    try { localStorage.setItem("llmide.loopBoardScope", loop.name); localStorage.setItem("llmide.loopBoardScopeId", loop.id); } catch { /* private mode */ }
    window.dispatchEvent(new CustomEvent("llmide-loop-selected", { detail: { id: loop.id, name: loop.name } }));
  }, [loop?.id, loop?.name]);

  loopIdRef.current = loop?.id ?? null;
  const stage = loop?.config.stages.find((s) => s.id === selectedStageId) ?? loop?.config.stages[0] ?? null;

  /** Re-read the host's approval state (commands may have changed since the last dialog). */
  const refreshApproval = async (loopId: string) => {
    try { setApprovalState(await approvalStatus(loopId)); } catch { setApprovalState(null); }
  };

  const refreshApprovalRef = useRef(refreshApproval);
  refreshApprovalRef.current = refreshApproval;

  useEffect(() => {
    if (!loop) { setApprovalState(null); return undefined; }
    let live = true;
    void approvalStatus(loop.id).then((s) => { if (live) setApprovalState(s); }).catch(() => { if (live) setApprovalState(null); });
    return () => { live = false; };
  }, [loop?.id]);

  // A loop board's Final review toggle saved loop.json; take it when this page's copy is the file the board changed.
  useEffect(() => shellBus.subscribe("loop-review-mode", (ev) => {
    setLoad((cur) => {
      if (cur?.kind !== "ok" || cur.hash !== ev.fromHash) return cur;
      const next = cloneStore(cur.store);
      const target = next.loops.find((l) => l.id === ev.loopId);
      if (!target) return cur;
      setReviewMode(target.config, ev.mode);
      return { kind: "ok", store: next, hash: ev.hash };
    });
  }), []);

  const mutateStore = (fn: (store: LoopProjectStore) => void) => {
    if (!store) return;
    const next = cloneStore(store);
    fn(next);
    setLoad({ kind: "ok", store: next, hash: load?.kind === "ok" ? load.hash : "" });
    setDirty(true);
    setNotice(null);
  };

  const addLoopFromTemplate = (t: LoopTemplate) => {
    if (t.id === FACTORY_TEMPLATE.id) {
      // The Factory is a default loop and runs use the project's one Factory loop, so the template opens it.
      const existing = store?.loops.find(isFactoryLoop) ?? null;
      if (existing) {
        setSelectedLoopId(existing.id);
        setSelectedStageId(existing.config.stages[0]?.id ?? null);
        setNotice(factoryVerifyProblem(existing.config) ?? "This project already has its Factory loop.");
        return;
      }
      const added = factoryLoop(testCommand, loopDefaults, setupCommand);
      mutateStore((s) => { s.loops.push(added); });
      setSelectedLoopId(added.id);
      setSelectedStageId(null);
      return;
    }
    const id = crypto.randomUUID();
    mutateStore((s) => {
      s.loops.push({
        id, name: t.name, isPrimary: false, goal: t.summary || null, acceptanceCriteria: null, scopeGlobs: [], inputPath: "",
        defaultKey: null, runsOnSchedule: false, config: applyTemplate(t, testCommand),
      });
    });
    setSelectedLoopId(id);
    setSelectedStageId(null);
  };

  const applyGeneratedLoop = (spec: LoopSpec) => {
    const base = BUILT_IN_TEMPLATES.find((t) => t.id === "skill-loop") ?? BUILT_IN_TEMPLATES[0];
    if (!base) return;
    const loop = loopFromGeneratedSpec(spec, base, testCommand);
    mutateStore((s) => s.loops.push(loop));
    setSelectedLoopId(loop.id);
    setSelectedStageId(null);
    setGeneratePanel(false);
    setTab("steps");
    setNotice(`Generated “${spec.name}” with loop-kit.`);
  };

  const duplicateLoop = () => {
    if (!loop) return;
    const id = crypto.randomUUID();
    setPicking(false);
    mutateStore((s) => {
      const copy = structuredClone(loop);
      copy.id = id; copy.name = `${loop.name} Copy`; copy.isPrimary = false; copy.defaultKey = null; copy.runsOnSchedule = false;
      s.loops.push(copy);
    });
    setSelectedLoopId(id);
    setSelectedStageId(null);
  };

  const deleteLoop = () => {
    if (!store || !loop || loop.defaultKey !== null || store.loops.length <= 1) return;
    // A live or queued run still holds this loop's worktree and its record; deleting the loop under it would orphan both.
    if (liveRuns().some((r) => r.projectRoot === projectRoot && isLoopRun(r) && loopIdOfRun(r) === loop.id)) { setNotice("Stop this loop's run first."); return; }
    mutateStore((s) => {
      s.loops = s.loops.filter((l) => l.id !== loop.id);
      if (loop.isPrimary && s.loops.length > 0 && !s.loops.some((l) => l.isPrimary)) s.loops[0].isPrimary = true;
    });
    const next = store.loops.find((l) => l.id !== loop.id) ?? null;
    setSelectedLoopId(next?.id ?? null);
    setSelectedStageId(next?.config.stages[0]?.id ?? null);
  };

  const setPrimary = () => {
    if (!loop) return;
    mutateStore((s) => { for (const l of s.loops) l.isPrimary = l.id === loop.id; });
  };

  const selectLoop = (l: LoopDefinition) => {
    setPicking(false);
    setSelectedLoopId(l.id);
    setSelectedStageId(l.config.stages[0]?.id ?? null);
    // Before the index loads, the selection effect applies the log when it arrives. After that, apply it here immediately
    // (a second click on the same loop must still refresh it, which the effect alone would skip).
    if (!runsLoaded) return;
    loopLogSeenRef.current = l.id;
    // The live log and notice belong to the run just left. While a run is starting or running they stay visible; otherwise
    // show this loop's latest run (or the empty log), never the previous loop's result.
    if (runningRef.current || runningStageRef.current || startingRef.current || startGateRef.current.held || managedActive !== null) return;
    setNotice(null);
    setRunLog([]);
    const latest = runs.find((r) => r.loopId === l.id);
    if (latest) { void openRun(latest); return; }
    openSeq.current += 1;
    setSelectedRun(null);
    setRunRecord(null);
    setRunRecordLoaded(false);
  };

  const patchLoop = (fn: (l: LoopDefinition) => void) => {
    if (!loop) return;
    mutateStore((s) => { const target = s.loops.find((l) => l.id === loop.id); if (target) fn(target); });
  };

  /** Replaces the selected loop with the result of a pure edit (a structure fix, add / move / remove a step). */
  const replaceLoop = (fn: (l: LoopDefinition) => LoopDefinition) => {
    if (!loop) return;
    mutateStore((s) => { const i = s.loops.findIndex((l) => l.id === loop.id); if (i !== -1) s.loops[i] = fn(s.loops[i]); });
  };
  const addProcess = (id: ProcessId) => {
    if (!loop) return;
    const r = insertProcess(loop, id, stage?.id ?? null, testCommand);
    replaceLoop(() => r.loop);
    setSelectedStageId(r.stage.id);
    setPicking(false);
  };
  const saveTemplate = (name: string, summary: string) => {
    if (!loop) return;
    try {
      saveCustomTemplate(name, summary, loop.config);
      setCustomTemplates(loadCustomTemplatesState().templates);
      setTemplatePanel(null); setTemplateError(null);
      setNotice(`Saved “${name.trim()}” under ＋ New loop → My templates.`);
    } catch (e) { setTemplateError(e instanceof Error ? e.message : "The template could not be saved."); setTemplatesUnreadable(loadCustomTemplatesState().problem !== null); }
  };
  const removeTemplate = (id: string) => {
    try { deleteCustomTemplate(id); setCustomTemplates(loadCustomTemplatesState().templates); setTemplateError(null); }
    catch (e) { setTemplateError(e instanceof Error ? e.message : "The template could not be deleted."); setTemplatesUnreadable(loadCustomTemplatesState().problem !== null); }
  };
  const resetTemplates = () => {
    resetCustomTemplates();
    setCustomTemplates(loadCustomTemplatesState().templates);
    setTemplatesUnreadable(false); setTemplateError(null);
    setNotice("Custom templates reset. The old data is kept as a backup.");
  };

  /** `{ runId }` for every Loop host call made during a worktree run. */
  const hostRunArgs = () => stageHostArgs(activeRunRef.current?.runId ?? null);
  /** Absolute folder the current run works in (its worktree, else the work root). */
  const currentRunRoot = () => runRoot(projectRoot ?? "", activeRunRef.current, workRoot);

  /** The stage-execution context for one run (or one Run-stage click) in this screen. */
  const stageContext = (runId: string | null, runRootPath: string, token: string | null, runCommand?: string): StageExecContext => ({
    projectRoot: projectRoot ?? "", runId, runRoot: runRootPath, fs, host: invokeHost, core,
    log: (line) => setRunLog((l) => [...l, line]),
    approvalToken: async () => token,
    signal: runAbortRef.current?.signal,
    isCancelled: () => cancelledRef.current,
    markCancelled: () => { cancelledRef.current = true; },
    ...(runCommand ? { runCommand } : {}),
  });

  /** Cancels the active run: shell and fault stages through loop_cancel, agent calls through their abort signal. */
  const cancelActiveRun = () => {
    cancelledRef.current = true;
    pausedRef.current = false;
    setPaused(false);
    runAbortRef.current?.abort();
    void invokeHost("loop_cancel", hostRunArgs()).catch(() => undefined);
  };

  const stopRun = () => {
    // Stop ends the queue too: otherwise the manager would start the next queued loop right after the user stopped.
    for (const r of liveRuns()) if (r.projectRoot === projectRoot && isLoopRun(r)) cancelRun(r.runId);
    // A start still being prepared has no run to cancel yet; it is told not to begin (checked in executeFactoryGated).
    const preparing = startGateRef.current.held && !runningRef.current;
    if (preparing) stopStartRef.current = true;
    if (runningRef.current || runningStageRef.current) cancelActiveRun();
    setNotice(preparing && !runningStageRef.current ? "Stopping: the run being prepared will not start. Queued runs were cleared." : "Stopping the current stage; the loop will end after it returns. Queued runs were cleared.");
  };

  // Pause holds the loop at the next stage boundary (the Mac's between-stages hold, not a mid-stage suspend).
  const pauseRun = () => {
    const managed = managedActiveRef.current;
    if (managed) {
      if (managed.pauseRequested) return;
      setRunPaused(managed.runId, true);
      setNotice("Pausing: the loop holds once the current stage finishes. Resume to continue.");
      return;
    }
    if (!loopRunning || pausedRef.current) return;
    pausedRef.current = true;
    setPaused(true);
    setNotice("Pausing: the loop holds once the current stage finishes. Resume to continue.");
  };
  const resumeRun = () => {
    const managed = managedActiveRef.current;
    if (managed) {
      setRunPaused(managed.runId, false);
      setNotice("Resumed.");
      return;
    }
    if (!pausedRef.current) return;
    pausedRef.current = false;
    setPaused(false);
    setNotice("Resumed.");
  };
  /** Waits while paused; returns "timedOut" when the pause outlasted the limit (0 = none) without a resume. */
  const holdWhilePaused = async (timeoutSeconds: number): Promise<"ok" | "timedOut"> => {
    if (!pausedRef.current) return "ok";
    const since = Date.now();
    while (pausedRef.current && !cancelledRef.current) {
      if (timeoutSeconds > 0 && Date.now() - since >= timeoutSeconds * 1000) return "timedOut";
      await new Promise<void>((resolve) => window.setTimeout(resolve, 250));
    }
    return "ok";
  };

  /** A Factory run started from this page's picker. It still runs here (its work item, board card and Ship panel are this page's); every other loop runs in the run manager. */
  const executeFactoryGated = async (target: LoopDefinition, start: { repoRel: string; task: string; item: WorkItem }) => {
    if (dirty) return;
    // Not startRefusal: its one-item check would refuse a Factory loop set to "one" that gets its item from the picker.
    if (!target.config.stages.some((s) => s.enabled)) { setNotice(`“${target.name}” has no enabled steps. Add or turn on a step on the Loop page, then run it.`); return; }
    const unsupported = target.config.stages.find((s) => s.enabled && !isNativeRunnable(s));
    if (unsupported) { setNotice(`“${unsupported.name}” is a ${unsupported.kind} stage; it cannot run yet.`); return; }
    const useWorktree = loopRunsInWorktree(target, true);
    const batchBlock = batchRollbackReason(target);
    if (batchBlock) { setNotice(batchBlock); return; }
    const noSkill = await missingSkillsRefusal(core, configFor("full", target.config).stages, (line) => setRunLog((l) => [...l, line]));
    if (noSkill) { setNotice(noSkill); return; }
    const result = await prepareLoopRun({
      host: (command, args) => invokeHost(command, args),
      folderExists: (path) => fs.list(path).then(() => true, () => false),
      approveLoop,
      approvalStatus,
      refreshApproval,
      lastShip: (loopId) => lastShipUrl(fs, runs, loopId),
      post: (path, body, timeoutMs) => core.requestRaw(path, { method: "POST", body, timeoutMs }),
      readRepoConfig,
      newRunId: () => newRunId(new Date(), Math.random),
      setupNeeded: (prefix, command) => setupNeeded(fs, prefix, command),
      isUnmounted: () => unmountedRef.current,
      beginStarting: () => { if (startingRef.current) return false; startingRef.current = true; return true; },
      endStarting: () => { startingRef.current = false; },
      closePicker: () => setPickerLoop(null),
      log: (line) => setRunLog((l) => [...l, line]),
    }, { target, scheduled: false, start, command: undefined, oneItem: false, useWorktree, projectRoot, workRoot, workRelative });
    if (!result.ok) { if (result.notice !== null) setNotice(result.notice); return; }
    const { info: activeRun, reusedWorktree, mergedMr, leftoverFiles, approvalToken } = result;
    let runConfig = result.runConfig;
    if (result.notice !== null) setNotice(result.notice);
    if (activeRun) {
      const detected = await detectTestCommand(fs, repoPrefixFor(projectRoot ?? "", activeRun.worktree)).catch(() => null);
      const filled = withDetectedVerify(target, detected?.command ?? null);
      runConfig = filled.loop.config;
      const problem = factoryVerifyProblem(configFor("full", runConfig));
      if (problem) { setNotice(`${problem} The run did not start.`); startingRef.current = false; return; }
    }
    // Stop pressed while the run was being prepared: nothing has begun, so it ends here. The worktree is kept, as on every other refusal above.
    if (stopStartRef.current) { startingRef.current = false; setNotice("Stopped before the run began. Its worktree was kept."); return; }
    activeRunRef.current = activeRun;
    runningRef.current = true;
    startingRef.current = false;
    cancelledRef.current = false;
    runAbortRef.current = new AbortController();
    pausedRef.current = false;
    setPaused(false);
    setLoopRunning(true);
    setActiveLoopId(target.id);
    setSelectedRun(null);
    setRunRecord(null);
    setShipRun(null);
    setRunningStage(true);
    setRunLog((l) => [...l, ...result.logLines]);
    // Written once the run counts as running, so a Stop during this write reaches the run instead of being lost.
    const marker = activeRun ? `${repoPrefixFor(projectRoot ?? "", activeRun.worktree)}/.factory/RUN.json` : null;
    if (activeRun && marker) {
      try { await fs.write(marker, JSON.stringify({ runId: activeRun.runId, mode: "full", startedAt: new Date().toISOString(), itemKey: start.item.id ?? start.item.title }), { expected_hash: null }); } catch { /* Resume marker only */ }
    }
    const started = Date.now();
    let summaryPath: string | null = null;
    const archiveLog: string[] = [];
    // Shown on the board as Working while it runs; released after the run record is saved (the finally below), so a
    // card can never be left behind. Loaded on demand, so the Loop screen does not hard-depend on the Factory chunk.
    let releaseBoardRun: (() => void) | null = null;
    try {
      // The issue trail: a run started from an issue comments there.
      const trailRunId = activeRun ? activeRun.runId : newRunId(new Date(started), Math.random);
      const trailRepo = shipTarget({ repo: activeRun?.repo ?? workRoot ?? projectRoot ?? "" }, readRepoConfig());
      const trail = await trailForRun({ ...loopTrailDeps, onError: (line) => setRunLog((l) => [...l, line]) }, {
        item: { ...start.item, provider: start.item.provider ?? null },
        // Only open a fresh repo issue when the loop opted in (config.issueTrail, default off); a run started from an
        // issue still comments on that issue because the issue is the run's home.
        open: target.config.issueTrail === true,
        repo: trailRepo,
        process: target.name, runId: trailRunId, goal: target.goal, steps: target.config.stages.filter((st) => st.enabled).map((st) => st.name),
      });
      if (trail) setRunLog((l) => [...l, `issue trail: ${trail.target.repo}#${trail.target.number}`]);
      else if (target.config.issueTrail !== true) { /* off: trailForRun tried nothing, so no line */ }
      else if (!trailRepo) setRunLog((l) => [...l, `issue trail: no issue — ${activeRun?.repo ?? workRoot ?? projectRoot ?? "(no project)"} is not mapped in Settings → Repositories`]);
      else setRunLog((l) => [...l, `issue trail: no issue — ${trailRepo.provider} ${trailRepo.slug} could not be opened`]);
      if (activeRun) {
        try {
          const intake = await import("../../factory/intake.ts");
          const put = await intake.putRunOnBoard(fs, start.item, activeRun.runId);
          if ("error" in put) setRunLog((l) => [...l, put.error]);
          else releaseBoardRun = trackExternalRun({ runId: activeRun.runId, itemKey: put.key, projectRoot: projectRoot ?? "" });
        } catch (e) {
          setRunLog((l) => [...l, `The run is not on the Factory board: ${e instanceof Error ? e.message : String(e)}`]);
        }
      }
      // Both the runner and the stage executor log through this, so the Process pane follows the live stage.
      const followLog = (line: string) => {
        archiveLog.push(line);
        setRunLog((l) => [...l, line]);
        const stageId = stageIdForLogLine(target.config.stages, line);
        if (stageId !== null) setSelectedStageId(stageId);
      };
      const runDeps: RunnerDeps = {
        ...withBaselineFor(createStageDeps({ ...stageContext(activeRun?.runId ?? null, runRoot(projectRoot ?? "", activeRun, workRoot), approvalToken), log: followLog }, target), reusedWorktree),
        isCancelled() { return cancelledRef.current; },
        log: followLog,
        holdWhilePaused,
        onProgress(e) {
          if (!trail) return;
          if (e.type === "stage-result") trail.post(stepCommentBody({ process: target.name, stageName: e.stage.name, ok: e.ok, runId: trailRunId, mode: "loop", iteration: e.iteration, durationSeconds: e.durationMs / 1000, costUsd: e.costUsd }));
          else if (e.type === "stage-skipped") trail.post(stepCommentBody({ process: target.name, stageName: e.stage.name, ok: true, skipped: true, runId: trailRunId, mode: "loop", iteration: e.iteration }));
        },
      };
      const outcome = await runLoopWithDriver({
        target, runConfig, runDeps, activeRun, oneItem: false, projectRoot: projectRoot ?? "", fs, host: invokeHost,
        batchLog: (line) => setRunLog((l) => [...l, line]), passesLog: followLog,
      });
      const needsDecision = needsDecisionSummary(outcome);
      if (needsDecision) outcome.statusSummary = needsDecision;
      if (activeRun) setRunLog((l) => [...l, `ran in system/loop-worktrees/${activeRun.runId} on branch ${activeRun.branch}; your main working tree was not touched`]);
      let changedPaths: string[] = [];
      try { changedPaths = await invokeHost<string[]>("loop_changed_paths", changedPathArgs(activeRunRef.current?.runId ?? null, projectRoot)); } catch { changedPaths = []; }
      if (changedPaths.length) setRunLog((l) => [...l, `changed paths: ${changedPaths.join(", ")}`]);
      trail?.post(runSummaryBody({
        process: target.name, runId: trailRunId, statusCode: runStatusCode(outcome), statusSummary: outcome.statusSummary,
        steps: summarizeSteps(outcome.stages), changedFiles: changedPaths, durationSeconds: (Date.now() - started) / 1000,
        costUsd: outcome.costUsd ?? null, mergeRequest: null,
      }));
      // Do not finish the run before the issue comments are actually posted.
      await trail?.idle();
      setRunLog((l) => [...l, outcome.cancelled ? (cancelledRef.current ? "Loop cancelled." : `Loop aborted: ${outcome.statusSummary}`) : outcome.passed ? "Loop passed." : `Loop failed: ${outcome.statusSummary}`, ...(!outcome.passed && !outcome.cancelled && outcome.loopback ? [loopbackLogLine(outcome.loopback)] : [])]);
      // Intake ran in this run, so the readiness report is copied to llm-doc/factory/ (the Review Conflicts tree).
      if (activeRun && outcome.stages.some((o) => o.stage.skillId === FACTORY_INTAKE_SKILL)) {
        const copyAt = new Date(started);
        try {
          const copied = await copyReadiness(fs, repoPrefixFor(projectRoot ?? "", activeRun.worktree), activeRun.runId, copyAt);
          setRunLog((l) => [...l, copied ? `readiness report copied to ${readinessCopyPath(activeRun.runId, copyAt)}` : "no .factory/READINESS.md to copy"]);
        } catch (e) {
          setRunLog((l) => [...l, `readiness copy failed: ${e instanceof Error ? e.message : String(e)}`]);
        }
      }
      // Every run writes its report in the main project (archiveRoot: llm-doc/loop/runs/, or llm-doc/regression/ for a
      // Regression loop), with its plan and full log.
      try {
        const dir = await writeRunArchive(fs, target, outcome, archiveLog, new Date(), activeRun ? repoPrefixFor(projectRoot ?? "", activeRun.worktree) : "", "");
        if (dir) {
          summaryPath = `${dir}/run.md`;
          setRunLog((l) => [...l, `run archive: ${dir}/run.md`]);
        } else setRunLog((l) => [...l, "run archive could not be written"]);
      } catch (e) { setRunLog((l) => [...l, `run archive failed: ${e instanceof Error ? e.message : String(e)}`]); }
      setNotice(outcome.cancelled ? (cancelledRef.current ? "The loop was cancelled." : outcome.statusSummary) : outcome.passed ? "The loop passed." : outcome.statusSummary);
      if (!outcome.cancelled) void notifyTask("loop", outcome.passed);
      const finished = await finishLoopRun({
        host: invokeHost,
        appendRecord: (entry, record) => appendRunRecord(fs, entry, record),
        removeMarker: marker ? () => fs.remove(marker) : null,
        readRuns: () => readRecentRuns(fs),
        setRuns,
        postRunFinished: projectRoot ? (entry, record) => postSignal(core, { projectRoot, loopId: entry.loopId, kind: "run_finished", runId: entry.id, payload: () => runSignalPayload(entry, record) }) : null,
        onSignalPosted: () => setImproveTick((t) => t + 1),
        syncStateBack: async () => { if (activeRun) await invokeHost("loop_worktree_state_sync", { runId: activeRun.runId, direction: "out" }); },
        ship: (e) => import("./run-manager-host.ts").then((m) => m.shipFinishedRun(e)),
        now: () => Date.now(),
        newId: () => crypto.randomUUID(),
        log: (line) => setRunLog((l) => [...l, line]),
        setNotice,
      }, {
        loop: target, outcome, started, trigger: runTrigger(false), activeRun, start, projectRoot: projectRoot ?? "",
        runPrefix: activeRun ? repoPrefixFor(projectRoot ?? "", activeRun.worktree) : "", leftoverFiles, mergedMr, changedPaths, summaryPath, needsDecision, gitRoot: currentRunRoot,
      });
      const ship = finished.manualShip;
      if (activeRun && ship) setShipRun({ info: activeRun, item: ship.item, entry: ship.entry, passed: true, reviewedPatchId: ship.reviewedPatchId, requestProvider: null, branchDiscard: false, mergedMr: ship.mergedMr, stepReviewNote: ship.stepReviewNote, ...(ship.diff ? { diff: ship.diff } : {}) });
    } catch (e) {
      setRunLog((l) => [...l, e instanceof Error ? e.message : String(e)]);
      setNotice(e instanceof Error ? e.message : "The loop could not run.");
      // The runner itself failed (not a stage verdict): a Self-Heal incident in debug builds.
      reportUiIncident("loop", e instanceof Error ? e.message : String(e));
      void notifyTask("loop", false);
    } finally {
      releaseBoardRun?.();
      runningRef.current = false;
      runAbortRef.current = null;
      activeRunRef.current = null;
      pausedRef.current = false;
      setPaused(false);
      setLoopRunning(false);
      setActiveLoopId(null);
      setRunningStage(false);
      void refreshApproval(target.id);
    }
  };

  // The only entry to a Factory run started here. The gate is taken before the first await: `runningRef` is set only after the
  // approval dialog and worktree setup, so without it two starts in that window ran two runs in one working tree.
  const executeLoop = async (target: LoopDefinition, start: { repoRel: string; task: string; item: WorkItem }) => {
    if (!startGateRef.current.tryAcquire()) { setNotice("Another run is starting; start this item again when it has begun."); return; }
    setStarting(true);
    stopStartRef.current = false;
    try {
      await executeFactoryGated(target, start);
    } finally {
      startGateRef.current.release();
      setStarting(false);
    }
  };

  /** Hands a non-Factory loop to the run manager: it runs in the background, queues behind another loop run of this project, and survives leaving this page. */
  const startManaged = (target: LoopDefinition, command: string | undefined) => {
    if (!projectRoot) return;
    const root = projectRoot;
    void import("./run-manager-host.ts").then((m) => {
      // Read at the moment of starting: the click and this import are not the same instant.
      const here = liveRuns().filter((r) => r.projectRoot === root && isLoopRun(r));
      if (here.some((r) => loopIdOfRun(r) === target.id)) { setNotice(`“${target.name}” already has a run in progress or queued.`); return; }
      m.installRunManagerHost();
      // A Review panel of this same loop belongs to the worktree the new run reuses: its Discard must not reach the new run.
      setShipRun((cur) => (cur && cur.entry.loopId === target.id ? null : cur));
      setSelectedRun(null);
      setRunRecord(null);
      setRunRecordLoaded(false);
      startRun(root, loopRunItem(target, { ...(command ? { command } : {}) }), "full");
      if (here.some((r) => r.state !== "queued")) setNotice(`Queued “${target.name}”.`);
    }, (e: unknown) => setNotice(e instanceof Error ? e.message : "The loop could not be started."));
  };

  const runLoop = (target: LoopDefinition | null = loop) => {
    if (!target) return;
    if (isFactoryLoop(target)) {
      if (runningRef.current || managedActiveRef.current) { setNotice("A Factory run needs its own work item; wait for the current run to finish."); return; }
      setPickerLoop(target);
      return;
    }
    if (dirty) return;
    // A Factory run started on this page and a loop run would both copy state into the main tree: one at a time, as before.
    if (runningRef.current || startGateRef.current.held) { setNotice("A Factory run is in progress on this page; start the loop when it has finished."); return; }
    // A task named for a "one item I name" loop.
    const command = target.config.workMode === "one" ? runCommandsRef.current[target.id]?.trim() || undefined : undefined;
    const oneItem = target.config.workMode === "one";
    if (oneItem && !command) { setNotice(`“${target.name}” is set to one item you name: type the task and press ▶ Run.`); return; }
    startManaged(target, command);
  };

  const loadRef = useRef(load);
  loadRef.current = load;

  /** Removes only this loop's queued run; the others keep their place. */
  const leaveQueue = () => {
    if (!loop) return;
    const mine = managedQueued.filter((r) => loopIdOfRun(r) === loop.id);
    for (const r of mine) cancelRun(r.runId);
    setNotice(mine.length > 0 ? `Left the queue: “${loop.name}”.` : `“${loop.name}” is not queued.`);
  };

  const clearQueued = () => { for (const r of managedQueued) cancelRun(r.runId); };

  const runSelectedStage = async () => {
    if (!loop || !stage || dirty || runningStage || managedActive !== null || managedQueued.some((r) => loopIdOfRun(r) === loop.id)) return;
    if (!isNativeRunnable(stage)) { setNotice("This stage kind cannot run in the native runner yet."); return; }
    if (stage.kind === "shellCommand" && !stage.command) { setNotice("This stage has no command yet."); return; }
    if (stage.kind === "skill" && !stage.skillId) { setNotice("This skill stage has no skill id."); return; }
    const stageBlock = isFactoryLoop(loop) ? null : runStageRefusal(loop, stage);
    if (stageBlock) { setNotice(stageBlock); return; }
    if (stage.kind === "skill" && isBatchSkill(stage.skillId)) { setNotice("This refactor batch stage needs batch rollback, which is not ported to the desktop yet."); return; }
    // Shell stages and a Regression stage's fault verifies need the host's native approval for this exact stage.
    let approvalToken: string | null = null;
    if (stage.kind === "shellCommand" || stage.kind === "regressionSweep") {
      try {
        const approval = await approveStage(stage.id, loop.id);
        if (!approval) { setNotice("The stage command was not approved; nothing ran."); return; }
        approvalToken = approval.token;
        await refreshApproval(loop.id);
      } catch (e) {
        setNotice(e instanceof Error ? e.message : "The stage command could not be approved.");
        return;
      }
    }
    // A run that started while the approval was pending owns the cancel flag and the abort signal: do not touch them.
    if (runningRef.current || startingRef.current) { setNotice("Another run started, so this stage did not run."); return; }
    // A Stop from an earlier run must not cancel this one.
    cancelledRef.current = false;
    // Stop aborts this stage's agent call through this signal.
    runAbortRef.current = new AbortController();
    setSelectedRun(null);
    setRunRecord(null);
    setRunRecordLoaded(false);
    setRunningStage(true);
    setRunLog((l) => [...l, `$ ${stage.name}`, ""]);
    try {
      const r = await runOneStage(stageContext(null, workRoot ?? projectRoot ?? "", approvalToken, !isFactoryLoop(loop) && loop.config.workMode === "one" ? runCommands[loop.id]?.trim() || undefined : undefined), stage, loop, [], { reason: null, isError: false });
      setRunLog((l) => [...l, ...r.output.split("\n"), r.ok ? "Stage passed." : "Stage failed."]);
      setNotice(r.ok ? "The stage passed." : "The stage failed.");
    } catch (e) {
      setRunLog((l) => [...l, e instanceof Error ? e.message : String(e)]);
      setNotice(e instanceof Error ? e.message : "The stage could not run.");
    } finally {
      runAbortRef.current = null;
      setRunningStage(false);
      void refreshApproval(loop.id);
    }
  };

  const save = async () => {
    if (!store || load?.kind !== "ok" || saving) return;
    setSaving(true);
    try {
      const r = await saveLoops(fs, store, load.hash);
      setLoad({ kind: "ok", store, hash: r.hash });
      setDirty(false);
      setNotice("Loop configuration saved.");
      // After the save only; loops that are new or deleted give no signal. Fail-open and not awaited.
      // Its own try: nothing after a successful save may surface as a save error.
      if (projectRoot) {
        try {
          const previous = new Map(load.store.loops.map((l) => [l.id, l]));
          for (const loop of store.loops) {
            const prev = previous.get(loop.id);
            if (!prev) continue;
            for (const sig of loopEditSignals(prev, loop)) void postSignal(core, { projectRoot, loopId: loop.id, stageKey: sig.stageKey, kind: "loop_edited", payload: sig.payload });
          }
        } catch { /* fail-open */ }
      }
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "The Loop file could not be saved.");
    } finally { setSaving(false); }
  };

  if (!projectRoot) return <div className="loop-native-empty"><p>Open a project to use Loop.</p></div>;
  if (openError) return <div className="loop-native-empty"><StatusBanner severity="error" message={openError} /></div>;
  if (!load) return <div className="loop-native-empty" role="status"><p>Loading loops…</p></div>;
  if (load.kind === "missing") {
    const create = async () => {
      setSaving(true);
      try {
        const env = await detectTestCommand(fs);
        const store = initialProjectStore(env.command, loopDefaults, env.setup ?? null);
        const r = await saveLoops(fs, store, null);
        setLoad({ kind: "ok", store, hash: r.hash });
        setSelectedLoopId(store.loops[0].id);
        setSelectedStageId(store.loops[0].config.stages[0]?.id ?? null);
        setNotice("Created the default loops from this project's detected test command.");
      } catch (e) {
        setNotice(e instanceof Error ? e.message : "The default loops could not be created.");
      } finally { setSaving(false); }
    };
    return <div className="loop-native-empty"><h1>No loops yet</h1><p>Create starter loops for this project.</p><button type="button" className="loop-btn loop-btn-primary" disabled={saving} onClick={() => void create()}>{saving ? "Creating…" : "Create starter loops"}</button>{notice ? <p className="loop-native-hint">{notice}</p> : null}</div>;
  }
  if (load.kind === "corrupt") return <div className="loop-native-empty"><StatusBanner severity="error" message={load.message} /><p className="loop-native-hint">The file was not overwritten. Recover or remove it in the Mac app.</p></div>;
  if (!store || !loop) return <div className="loop-native-empty"><p>This project has no loops yet.</p></div>;

  const canEditSteps = loop.defaultKey === null && !isFactoryLoop(loop);
  const stageIndex = stage ? loop.config.stages.findIndex((s) => s.id === stage.id) : -1;
  const structure = checkLoopStructure(loop, { testCommand, isFactory: isFactoryLoop(loop), commandPending: !testCommandChecked });
  const enabledGates = loop.config.stages.filter((s) => s.enabled && s.severity === "blocking");
  const oneItemLoop = loop !== null && !isFactoryLoop(loop) && loop.config.workMode === "one";
  const needsTask = oneItemLoop && !(runCommands[loop.id] ?? "").trim();
  const pastFactory = runRecord ? decodeFactoryFields(runRecord) : null;
  // The page's own run (a Factory run or one stage) or a loop run in the manager.
  const busy = runningStage || managedActive !== null;
  const loopHasManaged = managedRuns.some((r) => loopIdOfRun(r) === loop.id);
  const pausedNow = managedActive ? managedActive.pauseRequested === true : paused;
  return (
    <div className="loop-native" data-active={active}>
      <aside className="loop-pane loop-loops" aria-label="Loops">
        <div className="loop-pane-head"><span>Loops</span><select className="loop-add-stage" aria-label="New loop or template" value="" onChange={(e) => { const t = [...BUILT_IN_TEMPLATES, ...customTemplates].find((x) => x.id === e.target.value); if (t) addLoopFromTemplate(t); }}>
          <option value="">＋ New loop…</option>
          <optgroup label="Built-in">{BUILT_IN_TEMPLATES.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</optgroup>
          {customTemplates.length > 0 ? <optgroup label="My templates">{customTemplates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</optgroup> : null}
        </select></div>
        <div className="loop-actions">
          <button type="button" className="loop-btn" disabled={loop.isPrimary} onClick={setPrimary}>★ Primary</button>
          <button type="button" className="loop-btn" onClick={duplicateLoop}>Duplicate</button>
          <button type="button" className="loop-btn" onClick={() => { setTemplateError(null); setGeneratePanel((v) => !v); }}>Generate loop</button>
          {loop.defaultKey === null ? <button type="button" className="loop-btn" onClick={() => { setTemplateError(null); setTemplatePanel(templatePanel === "save" ? null : "save"); }}>Save as my template</button> : null}
          {customTemplates.length > 0 ? <button type="button" className="loop-btn" onClick={() => { setTemplateError(null); setTemplatePanel(templatePanel === "manage" ? null : "manage"); }}>Manage my templates</button> : null}
          {templatesUnreadable ? <button type="button" className="loop-btn" title="Saved templates could not be read, so saving and deleting are refused" onClick={() => setAsk({ key: "reset-templates", label: "Reset custom templates", text: "Reset custom templates? The stored recipes are kept as a backup in this app's storage, and the list starts empty." })}>Reset custom templates</button> : null}
          {loop.defaultKey === null && store.loops.length > 1 ? <button type="button" className="loop-btn" onClick={() => setAsk({ key: `loop:${loop.id}`, label: "Delete loop", text: `Delete “${loop.name}”? Its stages stay in loop.json but the loop disappears from this project.` })}>Delete</button> : null}
        </div>
        {ask?.key === `loop:${loop.id}` ? <ConfirmBar ask={ask} run={deleteLoop} onDone={() => setAsk(null)} /> : null}
        {ask?.key === "reset-templates" ? <ConfirmBar ask={ask} run={resetTemplates} onDone={() => setAsk(null)} /> : null}
        {generatePanel ? <GenerateLoopPanel testCommand={testCommand} onApply={applyGeneratedLoop} onClose={() => setGeneratePanel(false)} /> : null}
        {templatePanel === "save" && loop.defaultKey === null ? <SaveTemplatePanel key={loop.id} initialName={loop.name} error={templateError} onSave={saveTemplate} onCancel={() => setTemplatePanel(null)} /> : null}
        {templatePanel === "manage" ? <div className="loop-confirm" role="region" aria-label="My templates">
          {customTemplates.length === 0 ? <p className="loop-native-hint">No saved templates.</p> : <ul className="loop-list">{customTemplates.map((t) => <li key={t.id}><div className="loop-inline"><span className="loop-row-name" title={t.summary}>{t.name}</span><span className="loop-spacer" /><button type="button" className="loop-btn" onClick={() => setAsk({ key: `tpl:${t.id}`, label: "Delete template", text: `Delete the template “${t.name}”? Loops already made from it are not changed.` })}>Delete</button></div>{ask?.key === `tpl:${t.id}` ? <ConfirmBar ask={ask} run={() => removeTemplate(t.id)} onDone={() => setAsk(null)} /> : null}</li>)}</ul>}
          {templateError ? <p className="loop-warn" role="alert">{templateError}</p> : null}
          <button type="button" className="loop-btn" onClick={() => setTemplatePanel(null)}>Close</button>
        </div> : null}
        <ul className="loop-list">
          {store.loops.map((l) => (
            <li key={l.id}>
              <button type="button" className="loop-row" data-on={l.id === loop.id || undefined} onClick={() => selectLoop(l)}>
                <span className="loop-row-name">{l.name}</span>
                <span className="loop-row-icons">{improveCounts[l.id] ? <span className="loop-row-badge" title="Suggestions to review">{improveCounts[l.id]}</span> : null}{l.isPrimary ? <span title="Primary">★</span> : null}{l.defaultKey !== null ? <span className="loop-lock" title="Built-in loop: it can't be deleted">{LOCK_ICON}</span> : null}</span>
              </button>
            </li>
          ))}
        </ul>
        <section className="loop-recent" aria-label="Recent runs">
          <h3>Recent runs</h3>
          {runs.length === 0 ? <p className="loop-native-hint">No runs yet.</p> : <ul>{runs.slice(0, 6).map((r) => <li key={r.id}><button type="button" className="loop-run-link" onClick={() => void openRun(r)}><span>{r.loopName}</span><span className="loop-native-hint">{r.statusCode} · {Math.round(r.durationSeconds)}s</span></button></li>)}</ul>}
        </section>
        <div className="loop-pane-foot"><span className="loop-native-hint">{dirty ? "Unsaved changes" : "Saved to system/loop.json"}</span></div>
      </aside>

      <aside className="loop-pane loop-stages" aria-label="Stages">
        <div className="loop-pane-head"><span>Process</span><span className="loop-pane-sub">{loop.name}</span></div>
        <div className="loop-actions">
          <button type="button" className="loop-btn" onClick={() => void runSelectedStage()}  disabled={!stage || dirty || runningStage || managedActive !== null || managedQueued.some((r) => loopIdOfRun(r) === loop.id) || !isNativeRunnable(stage) || (stage.kind === "shellCommand" && !stage.command) || (stage.kind === "skill" && !stage.skillId)}>Run stage</button>
          {canEditSteps ? <>
            <button type="button" className="loop-btn" disabled={!testCommandChecked} title={testCommandChecked ? undefined : "Looking for the project's test command"} onClick={() => { setPicking(true); setTab("steps"); }}>Add process</button>
            <button type="button" className="loop-btn" aria-label="Move step up" disabled={!stage || stageIndex <= 0} onClick={() => stage && replaceLoop((l) => moveStage(l, stage.id, -1))}>Move up</button>
            <button type="button" className="loop-btn" aria-label="Move step down" disabled={!stage || stageIndex >= loop.config.stages.length - 1} onClick={() => stage && replaceLoop((l) => moveStage(l, stage.id, 1))}>Move down</button>
            <button type="button" className="loop-btn" disabled={!stage} onClick={() => stage && setAsk({ key: `step:${stage.id}`, label: "Remove step", text: `Remove “${stage.name}” from this loop?` })}>Remove</button>
          </> : null}
        </div>
        {stage && ask?.key === `step:${stage.id}` ? <ConfirmBar ask={ask} run={() => { const next = selectionAfterRemove(loop, stage.id); replaceLoop((l) => removeStage(l, stage.id)); setSelectedStageId(next); }} onDone={() => setAsk(null)} /> : null}
        <ul className="loop-list loop-steps">
          {loop.config.stages.map((s, i) => (
            <li key={s.id} className="loop-step" data-enabled={s.enabled || undefined}>
              <button type="button" className="loop-stage-row" data-on={s.id === stage?.id || undefined} onClick={() => openStep(s.id)} aria-label={`Step ${i + 1}: ${s.name}${s.enabled ? "" : " (off)"}`}>
                <span className="loop-step-num" aria-hidden="true">{i + 1}</span>
                <span className="loop-step-text"><span className="loop-stage-name">{s.name}</span><span className="loop-step-kind">{s.enabled ? stageKindLabel[s.kind] ?? s.kind : "Off"}</span></span>
                {s.isDefault ? <span className="loop-lock" title="Default stage">🔒</span> : null}
              </button>
            </li>
          ))}
          {loop.config.stages.length === 0 ? <li className="loop-empty-row">No stages yet.</li> : null}
        </ul>
      </aside>

      <main className="loop-run" aria-label="Run">
        <header className="loop-run-head">
          <div className="loop-head-row">
            <div className="loop-head-text">
              <div className="loop-head-title">
                <h1>{loop.name || "Untitled loop"}</h1>
                <span className="loop-chip">{loop.defaultKey !== null ? "Built-in" : "Custom"}</span>
                {loop.isPrimary ? <span className="loop-chip" data-tone="accent">Primary</span> : null}
                {isCheckOnlyLoop(loop) ? <span className="loop-chip" title={CHECK_ONLY_REASON}>Check only</span> : null}
                <span className="loop-chip" data-tone="accent" title="Generated and validated by loop-kit">loop-kit</span>
              </div>
              <p className="loop-head-desc">{loop.goal ?? "No description yet. Add one in Overview."}</p>
            </div>
            <div className="loop-actionbar">{queued > 0 && loop && managedQueued.some((r) => loopIdOfRun(r) === loop.id) ? <button type="button" className="loop-btn" onClick={leaveQueue}>Leave queue</button> : null}{queued > 0 ? <button type="button" className="loop-btn" onClick={clearQueued}>Clear queue</button> : null}{loopRunning || managedActive ? <button type="button" className="loop-btn" title={pausedNow ? "Continue with the next stage" : "Hold the loop once the current stage finishes"} onClick={() => (pausedNow ? resumeRun() : pauseRun())}>{pausedNow ? "Resume" : "Pause"}</button> : null}{busy || starting || queued > 0 ? <button type="button" className="loop-btn" onClick={stopRun}>■ Stop</button> : null}{dirty ? <button type="button" className="loop-btn loop-save-btn" data-dirty="true" disabled={saving} title="Save the Loop changes" onClick={() => void save()}>{saving ? "Saving…" : "● Save changes"}</button> : null}<button type="button" className="loop-btn loop-btn-primary loop-run-btn" disabled={dirty || needsTask || loopHasManaged} title={dirty ? "Save the Loop first" : needsTask ? "Type what this run should do first" : loopHasManaged ? "This loop already has a run in progress or queued" : busy ? "Queue this loop behind the running one" : "Run the loop"} onClick={() => runLoop()}>{loopHasManaged ? (managedActive && loopIdOfRun(managedActive) === loop.id ? "Running…" : "Queued") : busy ? "▶ Queue" : "▶ Run"}</button></div>
          </div>
          {needsTask && tab !== "input" ? <button type="button" className="loop-link" onClick={() => setTab("input")}>Name this run's item in Input before ▶ Run →</button> : null}
          <div className="loop-tabs" role="tablist" aria-label="Loop sections">
            {LOOP_TABS.map((t) => <button key={t.id} type="button" role="tab" id={`loop-tab-${t.id}`} aria-selected={tab === t.id} className="loop-tab" onClick={() => setTab(t.id)}>{t.label}{t.id === "steps" ? <span className="loop-tab-count" data-tone={structure.errors.length > 0 && loop.defaultKey === null ? "danger" : undefined} title={structure.errors.length > 0 && loop.defaultKey === null ? `${structure.errors.length} structure problem${structure.errors.length === 1 ? "" : "s"}` : undefined}>{structure.errors.length > 0 && loop.defaultKey === null ? structure.errors.length : loop.config.stages.length}</span> : null}{t.id === "improvements" && improveCounts[loop.id] ? <span className="loop-row-badge" title="Suggestions to review">{improveCounts[loop.id]}</span> : null}</button>)}
          </div>
        </header>
        {removedNotice && projectRoot ? <StatusBanner severity="info" message={SCHEDULE_REMOVED_TEXT} onDismiss={() => { dismissScheduleRemovedNotice(browserStorage(), projectRoot); setRemovedNotice(false); }} /> : null}
        {notice ? <StatusBanner severity={notice.startsWith("Loop configuration saved") || notice.startsWith("Added and saved") ? "info" : "warning"} message={notice} onDismiss={() => setNotice(null)} /> : null}
        {shipRun ? <ShipPanel key={shipRun.info.runId} info={shipRun.info} initialDiff={shipRun.diff} item={shipRun.item} passed={shipRun.passed} reviewedPatchId={shipRun.reviewedPatchId ?? shipRun.diff?.patchId ?? null} requestProvider={shipRun.requestProvider ?? null} processName={shipRun.processName} branchDiscard={shipRun.branchDiscard} mergedMr={shipRun.mergedMr ?? null} stepReviewNote={shipRun.stepReviewNote} fs={fs} runPrefix={repoPrefixFor(projectRoot, shipRun.info.worktree)} onShipped={(r) => { setRunLog((l) => [...l, `shipped: ${r.url}`]); void setRunRecordShip(fs, shipRun.entry, r).catch(() => false).then((ok) => { if (!ok) setNotice("Shipped, but the run record could not be updated."); }); }} onDiscarded={() => { setShipRun(null); setNotice("The run's worktree and branch were removed."); }} onClose={() => setShipRun(null)} /> : null}
        {pickerLoop ? <FactoryPicker fs={fs} projectRoot={projectRoot} workRoot={workRoot} onCancel={() => setPickerLoop(null)} onStart={(item, repoRel) => { const picked = pickerLoop; setPickerLoop(null); if (!picked) return; const current = store?.loops.find((l) => l.id === picked.id) ?? null; const refusal = factoryStartRefusal({ running: runningRef.current || managedActive !== null, starting: startingRef.current || startGateRef.current.held, dirty, loopExists: current !== null }); if (refusal || current === null) { setNotice(refusal ?? "That Factory loop no longer exists."); return; } void executeLoop(current, { repoRel, task: taskMarkdown(item), item }); }} /> : null}

        {tab === "overview" ? <div role="tabpanel" id="loop-panel-overview" aria-labelledby="loop-tab-overview">
          <section className="loop-card" aria-label="Description">
            <h2>Description</h2>
            <label className="loop-field"><span>Name</span><input value={loop.name} onChange={(e) => patchLoop((l) => { l.name = e.target.value; })} /></label>
            <label className="loop-field"><span>Goal: what this loop is for</span><textarea rows={2} value={loop.goal ?? ""} onChange={(e) => patchLoop((l) => { l.goal = e.target.value || null; })} /></label>
            <label className="loop-field"><span>Done when: the observable condition that means done</span><textarea rows={2} value={loop.acceptanceCriteria ?? ""} placeholder="Optional; included in repair/skill prompts." onChange={(e) => patchLoop((l) => { l.acceptanceCriteria = e.target.value || null; })} /></label>
          </section>
          <section className="loop-card" aria-label="How it runs">
            <h2>How it runs</h2>
            <div className="loop-gates">
              <h3>{enabledGates.length} gating check{plural(enabledGates.length)}.</h3>
              <p className="loop-native-hint">Every iteration re-runs all steps from the top until each gating check passes. Pick a step to edit it.</p>
              <ol>{loop.config.stages.filter((s) => s.enabled).map((s, i) => <li key={s.id}><button type="button" className="loop-gate-row" onClick={() => openStep(s.id)}><span>{i + 1}</span> {s.name} <code>{s.severity === "blocking" ? "verify" : "advisory"}</code> <code>{stageCheck(s)}</code></button></li>)}</ol>
            </div>
            <dl className="loop-meta">
              <dt>Runs in</dt><dd>{loopRunsInWorktree(loop, isFactoryLoop(loop)) ? `its own worktree and branch (loop/${loopBranchSlug(loop.name, loop.id)}), kept between runs: every run continues on that branch and its commits go to one draft merge request, which opens automatically after a passed run. Your working tree is not touched.` : workRoot ?? projectRoot}</dd>
              <dt>Project root</dt><dd>{projectRoot}</dd>
              <dt>Working on</dt><dd>{loopUsesInputPath(loop) ? loop.inputPath || "whole repository" : "whole repository"}{loop.scopeGlobs.length ? ` · scope ${loop.scopeGlobs.join(", ")}` : ""}</dd>
              <dt>Bounded by</dt><dd>{loop.config.maxIterations} iterations (rounds) · {loop.config.wallClockBudgetSeconds ? `${Math.round(loop.config.wallClockBudgetSeconds / 60)} min time limit` : "no time limit"} · stop after {loop.config.consecutiveFailureStop} non-improving · {loop.config.maxRepairsPerStage} repairs/stage</dd>
            </dl>
          </section>
          <section className="loop-card" aria-label="Environment">
            <h2>Environment</h2>
            <p><span className="loop-ready" aria-hidden="true">●</span> {testCommand ? "Ready to run" : "No test command detected"}</p>
            <p>Recommended test command: <code>{testCommand ?? "none"}</code></p>
            <p className="loop-native-hint">{envReason} Nothing is installed or changed.</p>
            {envVersions ? <p className="loop-native-hint">Python: {envVersions.python ?? "not found"} · Node: {envVersions.node ?? "not found"} · Git: {envVersions.git ?? "not found"}</p> : null}
            <div className="loop-inline"><button type="button" className="loop-btn" disabled={checkingEnv} onClick={() => void checkEnvironment()}>{checkingEnv ? "Checking…" : "Check again"}</button><button type="button" className="loop-btn" disabled={checkingEnv} onClick={() => void checkToolchain()}>{checkingEnv ? "Checking…" : "Check Python environment…"}</button></div>
          </section>
        </div> : null}

        {tab === "input" ? <div role="tabpanel" id="loop-panel-input" aria-labelledby="loop-tab-input">
          <section className="loop-card" aria-label="Input">
            <h2>Input</h2>
            <p className="loop-card-lead">What each run works on.</p>
            <h3 className="loop-subhead">Work</h3>
            {isFactoryLoop(loop) ? <p className="loop-native-hint">One work item per run. ▶ Run opens the picker: a board issue, a ticket or a task you type.</p> : <>
              <label className="loop-field"><span>Each run works on</span><select value={loop.config.workMode === "one" ? "one" : "all"} onChange={(e) => patchLoop((l) => { if (e.target.value === "one") l.config.workMode = "one"; else delete l.config.workMode; })}><option value="all">Everything it finds</option><option value="one">One item I name</option></select></label>
              {oneItemLoop ? <div className="loop-run-command"><label className="loop-field"><span>What should this run do?</span><input value={runCommands[loop.id] ?? ""} maxLength={RUN_COMMAND_MAX} placeholder="One item, one line" onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !isImeKey(e) && !(dirty || needsTask || loopHasManaged)) runLoop(); }} onChange={(e) => { const v = e.target.value.replace(/\s+/g, " ").slice(0, RUN_COMMAND_MAX); setRunCommands((c) => ({ ...c, [loop.id]: v })); }} /></label><p className={needsTask ? "loop-warn" : "loop-native-hint"}>{needsTask ? "Required: ▶ Run starts once you name the item." : "Used for the next run only; it is not saved."}</p></div> : null}
            </>}
            <h3 className="loop-subhead">Folder</h3>
            {loopUsesInputPath(loop) ? (
              <div className="loop-field">
                <span>Input path: the folder to work on</span>
                <div className="loop-inline">
                  <input aria-label="Input path" value={inputDraft?.loopId === loop.id ? inputDraft.text : loop.inputPath} placeholder="(whole repository)" onChange={(e) => {
                    const text = e.target.value;
                    const r = normalizeInputPath(text);
                    if ("error" in r) { setInputDraft({ loopId: loop.id, text, error: r.error }); return; }
                    setInputDraft({ loopId: loop.id, text, error: null });
                    patchLoop((l) => { l.inputPath = r.path; });
                  }} />
                  {/* The native folder picker shows this Mac's dialog, so in ssh mode only the typed path is offered. */}
                  {serverFiles ? null : <button type="button" className="loop-btn" title="Choose the folder to work on" onClick={() => { void (async () => {
                    const r = await pickInputPath(workRoot ?? projectRoot, "Choose the folder to work on");
                    if (!r) return;
                    if ("error" in r) { setInputDraft({ loopId: loop.id, text: '', error: r.error }); return; }
                    setInputDraft({ loopId: loop.id, text: r.path, error: null });
                    patchLoop((l) => { l.inputPath = r.path; });
                  })(); }}>+</button>}
                </div>
                <span className="loop-native-hint">{serverFiles ? "Type a repository-relative path. Empty means the whole repository." : "Choose a folder, or type a repository-relative path. Empty means the whole repository."}</span>
                {inputDraft?.loopId === loop.id && inputDraft.error ? <span className="loop-warn">{inputDraft.error}</span> : null}
              </div>
            ) : <p className="loop-native-hint">The whole repository. This loop's steps do not take an input folder; each skill step names its own input in Steps.</p>}
            <h3 className="loop-subhead">Scope</h3>
            <label className="loop-field"><span>Scope globs (comma separated)</span><input value={loop.scopeGlobs.join(", ")} placeholder="src/**, tests/**" onChange={(e) => patchLoop((l) => { l.scopeGlobs = e.target.value.split(",").map((x) => x.trim()).filter(Boolean); })} /></label>
            <p className="loop-native-hint">An edit outside these paths is handled by the protected path policy (Settings → Safety). Empty means no limit.</p>
            {loop.config.protectedPathPolicy === "off" && loop.scopeGlobs.length > 0 ? <p className="loop-warn">Not enforced: the protected path policy is Off, which disables the scope check too.</p> : null}
            {hasRegressionStage ? <>
              <h3 className="loop-subhead">Regression files</h3>
              <p className="loop-native-hint">The Regression step re-checks these files on every run. Counts come from the project folder, not the last run's worktree.</p>
              {regressionCounts ? <p className="loop-native-hint">{regressionCounts.checks} regression check{plural(regressionCounts.checks)} · {regressionCounts.faults} fixed fault{plural(regressionCounts.faults)}</p> : null}
              {regressionChecks === null ? <p className="loop-native-hint" role="status">Reading the regression folder...</p> : regressionChecks.length === 0 ? <p className="loop-native-hint">No regression checks yet. Add one in Settings → Self-improvement.</p> : (
                <ul className="loop-regression-files" aria-label="Regression files">
                  {regressionChecks.map((c) => (
                    <li key={c.path}>
                      <button type="button" className="loop-link" onClick={() => revealRel(c.path)}>{c.title}</button>
                      <span className="loop-native-hint"><code>{c.path}</code></span>
                      <span className="loop-pre">{c.verify}</span>
                    </li>
                  ))}
                </ul>
              )}
              <div className="loop-inline">
                <button type="button" className="loop-btn" onClick={() => revealRel(REGRESSIONS_DIR)}>Reveal regression folder</button>
                {regressionCounts && regressionCounts.faults > 0 ? faultRoots.map((r) => <button key={r} type="button" className="loop-btn" onClick={() => revealRel(r)}>{faultRoots.length > 1 ? `Reveal ${r}` : "Reveal fault folder"}</button>) : null}
              </div>
            </> : null}
          </section>
        </div> : null}

        {tab === "steps" ? <div role="tabpanel" id="loop-panel-steps" aria-labelledby="loop-tab-steps">
          {isFactoryLoop(loop) ? <p className="loop-native-hint" role="note">The Factory's steps come from system/factory-template.json (Factory → Process). Edits here are replaced at the next Factory run.</p> : null}
          {loop.defaultKey !== null && !isFactoryLoop(loop) ? <p className="loop-native-hint" role="note">Built-in loop: Duplicate it to change its steps.</p> : null}
          {isFactoryLoop(loop) ? null : <StructurePanel structure={structure} onFix={canEditSteps && testCommandChecked ? (issue: Issue) => { if (issue.fix) replaceLoop(issue.fix.apply); } : null} enforced={loop.defaultKey === null} />}
          {picking && canEditSteps ? <ProcessPicker onPick={addProcess} onCancel={() => setPicking(false)} /> : null}
          {stage ? picking && canEditSteps ? null : <StepEditor loop={loop} stage={stage} skills={skillChoices} testCommand={testCommand} onSelect={setSelectedStageId} onNotice={setNotice}
            patchStage={(fn) => patchLoop((l) => { const s = l.config.stages.find((x) => x.id === stage.id); if (s) fn(s); })} /> : <section className="loop-card"><p className="loop-native-hint">This loop has no steps yet.</p></section>}
        </div> : null}

        {tab === "settings" ? <div role="tabpanel" id="loop-panel-settings" aria-labelledby="loop-tab-settings">
          <section className="loop-card" aria-label="Run size">
            <h2>Run size</h2>
            <div className="loop-grid">
              {!isFactoryLoop(loop) && loop.config.workMode !== "one" && loopRunsInWorktree(loop, false) ? stepDriverOf(loop) !== null ? <label className="loop-field"><span>Steps per run (1–50)</span><input type="number" min={1} max={50} title="One step is one small change, verified and rolled back if it fails. The time budget and cost ceiling still end the run early; the plan continues next run." value={stepDriverOf(loop) === "test" ? stepLimitOf(loop.config) : (loop.config.refactorBatchesPerRun ?? 3)} onChange={(e) => patchLoop((l) => { const n = Math.min(50, Math.max(1, Math.floor(Number(e.target.value)) || 1)); if (stepDriverOf(l) === "test") l.config.maxPassesPerRun = n; else l.config.refactorBatchesPerRun = n; })} /></label> : <label className="loop-field"><span>Passes per run (1–10)</span><input type="number" min={1} max={10} title="The loop repeats its steps until a pass changes nothing, up to this many passes. Time budget and cost ceiling still apply." value={maxPassesOf(loop.config)} onChange={(e) => patchLoop((l) => { l.config.maxPassesPerRun = Math.min(10, Math.max(1, Math.floor(Number(e.target.value)) || 1)); })} /></label> : null}
              <label className="loop-field"><span>Max iterations (rounds, {MIN_ITERATIONS}–{MAX_ITERATIONS})</span><input type="number" min={MIN_ITERATIONS} max={MAX_ITERATIONS} value={loop.config.maxIterations} onChange={(e) => patchLoop((l) => { l.config.maxIterations = clampIterations(Number(e.target.value) || MIN_ITERATIONS); })} /></label>
              <label className="loop-field"><span>Stop after non-improving</span><input type="number" min={1} max={10} value={loop.config.consecutiveFailureStop} onChange={(e) => patchLoop((l) => { l.config.consecutiveFailureStop = Math.max(1, Number(e.target.value) || 1); })} /></label>
              <label className="loop-field"><span>Repairs per stage</span><input type="number" min={1} max={10} value={loop.config.maxRepairsPerStage} onChange={(e) => patchLoop((l) => { l.config.maxRepairsPerStage = Math.max(1, Number(e.target.value) || 1); })} /></label>
            </div>
          </section>
          <section className="loop-card" aria-label="Limits">
            <h2>Limits</h2>
            <div className="loop-grid">
              <label className="loop-field"><span>Time budget (min)</span><input type="number" min={0} step={15} placeholder="none" title="Empty = no time limit" value={loop.config.wallClockBudgetSeconds === null ? "" : Math.round(loop.config.wallClockBudgetSeconds / 60)} onChange={(e) => patchLoop((l) => { l.config.wallClockBudgetSeconds = e.target.value === "" ? null : Math.max(0, Number(e.target.value)) * 60; })} /></label>
              <label className="loop-field"><span>Cost ceiling per run (USD)</span><input type="number" min={0} step={1} placeholder="no ceiling" value={loop.config.maxCostUsd ?? ""} onChange={(e) => patchLoop((l) => { const v = e.target.value.trim(); const n = Number(v); l.config.maxCostUsd = v === "" || !Number.isFinite(n) || n <= 0 ? null : Math.round(n * 100) / 100; })} /></label>
              <label className="loop-field"><span>Pause timeout (min)</span><input type="number" min={0} step={15} title="0 = no timeout" value={Math.round(loop.config.pauseTimeoutSeconds / 60)} onChange={(e) => patchLoop((l) => { l.config.pauseTimeoutSeconds = Math.max(0, Number(e.target.value) || 0) * 60; })} /></label>
              <label className="loop-field"><span>Pause between stages (seconds)</span><input type="number" min={0} max={60} step={1} value={loop.config.stageDelaySeconds} onChange={(e) => patchLoop((l) => { l.config.stageDelaySeconds = Math.min(60, Math.max(0, Math.round(Number(e.target.value) || 0))); })} /></label>
            </div>
            <p className="loop-native-hint">Empty time budget or cost ceiling means no limit. The pause between stages gives files, git and the core a moment to settle; 0 turns it off.</p>
          </section>
          <section className="loop-card" aria-label="Review and delivery">
            <h2>Review and delivery</h2>
            {/* A Factory loop's config is rebuilt from system/factory-template.json on every Board run (applyTemplate drops loop.json-only keys), so a control here would silently do nothing. */}
            {isFactoryLoop(loop) ? <p className="loop-native-hint">Set Final review on the Factory board.</p> : <label className="loop-field"><span>Final review</span><select value={loop.config.reviewMode === "human" ? "human" : "auto"} disabled={finalReviewUnavailableReason(loop) !== null && loop.config.reviewMode !== "human"} title={finalReviewUnavailableReason(loop) ?? undefined} onChange={(e) => patchLoop((l) => setReviewMode(l.config, e.target.value === "human" ? "human" : "auto"))}>{REVIEW_MODE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select></label>}
            <label className="loop-check"><input type="checkbox" checked={loopRunsInWorktree(loop, isFactoryLoop(loop))} disabled={isFactoryLoop(loop) || isCheckOnlyLoop(loop)} title={isCheckOnlyLoop(loop) ? CHECK_ONLY_REASON : undefined} onChange={(e) => patchLoop((l) => { l.config.alwaysUseWorktree = e.target.checked; })} /> Always run in an isolated worktree</label>
            <label className="loop-check"><input type="checkbox" disabled={isCheckOnlyLoop(loop) || !loopRunsInWorktree(loop, isFactoryLoop(loop))} checked={opensMergeRequest(loop)} title={isCheckOnlyLoop(loop) ? CHECK_ONLY_REASON : !loopRunsInWorktree(loop, isFactoryLoop(loop)) ? "This loop runs in your working tree, so it never opens a merge request." : undefined} onChange={(e) => patchLoop((l) => { l.config.openMergeRequest = e.target.checked; })} /> Open a draft merge request automatically after a passed run</label>
            {isCheckOnlyLoop(loop) ? <p className="loop-native-hint">{CHECK_ONLY_REASON}</p> : null}
            <label className="loop-check"><input type="checkbox" checked={loop.config.issueTrail === true} onChange={(e) => patchLoop((l) => { l.config.issueTrail = e.target.checked; })} /> Open an issue per run and comment each step on it</label>
            {loop.defaultKey === "issue-generation" ? <label className="loop-check"><input type="checkbox" checked={loop.config.issuePreview === true} onChange={(e) => patchLoop((l) => { l.config.issuePreview = e.target.checked; })} /> Preview the issue plan only; publish later with Plan → Issues</label> : null}
            {loop.defaultKey === "issue-generation" ? <label className="loop-field"><span>Issue repository</span><select value={loop.config.issueTarget ?? ""} onChange={(e) => patchLoop((l) => { l.config.issueTarget = e.target.value || undefined; })}><option value="">Project's active repository</option>{[...readRepoConfig().saved.github.map((r) => ({ provider: "github", repo: repoSlug(r.url) })), ...readRepoConfig().saved.gitlab.map((r) => ({ provider: "gitlab", repo: repoSlug(r.url) }))].filter((r) => r.repo).map((r) => <option key={`${r.provider}:${r.repo}`} value={`${r.provider}:${r.repo}`}>{r.provider}:{r.repo}</option>)}</select></label> : null}
            <label className="loop-check"><input type="checkbox" checked={loop.config.writeSummaryNote} onChange={(e) => patchLoop((l) => { l.config.writeSummaryNote = e.target.checked; })} /> Write a run-summary note into the Library</label>
          </section>
          <section className="loop-card" aria-label="Safety">
            <h2>Safety</h2>
            <label className="loop-field"><span>Protected path policy</span><select value={loop.config.protectedPathPolicy} onChange={(e) => patchLoop((l) => { l.config.protectedPathPolicy = e.target.value as "revert" | "stop" | "warn" | "off"; })}><option value="revert">Revert &amp; stop</option><option value="stop">Leave edits &amp; stop</option><option value="warn">Warn and continue</option><option value="off">Do not check</option></select></label>
            <p className={loop.config.protectedPathPolicy === "off" ? "loop-warn" : "loop-native-hint"}>{protectedPolicyCopy(loop.config.protectedPathPolicy)}</p>
            <label className="loop-field"><span>Extra protected globs (comma separated)</span><input value={loop.config.extraProtectedGlobs.join(", ")} onChange={(e) => patchLoop((l) => { l.config.extraProtectedGlobs = e.target.value.split(",").map((x) => x.trim()).filter(Boolean); })} /></label>
            <label className="loop-field"><span>Repair model (empty = app default)</span><input value={loop.config.repairModel ?? ""} placeholder="model id" onChange={(e) => patchLoop((l) => { l.config.repairModel = e.target.value || null; })} /></label>
            <p className="loop-native-hint">Not ported to the desktop yet: incident-triage execution, isolated worktrees for concurrent runs, and closed-window scheduling. A step that needs them is refused rather than faked.</p>
          </section>
        </div> : null}

        {tab === "output" ? <div role="tabpanel" id="loop-panel-output" aria-labelledby="loop-tab-output">
          <section className="loop-card" aria-label="Output">
            <h2>Output</h2>
            <dl className="loop-meta">
              <dt>Run journal</dt><dd><span>system/loop-runs/ · one JSON record per run, plus an index</span>{outputExists.journal ? <button type="button" className="loop-btn" onClick={() => revealRel("system/loop-runs")}>{revealText("Reveal")}</button> : <span className="loop-native-hint">not yet</span>}</dd>
              {hasRegressionStage ? <><dt>Regression files</dt><dd><span>{REGRESSIONS_DIR}/ · {regressionCounts?.checks ?? "…"} check(s), re-run on every Regression stage</span><button type="button" className="loop-btn" onClick={() => revealRel(REGRESSIONS_DIR)}>{revealText("Reveal")}</button></dd></> : null}
              {hasRegressionStage && regressionCounts && regressionCounts.faults > 0 ? <><dt>Fixed faults</dt><dd><span>{faultRoots.map((r) => `${r}/`).join(", ")} · {regressionCounts.faults} fixed fault(s)</span>{faultRoots.map((r) => <button key={r} type="button" className="loop-btn" onClick={() => revealRel(r)}>{revealText(faultRoots.length > 1 ? `Reveal ${r}` : "Reveal")}</button>)}</dd></> : null}
              <dt>Fault state (Self-Heal)</dt><dd><span>system/faults.csv · refreshed by Self-Heal</span>{outputExists.faults ? <button type="button" className="loop-btn" onClick={() => revealRel("system/faults.csv")}>{revealText("Reveal")}</button> : <span className="loop-native-hint">not yet</span>}</dd>
              <dt>Working tree</dt><dd><span>{workRoot ? "repair edits land here and stay; review with git before committing" : "not resolved yet"}</span>{workRoot ? <button type="button" className="loop-btn" onClick={() => revealRel(workRelative)}>{revealText("Reveal")}</button> : null}</dd>
              <dt>{hasRegressionStage ? "Regression reports" : "Run reports"}</dt><dd><span>{reportRoot}/ · run.md, plan and log per run; shown in Library, LLM DOC</span>{outputExists.regressionReports || !hasRegressionStage ? <button type="button" className="loop-btn" onClick={() => revealRel(reportRoot)}>{revealText("Reveal")}</button> : <span className="loop-native-hint">not yet</span>}</dd>
              <dt>Run log</dt><dd><span>live, in the panel to the right</span></dd>
              {loop.config.writeSummaryNote ? <><dt>Summary notes</dt><dd><span>llm-doc/loop/ · one readable note per run</span>{outputExists.summaries ? <button type="button" className="loop-btn" onClick={() => revealRel("llm-doc/loop")}>{revealText("Reveal")}</button> : <span className="loop-native-hint">none written yet</span>}</dd></> : null}
            </dl>
          </section>
        </div> : null}

        {/* Always mounted: it keeps the suggestion counts of the loop list and the tab badge current. */}
        <div role="tabpanel" id="loop-panel-improvements" aria-labelledby="loop-tab-improvements" hidden={tab !== "improvements"}>
          <section className="loop-card" aria-label="Review schedule">
            <h2>Review schedule</h2>
            <label className="loop-field"><span>Suggest improvements every N runs</span><input type="number" min={1} max={50} value={reviewEveryRunsOf(loop.config)} onChange={(e) => patchLoop((l) => { l.config.reviewEveryRuns = Math.min(50, Math.max(1, Math.floor(Number(e.target.value)) || 1)); })} /></label>
            <p className="loop-native-hint">Suggestions are only proposals: nothing changes until you accept one.</p>
          </section>
          <ImprovementsPanel fs={fs} core={core} projectRoot={projectRoot} loop={loop} load={{ store: load.store, hash: load.hash }} dirty={dirty}
            runningLoopIds={runningLoopIdsOf({ store: load.store, projectRoot, activeLoopId: activeLoopId ?? (runningStage || starting ? loop.id : null), liveRuns: liveRuns() })}
            isRunning={() => runningRef.current || startingRef.current || startGateRef.current.held || runningStageRef.current || managedActiveRef.current !== null}
            refreshKey={improveTick} onCounts={setImproveCounts} onNotice={setNotice}
            onApplied={(r) => { setLoad({ kind: "ok", store: r.store, hash: r.hash }); }} />
        </div>
      </main>

      <aside className="loop-log" aria-label="Run log">
        <div className="loop-pane-head"><span>Run log</span><span className="loop-spacer" />{selectedRun === null ? <><button type="button" className="loop-native-hint loop-clear" onClick={() => { const text = runLog.join("\n"); if (text) void navigator.clipboard?.writeText(text).then(() => setNotice("Run log copied.")).catch(() => setNotice("Could not copy the run log.")); }}>Copy</button><button type="button" className="loop-native-hint loop-clear" onClick={() => setRunLog([])}>Clear</button></> : null}</div>
        {selectedRun ? (
          <div className="loop-past-run loop-log-body" tabIndex={0} aria-label="Past run details">
            <div className="loop-inline"><h3>{selectedRun.loopName}</h3><span className="loop-spacer" />{runRecord ? <button type="button" className="loop-btn" onClick={() => revealRunRecord(selectedRun)}>{revealText("Reveal JSON")}</button> : null}<button type="button" className="loop-btn" onClick={closeRun}>Back</button></div>
            <p className="loop-native-hint">{selectedRun.statusCode} · {new Date(selectedRun.startedAt).toLocaleString()} · {selectedRun.iterationsUsed} iteration{plural(selectedRun.iterationsUsed)}</p>
            <p>{selectedRun.statusSummary}</p>
            {!runRecordLoaded ? <p className="loop-native-hint" role="status">Loading the run record…</p> : runRecord === null ? <p className="loop-native-hint">Could not load this run&apos;s record. It may have been removed or edited by hand.</p> : <>
              <p className="loop-native-hint">{budgetsLine(runRecord.config)}</p>
              {pastFactory?.workItem ? <p className="loop-native-hint">Work item: {pastFactory.workItem.title}{pastFactory.workItem.id ? ` (${pastFactory.workItem.source} ${pastFactory.workItem.id})` : ""}</p> : null}
              {pastFactory?.needsDecision ? <p className="loop-warn">{pastFactory.needsDecision}</p> : null}
              {pastFactory?.worktree ? <p className="loop-native-hint">Worktree branch <code>{pastFactory.worktree.branch}</code> · started from <code>{pastFactory.worktree.baseCommit.slice(0, 7)}</code></p> : null}
              {pastFactory?.diffSummary ? <p className="loop-native-hint">Diff: {pastFactory.diffSummary.files.length} file(s){pastFactory.diffSummary.truncated ? " (list cut)" : ""}{pastFactory.diffSummary.files.length ? ` · ${pastFactory.diffSummary.files.slice(0, 20).join(", ")}` : ""}</p> : null}
              {pastFactory?.ship ? <p className="loop-native-hint">Shipped to {pastFactory.ship.provider}{pastFactory.ship.reused ? " (updated)" : ""}: {pastFactory.ship.url}</p> : null}
              {!pastFactory?.ship && isRecord(runRecord.autoShip) && typeof runRecord.autoShip.blocked === "string" ? <p className="loop-warn">MR not opened: {displayText(runRecord.autoShip.blocked).slice(0, 300)}{pastFactory?.worktree ? ` The branch ${pastFactory.worktree.branch} is kept.` : ""}</p> : null}
              {pastFactory?.worktree ? <button type="button" className="loop-btn" onClick={() => void reopenWorktree(selectedRun, pastFactory)}>Review worktree…</button> : null}
              {Array.isArray(runRecord.changedPaths) && runRecord.changedPaths.length > 0 ? <p className="loop-native-hint">Changed: {runRecord.changedPaths.map(String).join(", ")}</p> : null}
              {typeof runRecord.summaryPath === "string" && runRecord.summaryPath ? <button type="button" className="loop-btn" onClick={() => shellBus.publish({ type: "open-file", path: runRecord.summaryPath as string })}>Open summary note</button> : null}
              {Array.isArray(runRecord.stages) && runRecord.stages.length > 0 ? (
                <ul>{runRecord.stages.map((st, i) => { const o = (st ?? {}) as Record<string, unknown>; const run = (o.run ?? {}) as Record<string, unknown>; const output = String(run.stdout ?? ""); return <li key={i}><details><summary>{String(o.stageName ?? "Stage")} · exit {String(run.exitCode ?? "?")} · {String(run.durationMs ?? "")} ms</summary>{output ? <pre className="loop-run-log">{output}</pre> : <p className="loop-native-hint">No captured output.</p>}</details></li>; })}</ul>
              ) : <p className="loop-native-hint">No stages executed.</p>}
              {Array.isArray(runRecord.iterations) && runRecord.iterations.length > 0 ? (
                <div className="loop-past-iterations">
                  {runRecord.iterations.map((it, i) => { const o = (it ?? {}) as Record<string, unknown>; const stages = Array.isArray(o.stages) ? o.stages : []; return <div key={i}><h4>Iteration {String(o.index ?? i + 1)}</h4>{stages.map((st, j) => { const x = (st ?? {}) as Record<string, unknown>; return <details key={j}><summary>{x.passed === true ? "✓" : "✗"} {String(x.stageName ?? "Stage")}{typeof x.score === "number" ? ` · ${x.score} failing` : ""}</summary><pre className="loop-run-log">{String(x.output ?? "")}</pre></details>; })}{o.repair ? <p className="loop-native-hint">repair {String((o.repair as Record<string, unknown>).ok) === "true" ? "completed" : "failed"}</p> : null}</div>; })}
                </div>
              ) : null}
            </>}
          </div>
        ) : runLog.length === 0 ? <p className="loop-native-hint">No runs yet.</p> : <pre ref={logRef} className="loop-run-log loop-log-body" tabIndex={0} aria-label="Run log output" onScroll={(e) => { const el = e.currentTarget; followLogRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24; }}>{runLog.join("\n")}</pre>}
      </aside>
    </div>
  );
}
