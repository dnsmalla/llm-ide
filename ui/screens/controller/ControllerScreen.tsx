// The Controller screen: the owner types a goal, presses Start once, then only watches the plan, the changes and the log.
// The run itself lives in controller/engine (the one-run holder); this screen reads its live state and past records.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from "react";
import { Button, ErrorText, Form, ImeGuard, StatusBanner, isImeKey } from "@llmide/ui-kit";
import { shellBus } from "../shell/bus";
import { ChatDockSlot } from "../shell/chat-dock";
import { DEFAULT_LIMITS, isLiveStatus, type ControllerRecord } from "./engine/record.ts";
import { MAX_GOAL_CHARS } from "./engine/plan.ts";
import {
  answerControllerMerge,
  controllerLive,
  controllerMergePending,
  pastControllerRuns,
  revertController,
  startController,
  stopController,
  subscribeController,
  subscribeControllerMerge,
} from "./engine/controller-host.ts";
import type { SectionProps } from "@llmide/screens/shell";
import { goalBriefOf, mergeApprovalLines, moneyText, pastOf, revertSummary, shownRecord, stepNav, stepOpensChat, stepWaitsForPerson, viewOf, type ControllerView, type StepRow } from "./view-model.ts";
import { chatRuntime } from "../chat/surface";
import { useChatState } from "../chat/hooks";
import { ApprovalsPanel } from "../chat/approvals";
import "../chat/chat.css";
import "../chat/approvals/approvals.css";
import "./controller.css";

const GOAL_LINE_MAX = 80;
const STEP_MARK: Record<StepRow["state"], string> = { pending: "○", running: "●", done: "✓", failed: "!", notRun: "–" };
const STEP_STATE_LABEL: Record<StepRow["state"], string> = {
  pending: "pending", running: "running", done: "done", failed: "failed", notRun: "not run",
};
const BUDGET_PRESETS: readonly { label: string; minutes: number; usd: number }[] = [
  { label: "Quick", minutes: 15, usd: 5 },
  { label: "Standard", minutes: 30, usd: 10 },
  { label: "Deep", minutes: 60, usd: 20 },
];

type Tone = "neutral" | "accent" | "success" | "warning" | "danger";

/** A number field's text as a limit: empty or not a number takes the default (clampLimits applies the range). */
function limitValue(text: string): number | undefined {
  return text.trim() === "" ? undefined : Number(text);
}

/** The goal's first line, cut for a list row. */
function goalLine(goal: string): string {
  const first = goal.split("\n")[0] ?? "";
  return first.length > GOAL_LINE_MAX ? `${first.slice(0, GOAL_LINE_MAX - 1)}…` : first;
}

function projectName(root: string | null): string {
  if (!root) return "No project";
  const parts = root.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? root;
}

function statusMeta(record: ControllerRecord, interrupted = false): { label: string; tone: Tone } {
  if (interrupted) return { label: "Interrupted", tone: "warning" };
  switch (record.status) {
    case "planning": return { label: "Planning", tone: "accent" };
    case "running": return { label: "Running", tone: "accent" };
    case "passed": return { label: "Completed", tone: "success" };
    case "failed": return { label: "Failed", tone: "danger" };
    case "refused": return { label: "Refused", tone: "warning" };
    case "nothing": return { label: "Nothing to run", tone: "neutral" };
    case "stopped": return { label: "Stopped", tone: "neutral" };
    case "limit": return { label: "Limit reached", tone: "warning" };
  }
}

