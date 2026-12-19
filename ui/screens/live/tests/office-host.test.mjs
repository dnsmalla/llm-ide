import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_AGENTS, meetingArgs } from "../../meeting/agents.ts";
import { createOfficeDeps } from "../office-host.ts";

test("an office ask sends the selected agent, profiles and history through the meeting task", async () => {
  const calls = [];
  const run = {
    projectId: async () => "project-1",
    core: { async request(path, opts) { calls.push([path, opts]); return { ok: true, summary: "", result: { speaker: "Docs agent", status: "ok", facts: [], text: "done", model: null } }; } },
  };
  const deps = createOfficeDeps(run, run.core);
  const reply = await deps.ask("/work/demo", "What changed?", "Docs agent", { ...meetingArgs(DEFAULT_AGENTS), history: ["You\tWhat changed?"] });
  assert.equal(reply.text, "done");
  assert.equal(calls[0][0], "/kb/tasks/meeting.repo_status/run");
  assert.equal(calls[0][1].body.args.to, "Docs agent");
  assert.deepEqual(calls[0][1].body.args.history, ["You\tWhat changed?"]);
});

test("office skills are the core's skill library, with a name fallback for nameless entries", async () => {
  const calls = [];
  const core = {
    async request(path, opts) {
      calls.push([path, opts]);
      return {
        skills: [
          { id: "skills/meeting-docs", name: "Meeting docs", family: "skills", description: "ignored" },
          { id: "skills/meeting-code" },
          { id: "" },
          { name: "no id" },
          { id: 42, name: "not a string id" },
          null,
        ],
      };
    },
  };
  const run = { projectId: async () => "project-1", core };
  const deps = createOfficeDeps(run, core);
  assert.deepEqual(await deps.listSkills(), [
    { id: "skills/meeting-docs", name: "Meeting docs" },
    { id: "skills/meeting-code", name: "skills/meeting-code" },
  ]);
  assert.equal(calls[0][0], "/kb/agent/skill-library");
  assert.equal(calls[0][1].timeoutMs, 5000);
});

test("the office allows the project folder through the repositories call and describes errors in the shell's words", async () => {
  const calls = [];
  const core = { async request(path, opts) { calls.push([path, opts]); return {}; } };
  const deps = createOfficeDeps({ projectId: async () => "project-1", core }, core);
  await deps.allowProject("/work/demo");
  assert.deepEqual(calls[0], ["/auth/me/repos", { method: "POST", body: { path: "/work/demo" } }]);
  assert.equal(deps.describeError(new Error("Nope.")), "Nope.");
});

test("the office shares the project's stored agent roster", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const map = new Map();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => { map.set(k, String(v)); } },
  });
  try {
    const core = { async request() { throw new Error("no core call for a roster"); } };
    const deps = createOfficeDeps({ projectId: async () => "project-1", core }, core);
    assert.deepEqual(deps.readAgents("/work/demo"), DEFAULT_AGENTS);
    const one = { agents: [{ ...DEFAULT_AGENTS.agents[0], id: "custom-1", name: "Docs helper" }] };
    deps.writeAgents("/work/demo", one);
    assert.deepEqual(deps.readAgents("/work/demo"), one);
    assert.deepEqual(deps.readAgents("/work/other"), DEFAULT_AGENTS);
  } finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete globalThis.localStorage;
  }
});
