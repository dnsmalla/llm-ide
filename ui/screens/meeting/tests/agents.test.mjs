import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AGENTS_CHANGED_EVENT, DEFAULT_AGENTS, MAX_AGENTS, addAgent, attendees, defaultSkillFor, editAgent, meetingArgs,
  normalizeFolder, readAgents, readModerator, removeAgent, removedBuiltins, restoreBuiltin, subscribeAgents, writeAgents, writeModerator,
} from "../agents.ts";

function memoryStorage() {
  const map = new Map();
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => { map.set(k, String(v)); }, removeItem: (k) => { map.delete(k); }, map };
}
const profiles = (a) => meetingArgs(a).profiles.map((p) => JSON.parse(p));

test("by default the four built-in agents attend, each with its source, skill and empty template", () => {
  assert.deepEqual(attendees(DEFAULT_AGENTS).map((a) => a.label), ["Docs agent", "Code agent", "Graph agent", "Self-Heal agent"]);
  assert.deepEqual(profiles(DEFAULT_AGENTS), [
    { name: "Docs agent", source: "docs", folder: "", skillId: "skills/meeting-docs", template: "" },
    { name: "Code agent", source: "code", folder: "", skillId: "skills/meeting-code", template: "" },
    { name: "Graph agent", source: "graph", folder: "", skillId: "skills/meeting-graph", template: "" },
    { name: "Self-Heal agent", source: "selfHeal", folder: "", skillId: "skills/meeting-self-heal", template: "" },
  ]);
  assert.match(attendees(DEFAULT_AGENTS)[0].detail, /Documentation evidence · meeting-docs/);
  assert.deepEqual(removedBuiltins(DEFAULT_AGENTS), []);
});

test("a built-in agent's skill and template are editable; its id and name survive", () => {
  const r = editAgent(DEFAULT_AGENTS, "docs", { name: "Docs reviewer", source: "docs", folder: "", skillId: "skills/meeting-intelligence", template: "One sentence on the worst link." });
  assert.equal(r.ok, true);
  const a = r.agents;
  assert.equal(a.agents[0].id, "docs");
  assert.equal(a.agents[0].name, "Docs reviewer");
  assert.equal(a.agents[0].skillId, "skills/meeting-intelligence");
  assert.equal(a.agents[0].template, "One sentence on the worst link.");
  assert.equal(profiles(a)[0].template, "One sentence on the worst link.");
});

test("removing a built-in, adding it back, and the last agent cannot be removed", () => {
  let a = removeAgent(DEFAULT_AGENTS, "selfHeal");
  assert.deepEqual(profiles(a).map((p) => p.source), ["docs", "code", "graph"]);
  assert.deepEqual(removedBuiltins(a).map((b) => b.id), ["selfHeal"]);
  a = restoreBuiltin(a, "selfHeal");
  assert.deepEqual(a, DEFAULT_AGENTS);
  let one = DEFAULT_AGENTS;
  for (const id of ["docs", "code", "graph"]) one = removeAgent(one, id);
  assert.deepEqual(attendees(one).map((x) => x.label), ["Self-Heal agent"]);
  assert.equal(removeAgent(one, "selfHeal"), one);
  assert.equal(removeAgent(one, "nope"), one);
});

test("a new agent can use any source, a skill and a template", () => {
  const added = addAgent(DEFAULT_AGENTS, { name: "Security", source: "code", folder: "", skillId: "skills/code-review", template: "Name one risky file." });
  assert.equal(added.ok, true);
  assert.deepEqual(attendees(added.agents).at(-1).label, "Security");
  assert.match(attendees(added.agents).at(-1).detail, /Git evidence · code-review/);
  assert.deepEqual(profiles(added.agents).at(-1), { name: "Security", source: "code", folder: "", skillId: "skills/code-review", template: "Name one risky file." });

  const folder = addAgent(DEFAULT_AGENTS, { name: "Tests", source: "folder", folder: "./extension/tests/", skillId: defaultSkillFor("folder"), template: "" });
  assert.equal(folder.ok, true);
  assert.deepEqual(profiles(folder.agents).at(-1), { name: "Tests", source: "folder", folder: "extension/tests", skillId: "skills/meeting-folder", template: "" });

  const refused = [
    ["", "folder", "src", "skills/meeting-folder"],
    ["Bad/name", "folder", "src", "skills/meeting-folder"],
    ["x".repeat(31), "folder", "src", "skills/meeting-folder"],
    ["Tests", "folder", "/etc", "skills/meeting-folder"],
    ["Tests", "folder", "../x", "skills/meeting-folder"],
    ["Tests", "folder", "~/x", "skills/meeting-folder"],
    ["Tests", "nope", "", "skills/meeting-folder"],
    ["Tests", "docs", "", "bad skill id"],
    ["Moderator", "docs", "", "skills/meeting-docs"],
    ["code agent", "docs", "", "skills/meeting-docs"],
  ];
  for (const [name, source, folderPath, skillId] of refused) {
    const r = addAgent(DEFAULT_AGENTS, { name, source, folder: folderPath, skillId, template: "" });
    assert.equal(r.ok, false, `${name} / ${source} / ${folderPath} / ${skillId}`);
  }
  const dup = addAgent(added.agents, { name: "security", source: "docs", folder: "", skillId: "skills/meeting-docs", template: "" });
  assert.equal(dup.ok, false, "a name is unique whatever its case");
});