function elapsed(record: ControllerRecord, live = false, now = new Date()): string {
  const start = new Date(record.startedAt).getTime();
  // An interrupted run never wrote its end; its last recorded change is the latest time it is known to have reached.
  const lastChange = record.changes[record.changes.length - 1]?.at;
  const end = record.endedAt
    ? new Date(record.endedAt).getTime()
    : live
      ? now.getTime()
      : new Date(lastChange ?? record.startedAt).getTime();
  const minutes = Math.max(0, Math.floor((end - start) / 60_000));
  if (minutes < 1) return "<1 min";
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function money(value: number): string {
  return moneyText(value);
}

function when(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function StatusPill({ label, tone }: { label: string; tone: Tone }): ReactNode {
  return <span className="ctl-pill" data-tone={tone}>{label}</span>;
}

/** An agent step's approvals and questions: the Chat is locked during a run, so they are answered here. */
function AgentApprovals({ chatId }: { chatId: string }): ReactNode {
  const rt = chatRuntime("chat");
  const state = useChatState(rt.controller, chatId);
  return <ApprovalsPanel noRules state={state} projectRoot={rt.root.current} decide={(req) => rt.controller.decide(chatId, req)} />;
}

/** A merge step's approval: what would be merged and the two answers. The run waits here (up to 15 minutes) and merges only on Merge. */
function MergeApprovalBlock(): ReactNode {
  const facts = useSyncExternalStore(subscribeControllerMerge, controllerMergePending);
  if (facts === null) return null;
  const line = mergeApprovalLines(facts);
  return (
    <div className="ctl-merge" role="group" aria-label="Approve this merge">
      <p className="ctl-merge-title">{line.title}</p>
      <p className="ctl-merge-line">{line.branches} · commit {line.commit} · {line.ci}</p>
      <p className="ctl-merge-line">{line.url}</p>
      <div className="ctl-merge-actions">
        <Button tone="primary" onClick={() => answerControllerMerge("merge")}>Merge</Button>
        <Button onClick={() => answerControllerMerge("decline")}>Don't merge</Button>
      </div>
    </div>
  );
}

export default function ControllerScreen({ projectRoot, active = true }: Pick<SectionProps, "projectRoot"> & Partial<Pick<SectionProps, "active">>): ReactNode {
  const live = useSyncExternalStore(subscribeController, controllerLive, controllerLive);
  const [goal, setGoal] = useState("");
  const [minutes, setMinutes] = useState(String(DEFAULT_LIMITS.minutes));
  const [usd, setUsd] = useState(String(DEFAULT_LIMITS.usd));
  const [formError, setFormError] = useState<string | null>(null);
  const [past, setPast] = useState<ControllerRecord[]>([]);
  const [picked, setPicked] = useState<ControllerRecord | null>(null);
  const [reverting, setReverting] = useState(false);
  const [revertLine, setRevertLine] = useState<{ text: string; failed: boolean } | null>(null);
  const [composeOpen, setComposeOpen] = useState(false);
  // The talk comes first (controller-intake); "Skip talk" goes straight to the goal box.
  const [talk, setTalk] = useState(true);
  const [brief, setBrief] = useState<string | null>(null);
  const onReply = useCallback((text: string) => setBrief(goalBriefOf(text, MAX_GOAL_CHARS)), []);
  const ime = useRef(new ImeGuard());
  const alive = useRef(false);
  const wasBusy = useRef(live.busy);

  const refreshPast = useCallback(() => {
    void pastControllerRuns().then((runs) => {
      if (alive.current) setPast(runs);
    });
  }, []);

  useEffect(() => {
    alive.current = true;
    refreshPast();
    return () => {
      alive.current = false;
    };
  }, [refreshPast]);

  useEffect(() => {
    if (wasBusy.current && !live.busy) refreshPast();
    wasBusy.current = live.busy;
    // An error from a start refused while a run was going must not outlive the form that showed it.
    setFormError(null);
  }, [live.busy, refreshPast]);

  const onStart = (): void => {
    if (goal.trim() === "" || !projectRoot) return;
    const reply = startController(goal, { minutes: limitValue(minutes), usd: limitValue(usd) });
    if (!reply.ok) {
      setFormError(reply.reason);
      return;
    }
    setFormError(null);
    setPicked(null);
    setRevertLine(null);
    setComposeOpen(false);
  };

  // The same goal and limits again, through the start the goal form uses. A refusal opens the form, where it is shown.
  const onRunAgain = (run: ControllerRecord): void => {
    const reply = startController(run.goal, run.limits);
    if (!reply.ok) {
      setFormError(reply.reason);
      setTalk(false);
      setComposeOpen(true);
      return;
    }
    setFormError(null);
    setPicked(null);
    setRevertLine(null);
    setComposeOpen(false);
  };

  const onRevert = async (run: ControllerRecord): Promise<void> => {
    setReverting(true);
    setRevertLine(null);
    const reply = await revertController(run.id);
    if (!alive.current) return;
    setReverting(false);
    if (!reply.ok) {
      setRevertLine({ text: reply.reason, failed: true });
      return;
    }
    setRevertLine({ text: revertSummary(reply.result), failed: false });
    // A live run's record is updated by the host; a picked past run is replaced here.
    setPicked((current) => (current !== null && current.id === reply.record.id ? reply.record : current));
    refreshPast();
  };

  // Enter in the goal starts the run (the field is multi-line, so Shift+Enter makes a new line). An IME commit or a held
  // key never starts it, as in the kit's Form.
  const onGoalKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.key !== "Enter" || e.shiftKey || e.repeat || ime.current.isIme(e) || isImeKey(e)) return;
    e.preventDefault();
    onStart();
  };

  const startNew = (): void => {
    setPicked(null);
    setRevertLine(null);
    setFormError(null);
    setComposeOpen(true);
    setTalk(true);
  };

  const takeBrief = (): void => {
    if (brief === null) return;
    setGoal(brief);
    setTalk(false);
  };

  const { record: shown, live: isLive, starting } = shownRecord(live, picked, projectRoot);
  const view: ControllerView | null = shown ? viewOf(shown, isLive, new Date()) : null;
  const composerVisible = projectRoot !== null && (composeOpen || (!shown && !starting));
  const pick = (run: ControllerRecord): void => {
    setPicked(run);
    setRevertLine(null);
    setComposeOpen(false);
  };

  return (
    <section className="ctl" aria-label="Controller">
      <header className="ctl-hero">
        <div className="ctl-hero-copy">
          <p className="ctl-eyebrow">Autonomous control</p>
          <h2>Controller</h2>
          <p className="ctl-sub">Set one goal. The Controller plans it, runs each step, and records every change.</p>
        </div>
        <div className="ctl-context" title={projectRoot ?? undefined}>
          <span>Project</span>
          <strong>{projectName(projectRoot)}</strong>
        </div>
      </header>

      {!projectRoot ? <NoProject /> : null}

      {projectRoot !== null && composerVisible && talk ? (
        <TalkPanel
          projectRoot={projectRoot}
          active={active}
          brief={brief}
          canCancel={shown !== null || starting}
          onReply={onReply}
          onUseBrief={takeBrief}
          onSkip={() => setTalk(false)}
          onCancel={() => setComposeOpen(false)}
        />
      ) : null}

      {composerVisible && !talk ? (
        <Composer
          goal={goal}
          minutes={minutes}
          usd={usd}
          error={formError}
          canCancel={shown !== null || starting}
          reverting={reverting}
          onGoal={setGoal}
          onMinutes={setMinutes}
          onUsd={setUsd}
          onStart={onStart}
          onCancel={() => setComposeOpen(false)}
          onTalk={() => setTalk(true)}
          onGoalKeyDown={onGoalKeyDown}
          ime={ime.current}
        />
      ) : null}

      {starting ? (
        <article className="ctl-run ctl-starting" aria-label="Run" role="status" aria-live="polite">
          <span className="ctl-spinner" aria-hidden="true" />
          <div>
            <StatusPill label="Starting" tone="accent" />
            <h3>Planning the goal</h3>
            <p className="ctl-run-note">The Controller is reading the project and building a plan. You can stop it at any time.</p>
          </div>
          <Button tone="danger" onClick={stopController}>Stop</Button>
        </article>
      ) : null}

      {!starting && view && shown ? (
        <RecordView
          record={shown}
          view={view}
          onStop={stopController}
          onNewRun={startNew}
          onRunAgain={() => onRunAgain(shown)}
          onRevert={() => void onRevert(shown)}
          reverting={reverting}
          revertLine={revertLine}
        />
      ) : null}

      {!live.busy ? (
        <PastRuns records={pastOf(past, projectRoot)} pickedId={picked?.id ?? null} onPick={pick} />
      ) : null}
    </section>
  );
}

