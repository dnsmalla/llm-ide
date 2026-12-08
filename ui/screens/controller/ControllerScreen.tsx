// The Controller screen: the owner types a goal, presses Start once, then only watches the plan, the changes and the log.
// The run itself lives in controller/engine (the one-run holder); this screen reads its live state and past records.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from "react";
import { Button, ErrorText, Field, Form, ImeGuard, StatusBanner, isImeKey } from "@llmide/ui-kit";
import { shellBus } from "../shell/bus";
import { DEFAULT_LIMITS, type ControllerRecord } from "./engine/record.ts";
import { MAX_GOAL_CHARS } from "./engine/plan.ts";
import {
  controllerLive,
  pastControllerRuns,
  revertController,
  startController,
  stopController,
  subscribeController,
} from "./engine/controller-host.ts";
import type { SectionProps } from "@llmide/screens/shell";
import { pastOf, revertSummary, shownRecord, viewOf, type ControllerView, type StepRow } from "./view-model.ts";
import "./controller.css";

const GOAL_LINE_MAX = 80;
const REVERT_NOTE = "Puts back the data only. Work a started run did on the code is not undone.";
const STEP_MARK: Record<StepRow["state"], string> = { pending: "○", running: "▶", done: "✓", failed: "✗", notRun: "–" };
const STEP_STATE_LABEL: Record<StepRow["state"], string> = {
  pending: "pending", running: "running", done: "done", failed: "failed", notRun: "not run",
};

/** A number field's text as a limit: empty or not a number takes the default (clampLimits applies the range). */
function limitValue(text: string): number | undefined {
  return text.trim() === "" ? undefined : Number(text);
}

/** The goal's first line, cut for a list row. */
function goalLine(goal: string): string {
  const first = goal.split("\n")[0] ?? "";
  return first.length > GOAL_LINE_MAX ? `${first.slice(0, GOAL_LINE_MAX - 1)}…` : first;
}

/** The shell section a step's run opens in: a Factory run on Factory's board, anything else in the Loop. */
function sectionForRun(kind: string | null): "loop" | "conflicts" {
  return kind === "factory" || kind === "factoryIssue" ? "conflicts" : "loop";
}