test("the agent list is capped and the skill defaults per source", () => {
  let a = DEFAULT_AGENTS;
  for (let i = a.agents.length; i < MAX_AGENTS; i += 1) a = addAgent(a, { name: `Agent ${i}`, source: "docs", folder: "", skillId: "", template: "" }).agents;
  assert.equal(addAgent(a, { name: "One more", source: "docs", folder: "", skillId: "", template: "" }).ok, false);
  assert.equal(defaultSkillFor("docs"), "skills/meeting-docs");
  assert.equal(defaultSkillFor("selfHeal"), "skills/meeting-self-heal");
  assert.equal(defaultSkillFor("folder"), "skills/meeting-folder");
});

test("normalizeFolder keeps a folder inside the project", () => {
  assert.equal(normalizeFolder(" a\\b/ "), "a/b");
  assert.equal(normalizeFolder(""), ".");
  for (const bad of ["/a", "~/a", "a/../b", "..", "C:\\a", ":x", "-x", "a\nb", "f".repeat(161)]) assert.equal(normalizeFolder(bad), null, bad);
});

test("the list is kept per project; a legacy off/custom record migrates; a damaged record falls back", () => {
  const storage = memoryStorage();
  const mine = editAgent(removeAgent(DEFAULT_AGENTS, "graph"), "docs", { name: "Docs reviewer", source: "docs", folder: "", skillId: "skills/meeting-intelligence", template: "Short." }).agents;
  writeAgents("/p/one", mine, storage);
  assert.deepEqual(readAgents("/p/one", storage), mine);
  assert.deepEqual(readAgents("/p/two", storage), DEFAULT_AGENTS);

  storage.setItem("llmide.meeting.agents.v1:/p/legacy", JSON.stringify({ off: ["docs"], custom: [{ name: "Tests", folder: "tests" }] }));
  const migrated = readAgents("/p/legacy", storage);
  assert.deepEqual(migrated.agents.map((x) => x.name), ["Code agent", "Graph agent", "Self-Heal agent", "Tests"]);
  assert.deepEqual(migrated.agents.at(-1), { id: migrated.agents.at(-1).id, name: "Tests", source: "folder", folder: "tests", skillId: "skills/meeting-folder", template: "" });

  storage.setItem("llmide.meeting.agents.v1:/p/bad", "{not json");
  assert.deepEqual(readAgents("/p/bad", storage), DEFAULT_AGENTS);
  storage.setItem("llmide.meeting.agents.v1:/p/none", JSON.stringify({ version: 2, agents: [] }));
  assert.deepEqual(readAgents("/p/none", storage), DEFAULT_AGENTS);
});

test("a roster write announces only its own project to subscribers", () => {
  const storage = memoryStorage();
  const target = new EventTarget();
  const seen = [];
  const stop = subscribeAgents("/work/demo", (next) => seen.push(next), { target, storage });
  const added = addAgent(DEFAULT_AGENTS, {
    name: "Tests", source: "folder", folder: "extension/tests",
    skillId: defaultSkillFor("folder"), template: "",
  });
  assert.equal(added.ok, true);
  writeAgents("/work/demo", added.agents, storage, target);
  writeAgents("/work/other", DEFAULT_AGENTS, storage, target);
  assert.deepEqual(seen, [added.agents]);
  stop();
  writeAgents("/work/demo", DEFAULT_AGENTS, storage, target);
  assert.equal(seen.length, 1);
  assert.equal(AGENTS_CHANGED_EVENT, "llmide:meeting-agents");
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