function NoProject(): ReactNode {
  return (
    <div className="ctl-empty ctl-empty-project" role="status">
      <span className="ctl-empty-mark" aria-hidden="true">◇</span>
      <div>
        <h3>Open a project to use the Controller</h3>
        <p className="ctl-run-note">The Controller writes into the open project and keeps its run history there.</p>
      </div>
    </div>
  );
}

/** The talk before a run: a chat pinned to Assist Plan with the controller-intake skill (core API 178). It sits outside
 *  the Composer's form, so the chat's own Send can never submit the run. The goal brief it ends with fills the goal box. */
function TalkPanel(p: {
  projectRoot: string;
  active: boolean;
  brief: string | null;
  canCancel: boolean;
  onReply: (text: string) => void;
  onUseBrief: () => void;
  onSkip: () => void;
  onCancel: () => void;
}): ReactNode {
  return (
    <section className="ctl-talk-panel" aria-label="Talk it through">
      <div className="ctl-compose-head">
        <div>
          <p className="ctl-kicker">Talk first</p>
          <h3>What do you want?</h3>
          <p className="ctl-run-note">The agent looks in this project (or on the web), asks what it needs, and writes a goal brief when you are satisfied. It changes nothing. No brief after you agree? Use Skip talk and type the goal.</p>
        </div>
        <div className="ctl-talk-actions">
          <button type="button" className="ctl-quiet" onClick={p.onSkip}>Skip talk</button>
          {p.canCancel ? <button type="button" className="ctl-quiet" onClick={p.onCancel}>Cancel</button> : null}
        </div>
      </div>
      <div className="ctl-talk">
        <ChatDockSlot active={p.active} projectRoot={p.projectRoot} surface="controller" fixedMode="assist_plan" readOnly onReply={p.onReply} />
      </div>
      {/* Always mounted, so a screen reader announces the short line when a brief arrives, not the whole brief. */}
      <p className="ctl-run-note" role="status">{p.brief !== null ? "Goal brief ready. Check it, then use it as the goal." : ""}</p>
      {p.brief !== null ? (
        <div className="ctl-brief">
          <div>
            <p className="ctl-kicker">Goal brief</p>
            <pre className="ctl-brief-text">{p.brief}</pre>
          </div>
          <Button tone="primary" onClick={p.onUseBrief}>Use this goal</Button>
        </div>
      ) : null}
    </section>
  );
}

