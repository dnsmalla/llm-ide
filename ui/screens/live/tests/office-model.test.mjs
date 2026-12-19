import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_AGENTS, MAX_AGENTS, removeAgent } from "../../meeting/agents.ts";
import { CANCELLED_TURN, cancelPendingTurn, ndcToLayerPixels, officeChipText, officeExcerpt, officeLatestExchange, officeLiveTurns, rectContainsPoint, seatHeadAnchor, seatRingLook, wrapText } from "../office-model.ts";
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
    source: "Git evidence",
    template: "Skill default",
    question: null,
    answer: null,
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
    source: "Folder evidence",
    template: "Skill default",
    question: null,
    answer: null,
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


test("a label point inside the console rectangle is hidden; the edges count as inside; no rectangle hides nothing", () => {
  const rect = { left: 800, top: 64, right: 1200, bottom: 600 };
  assert.equal(rectContainsPoint(rect, 900, 300), true);
  assert.equal(rectContainsPoint(rect, 800, 64), true, "the top-left edge is inside");
  assert.equal(rectContainsPoint(rect, 799, 300), false);
  assert.equal(rectContainsPoint(rect, 900, 601), false);
  assert.equal(rectContainsPoint(null, 900, 300), false);
});

test("a name chip shows the agent's name and the same state word as the roster", () => {
  assert.deepEqual(officeChipText("Docs agent", "available"), { name: "Docs agent", state: "Available" });
  assert.deepEqual(officeChipText("Code agent", "answering"), { name: "Code agent", state: "Answering" });
  assert.deepEqual(officeChipText("Graph agent", "error"), { name: "Graph agent", state: "Error" });
});

test("a seat ring follows the real status: empty is dim with no halo, answering beats selected, error is red, selected is brighter than free", () => {
  assert.deepEqual(seatRingLook(null, false), { tone: "empty", ring: 0.28, halo: 0 }, "an empty seat is dim and thin");
  assert.deepEqual(seatRingLook("available", false).tone, "available");
  assert.equal(seatRingLook("available", true).tone, "selected");
  assert.ok(seatRingLook("available", true).ring > seatRingLook("available", false).ring, "the selected seat is brighter");
  assert.equal(seatRingLook("answering", true).tone, "answering", "answering wins over the selection");
  assert.equal(seatRingLook("error", false).tone, "error");
  assert.ok(seatRingLook("answering", false).ring > seatRingLook("available", false).ring);
  for (const status of ["available", "answering", "error"]) {
    const look = seatRingLook(status, false);
    assert.ok(look.ring > 0 && look.ring <= 1 && look.halo >= 0 && look.halo <= 1, `${status} strengths are in range`);
  }
});

test("NDC maps to label-layer pixels through the canvas's own rect, so a layer placed elsewhere in the page still lines up", () => {
  const canvas = { left: 300, top: 40, right: 1100, bottom: 740 };
  const layer = { left: 280, top: 30, right: 1180, bottom: 780 };
  assert.deepEqual(ndcToLayerPixels(0, 0, canvas, layer), { x: 420, y: 360, viewX: 700, viewY: 390 }, "the centre");
  assert.deepEqual(ndcToLayerPixels(-1, 1, canvas, layer), { x: 20, y: 10, viewX: 300, viewY: 40 }, "the top-left corner of the canvas");
  assert.deepEqual(ndcToLayerPixels(1, -1, canvas, layer), { x: 820, y: 710, viewX: 1100, viewY: 740 }, "the bottom-right corner of the canvas");
});

