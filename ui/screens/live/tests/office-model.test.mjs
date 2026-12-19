import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_AGENTS, MAX_AGENTS, removeAgent } from "../../meeting/agents.ts";
import { CANCELLED_TURN, cancelPendingTurn, consoleViewShift, officeLiveTurns, rectContainsPoint } from "../office-model.ts";
import {
  MAX_OFFICE_AGENTS,
  OFFICE_DESKS,
  OFFICE_SEAT_ORBIT,
  OFFICE_TABLE,
  officeDashboardSummary,
  officeDesks,
  officeHistory,
  officeProjectName,
  officeSceneTheme,
  selectedDesk,
} from "../office-model.ts";

test("the office always has eight desks and one agent per roster entry", () => {
  assert.equal(OFFICE_DESKS.length, 8);
  assert.equal(MAX_OFFICE_AGENTS, MAX_AGENTS);
  const desks = officeDesks(DEFAULT_AGENTS);
  assert.equal(desks.length, 8);
  assert.deepEqual(desks.slice(0, 4).map((d) => d.agent?.name), ["Docs agent", "Code agent", "Graph agent", "Self-Heal agent"]);
  assert.equal(desks.slice(4).every((d) => d.agent === null), true);
});

test("selecting an agent follows roster removals", () => {
  const withoutDocs = { agents: removeAgent(DEFAULT_AGENTS, "docs").agents };
  assert.equal(selectedDesk(withoutDocs, "docs"), null);
  assert.equal(selectedDesk(withoutDocs, "code")?.agent?.name, "Code agent");
  assert.equal(officeDesks(withoutDocs)[0].agent?.name, "Code agent");
});

test("the eight workstations sit on the oval orbit around the command table and face its centre", () => {
  assert.equal(OFFICE_DESKS.length, MAX_OFFICE_AGENTS);
  for (const [index, seat] of OFFICE_DESKS.entries()) {
    assert.equal(seat.index, index);
    const dx = seat.x - OFFICE_TABLE.x;
    const dz = seat.z - OFFICE_TABLE.z;
    const onOrbit = (dx / OFFICE_SEAT_ORBIT.radiusX) ** 2 + (dz / OFFICE_SEAT_ORBIT.radiusZ) ** 2;
    assert.ok(Math.abs(onOrbit - 1) < 1e-9, `seat ${index} is on the oval orbit`);
    const outsideTable = (dx / OFFICE_TABLE.radiusX) ** 2 + (dz / OFFICE_TABLE.radiusZ) ** 2;
    assert.ok(outsideTable > 1, `seat ${index} is outside the table`);
    // Local +z after rotation.y is (sin(rotation), cos(rotation)); it must point at the table centre.
    const length = Math.hypot(dx, dz);
    const towardX = (OFFICE_TABLE.x - seat.x) / length;
    const towardZ = (OFFICE_TABLE.z - seat.z) / length;
    assert.ok(Math.abs(Math.sin(seat.rotation) - towardX) < 1e-9, `seat ${index} faces the centre in x`);
    assert.ok(Math.abs(Math.cos(seat.rotation) - towardZ) < 1e-9, `seat ${index} faces the centre in z`);
  }
});

test("the default four agents are spread across the four quadrants of the oval", () => {
  const quadrants = officeDesks(DEFAULT_AGENTS).slice(0, 4).map((seat) => {
    const side = seat.x < OFFICE_TABLE.x ? "left" : "right";
    const depth = seat.z < OFFICE_TABLE.z ? "back" : "front";
    return `${side}-${depth}`;
  });
  assert.equal(new Set(quadrants).size, 4);
  assert.deepEqual([...quadrants].sort(), ["left-back", "left-front", "right-back", "right-front"]);
});

test("the scene theme keeps dark and midnight in the dark room and gives light the daylight variant", () => {
  assert.equal(officeSceneTheme("dark"), "dark");
  assert.equal(officeSceneTheme("midnight"), "dark");
  assert.equal(officeSceneTheme("light"), "light");
  assert.equal(officeSceneTheme(null), "dark");
  assert.equal(officeSceneTheme(undefined), "dark");
  assert.equal(officeSceneTheme(""), "dark");
});

test("the project name is the last path segment, trailing separators removed", () => {
  assert.equal(officeProjectName("/work/demo/"), "demo");
  assert.equal(officeProjectName("C:\\work\\demo\\"), "demo");
  assert.equal(officeProjectName("demo"), "demo");
  assert.equal(officeProjectName("/"), "/");
});

test("the dashboard summary counts real roster statuses, paints every agent and reports the selected skill", () => {
  const statuses = { docs: "answering", code: "error" };
  const summary = officeDashboardSummary({
    project: "demo",
    agents: DEFAULT_AGENTS,
    selectedId: "code",
    statuses,
  });
  assert.equal(summary.project, "demo");
  assert.equal(summary.occupied, 4);
  assert.equal(summary.capacity, 8);
  assert.equal(summary.available, 2);
  assert.equal(summary.answering, 1);
  assert.equal(summary.error, 1);
  assert.deepEqual(summary.roster, [
    { id: "docs", name: "Docs agent", status: "answering" },
    { id: "code", name: "Code agent", status: "error" },
    { id: "graph", name: "Graph agent", status: "available" },
    { id: "selfHeal", name: "Self-Heal agent", status: "available" },
  ]);
  assert.deepEqual(summary.selected, {
    name: "Code agent",
    focus: "Git evidence",
    skill: "skills/meeting-code",
    status: "error",
  });

  const idle = officeDashboardSummary({ project: "demo", agents: DEFAULT_AGENTS, selectedId: null });
  assert.deepEqual(idle.selected, null);
  assert.deepEqual([idle.available, idle.answering, idle.error], [4, 0, 0]);
  assert.deepEqual(idle.roster.map((agent) => agent.status), ["available", "available", "available", "available"]);
});