function Composer(p: {
  goal: string;
  minutes: string;
  usd: string;
  error: string | null;
  canCancel: boolean;
  reverting: boolean;
  onGoal: (value: string) => void;
  onMinutes: (value: string) => void;
  onUsd: (value: string) => void;
  onStart: () => void;
  onCancel: () => void;
  onGoalKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
  onTalk: () => void;
  ime: ImeGuard;
}): ReactNode {
  const ready = p.goal.trim() !== "" && !p.reverting;
  const preset = BUDGET_PRESETS.find((b) => Number(p.minutes) === b.minutes && Number(p.usd) === b.usd);
  return (
    <Form onSubmit={p.onStart} label="Start a controller run" className="ctl-compose">
      <div className="ctl-compose-main">
        <div className="ctl-compose-head">
          <div>
            <p className="ctl-kicker">The goal</p>
            <h3>What should change?</h3>
          </div>
          <div className="ctl-talk-actions">
            <button type="button" className="ctl-quiet" onClick={p.onTalk}>Talk it through</button>
            {p.canCancel ? <button type="button" className="ctl-quiet" onClick={p.onCancel}>Cancel</button> : null}
          </div>
        </div>
        <textarea
          className="ctl-textarea"
          rows={5}
          value={p.goal}
          maxLength={MAX_GOAL_CHARS}
          onChange={(e) => p.onGoal(e.target.value)}
          onKeyDown={p.onGoalKeyDown}
          onCompositionStart={p.ime.onCompositionStart}
          onCompositionEnd={p.ime.onCompositionEnd}
          placeholder="For example: Set the Loop schedule to 02:00 every day, then summarise what changed."
          aria-label="Goal"
        />
        <div className="ctl-compose-foot">
          <span className="ctl-key-hint"><kbd>⌘</kbd><kbd>↵</kbd> to start · <kbd>Shift</kbd><kbd>↵</kbd> for a new line</span>
          <span className="ctl-count">{p.goal.length.toLocaleString()} / {MAX_GOAL_CHARS.toLocaleString()}</span>
        </div>
        <ErrorText text={p.error} />
      </div>

      <aside className="ctl-guardrails">
        <div className="ctl-guardrails-head">
          <p className="ctl-kicker">Guardrails</p>
          <p className="ctl-run-note">The run stops at whichever limit is reached first.</p>
        </div>
        <div className="ctl-budget">
          <label className="ctl-budget-field">
            <span>Time</span>
            <span className="ctl-budget-input">
              <input type="number" min={1} max={1440} value={p.minutes} onChange={(e) => p.onMinutes(e.target.value)} aria-label="Minutes" />
              <em>min</em>
            </span>
          </label>
          <label className="ctl-budget-field">
            <span>Spend</span>
            <span className="ctl-budget-input">
              <em>$</em>
              <input type="number" min={0.5} max={500} step={0.5} value={p.usd} onChange={(e) => p.onUsd(e.target.value)} aria-label="USD" />
            </span>
          </label>
        </div>
        <div className="ctl-presets" role="group" aria-label="Budget presets">
          {BUDGET_PRESETS.map((b) => (
            <button
              key={b.label}
              type="button"
              className="ctl-preset"
              aria-pressed={preset?.label === b.label}
              onClick={() => { p.onMinutes(String(b.minutes)); p.onUsd(String(b.usd)); }}
            >
              <strong>{b.label}</strong>
              <span>{b.minutes} min · ${b.usd}</span>
            </button>
          ))}
        </div>
        <Button type="submit" tone="primary" disabled={!ready}>Start controller</Button>
        <p className="ctl-safe-note">Every change is recorded and can be reverted afterwards.</p>
      </aside>
    </Form>
  );
}

