import { test } from "node:test";
import assert from "node:assert/strict";
import { MEETING_TIMEOUT_MS, allowProjectFolder, decodeMeeting, needsFolderAllowed, parseTranscript, runMeeting } from "../meeting-model.ts";

const answer = {
  taskId: "meeting.repo_status",
  runner: "core-route",
  ok: true,
  summary: "Overall status: Warning. Docs agent: OK. Code agent: Warning. Written by claude-haiku-5-5.",
  output: "[Moderator] Status meeting for demo.\n[Docs agent] OK. 2 markdown files tracked.\n[Note taker] Action for Code agent: Commit [the] files.\nstray line",
  warnings: [],
  result: {
    overall: "warn",
    model: "claude-haiku-5-5",
    reports: [
      { area: "docs", status: "ok", facts: ["2 markdown files tracked."] },
      { area: "code", status: "warn", facts: ["3 files changed."] },
      { area: "other", status: "weird", facts: "x" },
      { area: "folder", name: "Tests", folder: "extension/tests", status: "ok", facts: ["2 files tracked under extension/tests."] },
    ],
  },
};

test("parseTranscript reads one speaker and text per line", () => {
  assert.deepEqual(parseTranscript(answer.output), [
    { speaker: "Moderator", text: "Status meeting for demo." },
    { speaker: "Docs agent", text: "OK. 2 markdown files tracked." },
    { speaker: "Note taker", text: "Action for Code agent: Commit [the] files." },
    { speaker: "", text: "stray line" },
  ]);
  assert.deepEqual(parseTranscript("\n\n"), []);
});

test("decodeMeeting shows the statuses the core decided and who wrote the discussion", () => {
  const v = decodeMeeting(answer);
  assert.equal(v.overall, "warn");
  assert.equal(v.model, "claude-haiku-5-5");
  assert.deepEqual(v.areas.map((a) => [a.label, a.status]), [["Docs", "ok"], ["Code", "warn"], ["other", "unknown"], ["Tests", "ok"]]);
  assert.deepEqual(v.areas[0].facts, ["2 markdown files tracked."]);
  assert.deepEqual(v.areas[2].facts, []);
  assert.equal(v.lines.length, 4);
  assert.equal(decodeMeeting({ ...answer, result: { overall: "ok", model: null, reports: [] } }).model, null);
});

test("a failed task is an error in the task's own words; a malformed answer is refused", () => {
  assert.throws(() => decodeMeeting({ ok: false, summary: "The status meeting needs an open project." }), /needs an open project/);
  assert.throws(() => decodeMeeting({ ok: false }), /could not run/);
  assert.throws(() => decodeMeeting(null), /no meeting/);
});

test("runMeeting posts the task for the registered project with the task's own time limit", async () => {
  const calls = [];
  const core = { request: async (path, init) => { calls.push({ path, init }); return answer; } };
  const ac = new AbortController();
  const v = await runMeeting({ core, projectId: async (root) => `id-of-${root}` }, "/p", ac.signal);
  assert.equal(v.overall, "warn");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "/kb/tasks/meeting.repo_status/run");
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(calls[0].init.body, { projectId: "id-of-/p", args: {} });
  assert.equal(calls[0].init.signal, ac.signal);
  assert.equal(MEETING_TIMEOUT_MS, 300_000);
  assert.equal(calls[0].init.timeoutMs, 300_000, "not the core client's 30 s default");
  await runMeeting({ core, projectId: async () => "p" }, "/p", undefined, { agents: ["code"], custom: ["Tests=extension/tests"] });
  assert.deepEqual(calls[1].init.body, { projectId: "p", args: { agents: ["code"], custom: ["Tests=extension/tests"] } });
});

test("a refused project folder is recognised by the core's code, and allowing it posts the folder to the allowed list", async () => {
  const refused = Object.assign(new Error("The project is not allowed."), { status: 403, code: "project_not_allowed" });
  assert.equal(needsFolderAllowed(refused), true);
  assert.equal(needsFolderAllowed(Object.assign(new Error("x"), { code: "TASK_BAD_ARG" })), false);
  assert.equal(needsFolderAllowed(new Error("The project is not allowed.")), false, "the code decides, not the words");
  assert.equal(needsFolderAllowed({ code: "project_not_allowed" }), false);
  const calls = [];
  await allowProjectFolder({ request: async (path, init) => { calls.push({ path, init }); return { ok: true }; } }, "/p/agent-kit");
  assert.deepEqual(calls, [{ path: "/auth/me/repos", init: { method: "POST", body: { path: "/p/agent-kit" } } }]);
});