test("the dashboard summary only reports the eight seats the office can show and the selected focus path and skill", () => {
  const folder = { id: "custom-folder", name: "Folder agent", source: "folder", folder: "ui/screens", skillId: "skills/meeting-folder", template: "" };
  const agents = { agents: [...DEFAULT_AGENTS.agents, folder] };
  const summary = officeDashboardSummary({ project: "demo", agents, selectedId: "custom-folder" });
  assert.equal(summary.occupied, 5);
  assert.deepEqual(summary.selected, {
    name: "Folder agent",
    focus: "ui/screens",
    skill: "skills/meeting-folder",
    status: "available",
  });
  const beyond = { agents: Array.from({ length: MAX_AGENTS + 2 }, (_, i) => ({ ...folder, id: `extra-${i}`, name: `Extra ${i}` })) };
  const capped = officeDashboardSummary({ project: "demo", agents: beyond, selectedId: "extra-9" });
  assert.equal(capped.occupied, 8);
  assert.equal(capped.available, 8);
  assert.equal(capped.roster.length, 8, "the wall roster is capped at the eight workstations");
  assert.deepEqual(capped.roster.map((agent) => agent.name), Array.from({ length: 8 }, (_, i) => `Extra ${i}`));
  assert.equal(capped.selected, null);
});

test("office history uses the existing transcript format and bounds itself", () => {
  const turns = Array.from({ length: 20 }, (_, i) => ({
    question: `question ${i}`,
    answer: { speaker: "Docs agent", status: "ok", facts: [], text: `answer ${i}`, model: null, note: null },
    error: null,
  }));
  const history = officeHistory(turns);
  assert.equal(history.at(-2), "You\tquestion 19");
  assert.equal(history.at(-1), "Docs agent\tanswer 19");
  assert.ok(history.length <= 40);
});

test("a pending question replaced by a newer one reads as cancelled; answered and failed turns are left alone", () => {
  const pending = { question: "q1", answer: null, error: null };
  const answered = { question: "q0", answer: { speaker: "Docs agent", text: "ok" }, error: null };
  const turns = { docs: [answered, pending] };
  const next = cancelPendingTurn(turns, "docs", 1);
  assert.equal(next.docs[1].error, CANCELLED_TURN);
  assert.equal(next.docs[1].question, "q1");
  assert.equal(pending.error, null, "the input is not mutated");
  assert.equal(next.docs[0], answered, "an answered turn keeps its object");
  assert.equal(cancelPendingTurn(next, "docs", 1), next, "an already-cancelled turn changes nothing");
  assert.equal(cancelPendingTurn({ docs: [{ question: "x", answer: null, error: "boom" }] }, "docs", 0).docs[0].error, "boom", "a failed turn keeps its error");
  assert.equal(cancelPendingTurn(turns, "docs", 5), turns, "an index past the list changes nothing");
  assert.equal(cancelPendingTurn(turns, "missing", 0), turns, "an unknown agent changes nothing");
});

test("a cancelled question is shown but is neither history nor a live turn, so it cannot set the agent's status", () => {
  const cancelled = { question: "old", answer: null, error: CANCELLED_TURN };
  const answered = { question: "kept", answer: { speaker: "Docs agent", text: "yes", facts: [], status: null, note: null, model: null }, error: null };
  const failed = { question: "broke", answer: null, error: "network down" };
  assert.deepEqual(officeLiveTurns([cancelled, answered, failed]), [answered, failed]);
  const history = officeHistory([cancelled, answered]);
  assert.deepEqual(history, ["You\tkept", "Docs agent\tyes"]);
  assert.match(CANCELLED_TURN, /^Cancelled: replaced by another question$/);
});

test("the room shifts left by the console width (plus a gap), capped at half the canvas, and not at all for a sheet or no console", () => {
  assert.equal(consoleViewShift(1200, 400, false), 424);
  assert.equal(consoleViewShift(700, 400, false), 350, "capped at half the canvas");
  assert.equal(consoleViewShift(1200, 400, true), 0, "a bottom sheet does not shift the room");
  assert.equal(consoleViewShift(1200, 0, false), 0, "no console clears the shift");
  assert.equal(consoleViewShift(0, 400, false), 0, "an unmeasured canvas does not shift");
});

test("a label point inside the console rectangle is hidden; the edges count as inside; no rectangle hides nothing", () => {
  const rect = { left: 800, top: 64, right: 1200, bottom: 600 };
  assert.equal(rectContainsPoint(rect, 900, 300), true);
  assert.equal(rectContainsPoint(rect, 800, 64), true, "the top-left edge is inside");
  assert.equal(rectContainsPoint(rect, 799, 300), false);
  assert.equal(rectContainsPoint(rect, 900, 601), false);
  assert.equal(rectContainsPoint(null, 900, 300), false);
});