function RecordView({ record, view, onStop, onNewRun, onRunAgain, onRevert, reverting, revertLine }: {
  record: ControllerRecord;
  view: ControllerView;
  onStop: () => void;
  onNewRun: () => void;
  onRunAgain: () => void;
  onRevert: () => void;
  reverting: boolean;
  revertLine: { text: string; failed: boolean } | null;
}): ReactNode {
  const meta = statusMeta(record, view.interrupted);
  const total = view.steps.length;
  const done = view.steps.filter((s) => s.state === "done").length;
  const progress = total === 0 ? 0 : Math.round((done / total) * 100);
  return (
    <article className="ctl-run" aria-label="Run">
      <header className="ctl-run-head">
        <div className="ctl-run-title">
          <div className="ctl-run-kicker"><StatusPill label={meta.label} tone={meta.tone} /><span className="ctl-run-id">{record.id}</span></div>
          <h3>{view.goal}</h3>
          <p className="ctl-run-status" role="status" aria-live="polite">{view.statusLine}</p>
          <p className="ctl-run-note">{when(record.startedAt)} · {record.limits.minutes} min / {money(record.limits.usd)} guardrails</p>
        </div>
        <div className="ctl-run-actions">
          {view.canStop ? <Button tone="danger" onClick={onStop}>Stop run</Button> : <Button onClick={onNewRun}>New run</Button>}
          {!view.canStop && (record.status === "refused" || record.status === "nothing") ? (
            <Button tone="primary" onClick={onRunAgain}>Run again with this goal</Button>
          ) : null}
        </div>
      </header>

      <div className="ctl-metrics">
        <div><span>Status</span><strong>{meta.label}</strong></div>
        <div><span>Progress</span><strong>{done}<small> / {total} steps</small></strong></div>
        <div><span>Elapsed</span><strong>{elapsed(record, view.canStop)}</strong></div>
        <div><span>Spend</span><strong>{money(record.costUsd)}</strong></div>
      </div>
      <div className="ctl-progress" aria-label={`${done} of ${total} steps done`}>
        <span style={{ width: `${progress}%` }} />
      </div>
      {record.summary ? <p className="ctl-summary">{record.summary}</p> : null}
      {view.interrupted ? <p className="ctl-interrupted">This run stopped writing before it finished. The last recorded state is shown below.</p> : null}

      <details className="ctl-section ctl-plan" aria-label="Plan" open>
        <summary className="ctl-section-head">
          <h3>Plan</h3>
          <span className="ctl-section-count">{planCount(record, view.canStop)}</span>
        </summary>
        {record.plan === null ? (
          view.canStop
            ? <p className="ctl-empty-line">The planner has not returned a plan yet.</p>
            : <p className="ctl-empty-line">No plan.</p>
        ) : record.plan.steps.length === 0 ? (
          <>
            <p className="ctl-empty-line">No step fits this goal.</p>
            {record.plan.summary ? <p className="ctl-summary">{record.plan.summary}</p> : null}
          </>
        ) : (
          <ol className="ctl-steps">
            {view.steps.map((step) => (
              <li key={step.n} className="ctl-step" data-state={step.state}>
                <span className="ctl-mark" aria-label={STEP_STATE_LABEL[step.state]}>{STEP_MARK[step.state]}</span>
                <div className="ctl-step-body">
                  <div className="ctl-step-title">
                    <span className="ctl-step-label">{step.label}</span>
                    <span className="ctl-step-type">{step.type === "run" ? "run" : "data"}</span>
                  </div>
                  <p className="ctl-step-detail">{step.detail}</p>
                  {step.state === "running" && step.runId !== null && stepOpensChat(step.target) ? <AgentApprovals chatId={step.runId} /> : null}
                  {step.state === "running" && stepWaitsForPerson(step.target) ? <MergeApprovalBlock /> : null}
                </div>
                {step.runId !== null && (stepNav(step.target) !== null || stepOpensChat(step.target)) ? (
                  <button
                    type="button"
                    className="ctl-link"
                    title={stepOpensChat(step.target) ? "Open this step's chat" : step.target?.kind === "loop" ? "Open this loop" : "Open this run in Factory"}
                    onClick={() => {
                      // An agent step's run id is its chat's session id.
                      const chatId = step.runId;
                      if (chatId !== null && stepOpensChat(step.target)) {
                        chatRuntime("chat").ui.setActiveId(chatId);
                        shellBus.publish({ type: "goto-section", section: "chat" });
                        return;
                      }
                      const nav = stepNav(step.target);
                      if (nav) shellBus.publish({ type: "goto-section", ...nav });
                    }}
                  >
                    {stepOpensChat(step.target) ? "Open chat" : step.target?.kind === "loop" ? "Open loop" : "Open Factory"} <span aria-hidden="true">↗</span>
                  </button>
                ) : null}
              </li>
            ))}
          </ol>
        )}
      </details>

      {view.problems.length > 0 ? (
        <section className="ctl-section" aria-label="Problems">
          <div className="ctl-section-head"><h3>Problems</h3><span className="ctl-section-count">{view.problems.length}</span></div>
          <div className="ctl-problems">
            {view.problems.map((p, i) => (
              <div key={`${i}:${p.text}`} className="ctl-problem">
                <StatusBanner severity="error" message={p.text} />
                {p.loopId === null ? null : (
                  <button
                    type="button"
                    className="ctl-link"
                    title="Open this loop on the Loop page"
                    onClick={() => shellBus.publish({ type: "goto-section", section: "loop", anchor: `loop:${p.loopId}` })}
                  >
                    Open loop <span aria-hidden="true">↗</span>
                  </button>
                )}
              </div>
            ))}
          </div>
        </section>
      ) : null}

      <section className="ctl-section" aria-label="Changes">
        <div className="ctl-section-head">
          <h3>Changes</h3>
          {view.canRevert ? <button type="button" className="ctl-quiet" onClick={onRevert} disabled={reverting}>{reverting ? "Reverting…" : "Revert data"}</button> : null}
        </div>
        {view.canRevert ? <p className="ctl-run-note">Puts back the data only. Work a started run did on the code is not undone.</p> : null}
        {revertLine === null ? null : revertLine.failed
          ? <ErrorText text={revertLine.text} />
          : <p className="ctl-success-line" role="status">{revertLine.text}</p>}
        {view.changes.length === 0 ? <p className="ctl-empty-line">No data changes.</p> : (
          <ul className="ctl-changes">
            {view.changes.map((c, i) => (
              <li key={`${c.step}:${c.key}:${i}`}>
                <span className="ctl-step-chip">Step {c.step}</span>
                <code className="ctl-change-key">{c.key}</code>
                <span className="ctl-change-text">{c.text}</span>
                {c.reverted ? <span className="ctl-reverted">Reverted</span> : null}
              </li>
            ))}
          </ul>
        )}
      </section>

      <details className="ctl-log-box">
        <summary><span>Run log</span><span className="ctl-section-count">{view.log.length} lines</span></summary>
        {view.log.length === 0 ? <p className="ctl-empty-line">No log yet.</p> : <pre className="ctl-log">{view.log.join("\n")}</pre>}
      </details>
    </article>
  );
}

