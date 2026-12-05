import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_AGENTS, addFolderAgent, attendees, meetingArgs, normalizeFolder, readAgents, readModerator, removeAgent, removedBuiltins, restoreBuiltin, writeAgents,
  writeModerator,
} from "../agents.ts";

function memoryStorage() {
  const map = new Map();
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => { map.set(k, String(v)); }, removeItem: (k) => { map.delete(k); }, map };
}

test("by default the four built-in agents attend and the args name them", () => {
  assert.deepEqual(attendees(DEFAULT_AGENTS).map((a) => a.label), ["Docs agent", "Code agent", "Graph agent", "Self-Heal agent"]);
  assert.deepEqual(meetingArgs(DEFAULT_AGENTS), { agents: ["docs", "code", "graph", "selfHeal"], custom: [] });
  assert.deepEqual(removedBuiltins(DEFAULT_AGENTS), []);
});

test("removing and adding back a built-in agent; the last agent cannot be removed", () => {
  let a = removeAgent(DEFAULT_AGENTS, "builtin:selfHeal");
  assert.deepEqual(meetingArgs(a).agents, ["docs", "code", "graph"]);
  assert.deepEqual(removedBuiltins(a).map((b) => b.id), ["selfHeal"]);
  a = restoreBuiltin(a, "selfHeal");
  assert.deepEqual(a, DEFAULT_AGENTS);
  let one = DEFAULT_AGENTS;
  for (const id of ["docs", "code", "graph"]) one = removeAgent(one, `builtin:${id}`);
  assert.deepEqual(attendees(one).map((x) => x.label), ["Self-Heal agent"]);
  assert.equal(removeAgent(one, "builtin:selfHeal"), one, "a meeting needs at least one agent");
  assert.equal(removeAgent(one, "builtin:nope"), one);
});

test("a new agent is a name and a folder of the project; both are checked", () => {
  const added = addFolderAgent(DEFAULT_AGENTS, "  Tests ", "./extension/tests/");
  assert.equal(added.ok, true);
  assert.deepEqual(added.agents.custom, [{ name: "Tests", folder: "extension/tests" }]);
  assert.deepEqual(attendees(added.agents).at(-1), { key: "folder:Tests", label: "Tests", detail: "extension/tests", builtin: false });
  assert.deepEqual(meetingArgs(added.agents).custom, ["Tests=extension/tests"]);
  assert.deepEqual(addFolderAgent(DEFAULT_AGENTS, "All", "").agents.custom, [{ name: "All", folder: "." }]);
  const refused = [["", "src"], ["Bad/name", "src"], ["x".repeat(31), "src"], ["Tests", "/etc"], ["Tests", "../x"], ["Tests", "~/x"], ["Tests", "C:/x"], ["Tests", ":(top)x"], ["Tests", "-rf"],
    ["Moderator", "src"], ["note taker", "src"], ["code agent", "src"], ["You", "src"]];
  for (const [name, folder] of refused) {
    const r = addFolderAgent(DEFAULT_AGENTS, name, folder);
    assert.equal(r.ok, false, `${name} / ${folder}`);
    assert.ok(r.error.length > 10);
  }
  assert.equal(addFolderAgent(added.agents, "tests", "other").ok, false, "a name is used once, whatever its case");
  let full = DEFAULT_AGENTS;
  for (let i = 0; i < 6; i += 1) full = addFolderAgent(full, `Agent ${i}`, `f${i}`).agents;
  assert.equal(addFolderAgent(full, "Seventh", "f7").ok, false, "at most 6 folder agents");
  assert.equal(removeAgent(added.agents, "folder:Tests").custom.length, 0);
});

test("normalizeFolder keeps a folder inside the project", () => {
  assert.equal(normalizeFolder(" a\\b/ "), "a/b");
  assert.equal(normalizeFolder(""), ".");
  for (const bad of ["/a", "~/a", "a/../b", "..", "C:\\a", ":x", "-x", "a\nb", "f".repeat(161)]) assert.equal(normalizeFolder(bad), null, bad);
});

test("the list is kept per project, and a damaged record falls back to the default", () => {
  const storage = memoryStorage();
  const mine = addFolderAgent(removeAgent(DEFAULT_AGENTS, "builtin:graph"), "Tests", "tests").agents;
  writeAgents("/p/one", mine, storage);
  assert.deepEqual(readAgents("/p/one", storage), mine);
  assert.deepEqual(readAgents("/p/two", storage), DEFAULT_AGENTS);
  storage.setItem("llmide.meeting.agents.v1:/p/bad", "{not json");
  assert.deepEqual(readAgents("/p/bad", storage), DEFAULT_AGENTS);
  storage.setItem("llmide.meeting.agents.v1:/p/odd", JSON.stringify({ off: ["docs", "nope", 7], custom: [{ name: "Ok", folder: "src" }, { name: "Bad", folder: "../x" }, "x"] }));
  assert.deepEqual(readAgents("/p/odd", storage), { off: ["docs"], custom: [{ name: "Ok", folder: "src" }] });
  storage.setItem("llmide.meeting.agents.v1:/p/none", JSON.stringify({ off: ["docs", "code", "graph", "selfHeal"], custom: [] }));
  assert.deepEqual(readAgents("/p/none", storage), DEFAULT_AGENTS, "a stored list with nobody in it is not kept");
});

test("who moderates is kept: the app's Moderator unless the user chose themselves", () => {
  const storage = memoryStorage();
  assert.equal(readModerator(storage), "agent");
  writeModerator("user", storage);
  assert.equal(readModerator(storage), "user");
  storage.map.set("llmide.meeting.moderator.v1", "nonsense");
  assert.equal(readModerator(storage), "agent");
  assert.equal(readModerator({ getItem: () => { throw new Error("blocked"); } }), "agent");
});
