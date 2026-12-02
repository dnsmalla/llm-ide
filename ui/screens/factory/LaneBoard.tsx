// The board's lanes: Backlog, one lane per process step (numbered, in order), then Done. The stage lanes form the top row,
// Done is one full-width row below them. Presentational only: the Board owns the data and the card callbacks, so the same
// markup renders in the app and in a static fixture.
import type { KeyboardEvent, ReactNode } from "react";
import { LANE_BACKLOG, LANE_DONE, LANE_PAGE, LANE_WAITING, type CardView, type Lane } from "./board-model.ts";

const emptyCopy = (lane: string): string => (lane === LANE_BACKLOG ? "No open issues or work items" : lane === LANE_DONE ? "Nothing waiting to merge" : lane === LANE_WAITING ? "Nothing waiting for your approval" : "Nothing at this step");
const kindOf = (lane: string): "backlog" | "done" | "waiting" | "step" => (lane === LANE_BACKLOG ? "backlog" : lane === LANE_DONE ? "done" : lane === LANE_WAITING ? "waiting" : "step");

export function LaneBoard({ lanes, shown, onShowMore, renderCard, onKeyDown, label = "Factory board", emptyText }: {
  lanes: readonly Lane[];
  /** Cards drawn per lane id (default one page); `lanes` holds them all, so counts stay full. */
  shown: Readonly<Record<string, number>>;
  onShowMore: (laneId: string) => void;
  renderCard: (view: CardView) => ReactNode;
  onKeyDown?: (e: KeyboardEvent<HTMLDivElement>) => void;
  /** The region's accessible name; each loop board names itself. */
  label?: string;
  /** Replaces the per-lane empty copy (a loop board says "No runs."). */
  emptyText?: string;
}): ReactNode {
  let step = 0;
  // The step numbers count the stage lanes in order; Done is numbered with a check mark, not a step.
  const drawLane = (lane: Lane, row: "stage" | "done"): ReactNode => {
    const kind = kindOf(lane.id);
    const n = kind === "step" ? ++step : null;
    const cap = shown[lane.id] ?? LANE_PAGE;
    const running = lane.cards.some((c) => c.status === "Working" || c.status === "running");
    return (
      <section key={lane.id} className={row === "done" ? "fx-done-row" : "fx-col"} data-kind={kind} data-tour-id={`lane-${lane.id}`} data-running={running || undefined} role="group" aria-label={`${lane.label} (${lane.cards.length})`}>
        <h3 className="fx-col-title">
          <span className="fx-col-step" aria-hidden="true">{n ?? (kind === "done" ? "✓" : "•")}</span>
          <span className="fx-col-name">{lane.label}</span>
          <span className="fx-col-count">{lane.cards.length}</span>
        </h3>
        {lane.description ? <p className="fx-col-desc" title={lane.description}>{lane.description}</p> : null}
        <ul className="fx-cards" role="list" aria-label={`${lane.label} cards`}>
          {lane.cards.slice(0, cap).map(renderCard)}
        </ul>
        {lane.cards.length > cap ? <button type="button" className="fx-btn" onClick={() => onShowMore(lane.id)}>Show {Math.min(LANE_PAGE, lane.cards.length - cap)} more</button> : null}
        {lane.cards.length === 0 ? <p className="fx-col-empty">{emptyText ?? emptyCopy(lane.id)}</p> : null}
      </section>
    );
  };
  const stageLanes = lanes.filter((l) => l.id !== LANE_DONE);
  const doneLane = lanes.find((l) => l.id === LANE_DONE);
  return (
    <div className="fx-board-stack" role="region" aria-label={label} onKeyDown={onKeyDown}>
      <div className="fx-board">
        {stageLanes.map((lane) => drawLane(lane, "stage"))}
      </div>
      {doneLane ? drawLane(doneLane, "done") : null}
    </div>
  );
}