/** The Plan section's count: what the plan is, or that there is none yet. */
function planCount(record: ControllerRecord, live: boolean): string {
  if (record.plan === null) return live ? "Waiting for the planner" : "No plan";
  if (record.plan.steps.length === 0) return "No step fits this goal";
  return `${record.plan.steps.length} steps`;
}

function PastRuns({ records, pickedId, onPick }: { records: ControllerRecord[]; pickedId: string | null; onPick: (r: ControllerRecord) => void }): ReactNode {
  return (
    <section className="ctl-past" aria-label="Past runs">
      <div className="ctl-section-head">
        <h3>Recent runs</h3>
        <span className="ctl-section-count">{records.length}</span>
      </div>
      {records.length === 0 ? (
        <div className="ctl-empty ctl-empty-past">
          <span className="ctl-empty-mark" aria-hidden="true">◷</span>
          <div>
            <h3>No runs yet</h3>
            <p className="ctl-run-note">Start a goal above and its plan, changes and log will appear here.</p>
          </div>
        </div>
      ) : (
        <ul className="ctl-list">
          {records.map((r) => {
            const meta = statusMeta(r, isLiveStatus(r.status));
            return (
              <li key={r.id}>
                <button type="button" className="ctl-past-row" data-picked={pickedId === r.id || undefined} onClick={() => onPick(r)} aria-label={`Show run: ${goalLine(r.goal)}`}>
                  <span className="ctl-past-mark" data-tone={meta.tone} aria-hidden="true" />
                  <span className="ctl-past-copy">
                    <span className="ctl-past-goal" title={r.goal}>{goalLine(r.goal)}</span>
                    <span className="ctl-past-meta">{when(r.startedAt)} · {elapsed(r)} · {money(r.costUsd)}</span>
                  </span>
                  <span className="ctl-past-status">{meta.label}</span>
                  <span className="ctl-chevron" aria-hidden="true">›</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
