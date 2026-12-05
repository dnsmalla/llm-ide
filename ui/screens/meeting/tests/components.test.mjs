import { test, before } from "node:test";
import assert from "node:assert/strict";
import { loadEntry, react, server } from "./helpers.mjs";

let M;
let h;
let html;
before(async () => {
  M = await loadEntry();
  h = react().createElement;
  html = server().renderToStaticMarkup;
});

const noop = () => {};
const deps = { run: async () => { throw new Error("not used when rendering"); }, openLibrary: noop, openModelSettings: noop };
const view = () => M.decodeMeeting({
  ok: true,
  summary: "Overall status: Warning.",
  output: "[Moderator] Status meeting for demo.\n[Code agent] Warning. <b>3 files</b> changed.\n[Note taker] Summary: commit the files.",
  warnings: ["The usage limits set in Settings do not allow claude-opus-5-5 right now, so each agent read out its facts."],
  result: { overall: "warn", model: null, reports: [{ area: "code", status: "warn", facts: ["3 files changed."] }, { area: "graph", status: "fail", facts: [] }] },
});

test("idle with a project: a Start button and the model shortcut, no result yet", () => {
  const out = html(h(M.MeetingScreen, { active: true, projectRoot: "/p", deps }));
  assert.match(out, /Start meeting/);
  assert.match(out, /aria-label="Choose the meeting&#x27;s model in Settings, Model routing"/);
  assert.doesNotMatch(out, /mt-lines/);
  assert.doesNotMatch(out, /disabled/);
});

test("without a project the Start button is disabled and the screen says why", () => {
  const out = html(h(M.MeetingScreen, { active: true, projectRoot: null, deps }));
  assert.match(out, /<button[^>]*disabled[^>]*>Start meeting/);
  assert.match(out, /Open a project to hold a status meeting about it\./);
});

test("a finished meeting shows each status in words, the warning, the transcript as text, and who wrote it", () => {
  const out = html(h(M.MeetingScreen, { active: true, projectRoot: "/p", deps, initial: view() }));
  assert.match(out, /data-status="warn"[^>]*>.*Overall.*Warning/s);
  assert.match(out, /data-status="fail"[^>]*>.*Graph.*Failing/s);
  assert.match(out, /do not allow claude-opus-5-5 right now/);
  assert.equal((out.match(/class="mt-line"/g) ?? []).length, 3);
  assert.match(out, /&lt;b&gt;3 files&lt;\/b&gt; changed\./, "transcript text is never markup");
  assert.match(out, /data-speaker="notes"/);
  assert.match(out, /No model wrote this meeting: each agent read out its facts\./);
  assert.match(out, /Start a new meeting/);
  assert.match(out, /Open Library/);
});