export default function ControllerScreen({ projectRoot }: Pick<SectionProps, "projectRoot">): ReactNode {
  const live = useSyncExternalStore(subscribeController, controllerLive, controllerLive);
  const [goal, setGoal] = useState("");
  const [minutes, setMinutes] = useState(String(DEFAULT_LIMITS.minutes));
  const [usd, setUsd] = useState(String(DEFAULT_LIMITS.usd));
  const [formError, setFormError] = useState<string | null>(null);
  const [past, setPast] = useState<ControllerRecord[]>([]);
  const [picked, setPicked] = useState<ControllerRecord | null>(null);
  const [reverting, setReverting] = useState(false);
  const [revertLine, setRevertLine] = useState<{ text: string; failed: boolean } | null>(null);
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
    const reply = startController(goal, { minutes: limitValue(minutes), usd: limitValue(usd) });
    if (!reply.ok) {
      setFormError(reply.reason);
      return;
    }
    setFormError(null);
    setPicked(null);
    setRevertLine(null);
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

  const { record: shown, live: isLive, starting } = shownRecord(live, picked, projectRoot);
  const view: ControllerView | null = shown ? viewOf(shown, isLive, new Date()) : null;

  return (
    <section className="ctl" aria-label="Controller">
      <header className="ctl-head">
        <h2>Controller</h2>
        <p className="ctl-hint">Type a goal and press Start once. Then only watch the plan, the changes and the log.</p>
      </header>

      {!live.busy ? (
        <Form onSubmit={onStart} label="Start a controller run" className="ctl-form">
          <Field label="Goal">
            <textarea
              className="st-input ctl-goal"
              rows={3}
              value={goal}
              maxLength={MAX_GOAL_CHARS}
              onChange={(e) => setGoal(e.target.value)}
              onKeyDown={onGoalKeyDown}
              onCompositionStart={ime.current.onCompositionStart}
              onCompositionEnd={ime.current.onCompositionEnd}
              placeholder="For example: Set the Loop schedule to 02:00 every day"
            />
          </Field>
          <div className="ctl-limits">
            <Field label="Minutes" hint="The run stops at this time.">
              <input className="st-input" type="number" min={1} max={1440} value={minutes} onChange={(e) => setMinutes(e.target.value)} />
            </Field>
            <Field label="USD" hint="The run stops at this cost.">
              <input className="st-input" type="number" min={0.5} max={500} step={0.5} value={usd} onChange={(e) => setUsd(e.target.value)} />
            </Field>
          </div>
          <Button type="submit" disabled={reverting}>Start</Button>
          <ErrorText text={formError} />
        </Form>
      ) : null}

      {starting ? (
        <article className="ctl-record" aria-label="Run">
          <p className="ctl-status" role="status">Starting…</p>
          <Button tone="danger" onClick={stopController}>Stop</Button>
        </article>
      ) : null}

      {!starting && view && shown ? (
        <RecordView
          record={shown}
          view={view}
          onStop={stopController}
          onRevert={() => void onRevert(shown)}
          reverting={reverting}
          revertLine={revertLine}
        />
      ) : null}

      {!live.busy ? (
        <section className="ctl-past" aria-label="Past runs">
          <h3>Past runs</h3>
          {pastOf(past, projectRoot).length === 0 ? <p className="ctl-hint">No runs yet in this project.</p> : null}
          <ul className="ctl-list">
            {pastOf(past, projectRoot).map((r, i) => (
              <li key={`${i}:${r.id}`}>
                <Button onClick={() => { setPicked(r); setRevertLine(null); }} label={`Show run: ${goalLine(r.goal)}`}>
                  <span className="ctl-past-goal">{goalLine(r.goal)}</span>
                  <span className="ctl-hint">{r.status} · {new Date(r.startedAt).toLocaleString()}</span>
                </Button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </section>
  );
}

function RecordView({ record, view, onStop, onRevert, reverting, revertLine }: {
  record: ControllerRecord;
  view: ControllerView;
  onStop: () => void;
  onRevert: () => void;
  reverting: boolean;
  revertLine: { text: string; failed: boolean } | null;
}): ReactNode {
  return (
    <article className="ctl-record" aria-label="Run">
      <p className="ctl-goal-text">{view.goal}</p>
      <p className="ctl-status" role="status" data-interrupted={view.interrupted || undefined}>{view.statusLine}</p>
      {view.canStop ? <Button tone="danger" onClick={onStop}>Stop</Button> : null}

      <h3>Plan</h3>
      {view.steps.length === 0 ? <p className="ctl-hint">No steps yet.</p> : null}
      <ol className="ctl-steps">
        {view.steps.map((step) => (
          <li key={step.n} className="ctl-step" data-state={step.state}>
            <span className="ctl-mark" aria-label={STEP_STATE_LABEL[step.state]}>{STEP_MARK[step.state]}</span>
            <span className="ctl-step-type">{step.type}</span>
            <span className="ctl-step-label">{step.label}</span>
            <span className="ctl-step-detail">{step.detail}</span>
            {step.runId !== null ? (
              <button
                type="button"
                className="ctl-link"
                onClick={() => shellBus.publish({ type: "goto-section", section: sectionForRun(runKind(record, step.n)) })}
              >
                open run
              </button>
            ) : null}
          </li>
        ))}
      </ol>

      {view.problems.length > 0 ? (
        <div className="ctl-problems">
          {view.problems.map((p, i) => <StatusBanner key={`${i}:${p}`} severity="error" message={p} />)}
        </div>
      ) : null}

      <div className="ctl-changes-head">
        <h3>Changes</h3>
        {view.canRevert ? <Button onClick={onRevert} disabled={reverting}>Revert</Button> : null}
        {view.canRevert ? <span className="ctl-hint">{REVERT_NOTE}</span> : null}
      </div>
      {revertLine === null ? null : revertLine.failed
        ? <ErrorText text={revertLine.text} />
        : <p className="ctl-hint" role="status">{revertLine.text}</p>}
      {view.changes.length === 0 ? <p className="ctl-hint">No changes.</p> : null}
      <ul className="ctl-changes">
        {view.changes.map((c, i) => (
          <li key={`${c.step}:${c.key}:${i}`}>
            <span className="ctl-hint">step {c.step}</span> <span className="ctl-change-key">{c.key}</span> <span>{c.text}</span>
            {c.reverted ? <span className="ctl-hint"> (reverted)</span> : null}
          </li>
        ))}
      </ul>

      <details className="ctl-log-box">
        <summary>Log</summary>
        <pre className="ctl-log">{view.log.join("\n")}</pre>
      </details>
    </article>
  );
}

/** The plan step's run target kind, or null for a data step (or a step the plan does not have). */
function runKind(record: ControllerRecord, n: number): string | null {
  const step = record.plan?.steps[n - 1];
  return step?.type === "run" ? step.target.kind : null;
}