test("a seated agent's chip anchor follows the desk's rotation, so the chip sits over the agent's own head", () => {
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is ${b}`);
  const flat = seatHeadAnchor({ x: 2, z: 3, rotation: 0 }, -0.08, 1.72);
  near(flat.x, 2); near(flat.y, 1.72); near(flat.z, 2.92);
  const turned = seatHeadAnchor({ x: 2, z: 3, rotation: Math.PI / 2 }, -0.08, 1.72);
  near(turned.x, 1.92); near(turned.z, 3); near(turned.y, 1.72);
});

test("an excerpt is whitespace-collapsed, kept whole when short, and cut at a word with an ellipsis when long", () => {
  assert.equal(officeExcerpt("  Is the  build\ngreen? ", 80), "Is the build green?");
  const long = "The migration plan covers the schema, the backfill and the rollback steps in order.";
  const cut = officeExcerpt(long, 40);
  assert.ok(cut.length <= 40, "never longer than the limit");
  assert.ok(cut.endsWith("…"));
  assert.ok(long.startsWith(cut.slice(0, -1)), "it is a prefix of the real text");
  assert.ok(!/\S…$/.test(cut.slice(0, -1)) || cut.slice(0, -1).endsWith(cut.slice(0, -1).split(" ").pop()), "cut on a word");
});

test("the latest exchange is the last live turn: its question and answer text, or no answer while pending; cancelled turns are skipped", () => {
  assert.equal(officeLatestExchange([]), null);
  const answered = { question: "Q1", answer: { speaker: "Docs agent", text: "A1", facts: [], status: null, note: null, model: null }, error: null };
  const pending = { question: "Q2", answer: null, error: null };
  assert.deepEqual(officeLatestExchange([answered]), { question: "Q1", answer: "A1" });
  assert.deepEqual(officeLatestExchange([answered, pending]), { question: "Q2", answer: null });
  assert.deepEqual(officeLatestExchange([answered, { question: "old", answer: null, error: CANCELLED_TURN }]), { question: "Q1", answer: "A1" });
});

test("the selected screen's card data is a real roster fact or a real exchange; a template defaults to the skill default", () => {
  const agents = { agents: DEFAULT_AGENTS.agents.map((a, i) => (i === 0 ? { ...a, template: "" } : a)) };
  const docs = agents.agents[0];
  const summary = officeDashboardSummary({ project: "demo", agents, selectedId: docs.id, statuses: {}, latest: { question: "Are the links live?", answer: "Six are dead." } });
  assert.equal(summary.selected.name, docs.name);
  assert.equal(summary.selected.template, "Skill default");
  assert.equal(summary.selected.question, "Are the links live?");
  assert.equal(summary.selected.answer, "Six are dead.");
  assert.equal(officeDashboardSummary({ project: "demo", agents, selectedId: docs.id, statuses: {} }).selected.question, null, "no exchange is invented");
  assert.equal(officeDashboardSummary({ project: "demo", agents, selectedId: null, statuses: {} }).selected, null);
});

test("text that has no spaces, CJK and a long URL, is excerpted and wrapped by character, never split inside a character", () => {
  const cjk = "这是一个没有空格的很长的中文句子用于测试换行和省略号的显示效果是否正确";
  const cut = officeExcerpt(cjk, 12);
  assert.equal(Array.from(cut).length, 12, "counted in characters");
  assert.ok(cut.endsWith("…"));
  const url = "https://example.test/a/very/long/path/that/has/no/spaces/at/all/and/keeps/going";
  assert.ok(Array.from(officeExcerpt(url, 30)).length <= 30);
  assert.ok(officeExcerpt(url, 30).endsWith("…"));
  // An emoji is one character: the cut never leaves half a surrogate pair.
  const emoji = "😀😀😀😀😀😀😀😀😀😀";
  const trimmed = officeExcerpt(emoji, 4);
  assert.equal(trimmed, "😀😀😀…");
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(trimmed), "no lone high surrogate");
});

test("a wrap breaks a wide word by character and ends the last line with an ellipsis when text does not fit", () => {
  const measure = (value) => Array.from(value).length; // one unit per character
  assert.deepEqual(wrapText("short words here", 20, 2, measure), ["short words here"]);
  assert.deepEqual(wrapText("abcdefghijkl", 5, 3, measure), ["abcde", "fghij", "kl"], "a wide word breaks by character");
  const cjk = wrapText("一二三四五六七八九十一二三四五六七八九十", 4, 2, measure);
  assert.equal(cjk.length, 2);
  assert.ok(cjk[1].endsWith("…"), "the last line is ellipsised");
  assert.ok(cjk.every((line) => measure(line) <= 4), "every line fits the width");
  const url = wrapText("https://example.test/one/two/three/four", 10, 2, measure);
  assert.equal(url.length, 2);
  assert.ok(url[1].endsWith("…"));
});
