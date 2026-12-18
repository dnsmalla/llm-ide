import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_AGENTS, MAX_AGENTS, removeAgent } from "../../meeting/agents.ts";
import { MAX_OFFICE_AGENTS, OFFICE_DESKS, officeDesks, officeHistory, selectedDesk } from "../office-model.ts";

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
