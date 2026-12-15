import { test } from "node:test";
import assert from "node:assert/strict";
import { MEETING_TIMEOUT_MS, allowProjectFolder, askAgent, meetingModelLabel, needsFolderAllowed, runAgentMeeting, saveChat } from "../meeting-model.ts";

const replyAnswer = {
  taskId: "meeting.repo_status", runner: "core-route", ok: true, summary: "Code agent: Warning.", output: "[Code agent] Warning. Three files wait.", warnings: [],
  result: { kind: "reply", speaker: "Code agent", area: "code", status: "warn", facts: ["3 files changed."], text: "Warning. Three files wait.", model: "claude-haiku-5-5" },
};
const recording = (answer) => {
  const calls = [];
  return { calls, core: { request: async (path, init) => { calls.push({ path, init }); return answer; } } };
};

test("a question goes to the task with the attendee list, the question, the picked agent and the task's own time limit", async () => {
  const r = recording(replyAnswer);
  const ac = new AbortController();
  const attendees = { agents: ["code"], custom: ["Tests=tests"] };
  const reply = await askAgent({ core: r.core, projectId: async (root) => `id-of-${root}` }, "/p", "What is uncommitted?", "Code agent", attendees, ac.signal);
  assert.deepEqual(reply, { speaker: "Code agent", status: "warn", facts: ["3 files changed."], text: "Warning. Three files wait.", model: "claude-haiku-5-5", note: null });
  assert.equal(r.calls.length, 1);
  assert.equal(r.calls[0].path, "/kb/tasks/meeting.repo_status/run");
  assert.deepEqual(r.calls[0].init.body, { projectId: "id-of-/p", args: { agents: ["code"], custom: ["Tests=tests"], ask: "What is uncommitted?", to: "Code agent" } });
  assert.equal(r.calls[0].init.signal, ac.signal);
  assert.equal(MEETING_TIMEOUT_MS, 300_000);
  assert.equal(r.calls[0].init.timeoutMs, 300_000, "not the core client's 30 s default");
  await askAgent({ core: r.core, projectId: async () => "p" }, "/p", "hello", null, attendees);
  assert.equal("to" in r.calls[1].init.body.args, false, "no picked agent: the core finds who is meant");
  // The meeting so far rides along, so the agent can follow the talk.
  await askAgent({ core: r.core, projectId: async () => "p" }, "/p", "Do you agree?", "Code agent", { ...attendees, history: ["Docs agent\tSix links are dead."] });
  assert.deepEqual(r.calls[2].init.body.args.history, ["Docs agent\tSix links are dead."]);
});

test("saving sends the chat's lines and answers with the core's confirmation; a refusal is an error in the core's words", async () => {
  const r = recording({ ok: true, summary: "The meeting is being filed in the Library.", result: { kind: "filed" } });
  assert.equal(await saveChat({ core: r.core, projectId: async () => "p" }, "/p", ["You\thi", "Code agent\tWarning."]), "The meeting is being filed in the Library.");
  assert.deepEqual(r.calls[0].init.body, { projectId: "p", args: { file: ["You\thi", "Code agent\tWarning."] } });
  const bad = recording({ ok: false, summary: "There is no meeting to save yet." });
  await assert.rejects(saveChat({ core: bad.core, projectId: async () => "p" }, "/p", []), /no meeting to save yet/);
});

test("the model label reads the meeting role from Model routing", async () => {
  const label = (body) => meetingModelLabel({ request: async () => body });
  assert.equal(await label({ tiers: { strong: { provider: "anthropic", model: "claude-opus-5-5" } }, features: { meeting: "strong" } }), "Strong: claude-opus-5-5");
  assert.equal(await label({ tiers: {}, features: { meeting: "cheap" } }), "Cheap (not set)");
  assert.equal(await label({ tiers: { strong: { model: "x" } }, features: {} }), "Default (built-in)");
  assert.equal(await label(null), "Default (built-in)");
});

test("a refused project folder is recognised by the core's code, and allowing it posts the folder to the allowed list", async () => {
  const refused = Object.assign(new Error("not allowed"), { status: 403, code: "project_not_allowed" });
  assert.equal(needsFolderAllowed(refused), true);
  assert.equal(needsFolderAllowed(Object.assign(new Error("x"), { code: "TASK_BAD_ARG" })), false);
  assert.equal(needsFolderAllowed({ code: "project_not_allowed" }), false);
  const r = recording({ ok: true });
  await allowProjectFolder(r.core, "/p/agent-kit");
  assert.deepEqual(r.calls, [{ path: "/auth/me/repos", init: { method: "POST", body: { path: "/p/agent-kit" } } }]);
});

test("saving and the model label pass the caller's AbortSignal to the request, so an unmounted screen cancels them", async () => {
  const r = recording({ ok: true, summary: "saved" });
  const ac = new AbortController();
  await saveChat({ core: r.core, projectId: async () => "p" }, "/p", ["You\thi", "Code agent\tWarning."], ac.signal);
  assert.equal(r.calls[0].init.signal, ac.signal);
  const label = recording({ tiers: {}, features: {} });
  await meetingModelLabel(label.core, ac.signal);
  assert.equal(label.calls[0].init.signal, ac.signal);
  await meetingModelLabel(label.core);
  assert.equal("signal" in label.calls[1].init, false, "no signal given: none is passed");
});


test("an agent-to-agent meeting sends the attendee list without a question and decodes the discussion", async () => {
  const r = recording({
    taskId: "meeting.repo_status", runner: "core-route", ok: true, summary: "Overall status: OK. The meeting is being filed in the Library.", warnings: [],
    result: { turns: [{ speaker: "Moderator", text: "Status meeting for demo." }, { speaker: "Code agent", text: "Code is clean." }] },
  });
  const out = await runAgentMeeting({ core: r.core, projectId: async () => "p" }, "/p", { profiles: ['{"name":"Code agent","source":"code","folder":"","skillId":"skills/meeting-code","template":""}'] });
  assert.deepEqual(r.calls[0].init.body.args, { profiles: ['{"name":"Code agent","source":"code","folder":"","skillId":"skills/meeting-code","template":""}'] });
  assert.equal(out.filed, "Overall status: OK. The meeting is being filed in the Library.");
  assert.deepEqual(out.replies.map((x) => [x.speaker, x.text]), [["Moderator", "Status meeting for demo."], ["Code agent", "Code is clean."]]);
});
