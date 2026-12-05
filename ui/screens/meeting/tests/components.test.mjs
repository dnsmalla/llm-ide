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
const voice = (available = true) => ({ available, voiceCount: () => 2, unlock: noop, cancel: noop, speak: async () => {} });
const deps = () => ({
  run: async () => { throw new Error("not used when rendering"); },
  openLibrary: noop,
  openModelSettings: noop,
  allowProject: async () => {},
  readAgents: () => M.DEFAULT_AGENTS,
  writeAgents: noop,
  voice: voice(),
  readSound: () => M.DEFAULT_SOUND,
  writeSound: noop,
});
const view = () => M.decodeMeeting({
  ok: true,
  summary: "Overall status: Warning.",
  output: "[Moderator] Status meeting for demo.\n[Code agent] Warning. <b>3 files</b> changed.\n[Note taker] Summary: commit the files.",
  warnings: ["The usage limits set in Settings do not allow claude-opus-5-5 right now, so each agent read out its facts."],
  result: { overall: "warn", model: null, reports: [{ area: "code", status: "warn", facts: ["3 files changed."] }, { area: "graph", status: "fail", facts: [] }] },
});

test("idle with a project: a Start button and the model shortcut, no result yet", () => {
  const out = html(h(M.MeetingScreen, { active: true, projectRoot: "/p", deps: deps() }));
  assert.match(out, /Start meeting/);
  assert.match(out, /aria-label="Choose the meeting&#x27;s model in Settings, Model routing"/);
  assert.doesNotMatch(out, /mt-lines/);
  assert.doesNotMatch(out, /disabled/);
});

test("without a project the Start button is disabled and the screen says why", () => {
  const out = html(h(M.MeetingScreen, { active: true, projectRoot: null, deps: deps() }));
  assert.match(out, /<button[^>]*disabled[^>]*>Start meeting/);
  assert.match(out, /Open a project to hold a status meeting about it\./);
});

test("a finished meeting shows each status in words, the warning, the transcript as text, and who wrote it", () => {
  const out = html(h(M.MeetingScreen, { active: true, projectRoot: "/p", deps: deps(), initial: view() }));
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

test("the agents of the meeting are listed, each with a Remove button, and New agent is offered", () => {
  const out = html(h(M.MeetingScreen, { active: true, projectRoot: "/p", deps: deps() }));
  assert.match(out, /Agents in this meeting/);
  for (const name of ["Docs agent", "Code agent", "Graph agent", "Self-Heal agent"]) {
    assert.match(out, new RegExp(`aria-label="Remove ${name} from the meeting"`));
  }
  assert.equal((out.match(/class="mt-agent"/g) ?? []).length, 4);
  assert.match(out, />New agent</);
  assert.doesNotMatch(out, /Folder in the project/);
});

test("a folder agent is listed with its folder; the last agent cannot be removed", () => {
  const only = { off: ["docs", "code", "graph", "selfHeal"], custom: [{ name: "Tests", folder: "extension/tests" }] };
  const out = html(h(M.MeetingScreen, { active: true, projectRoot: "/p", deps: { ...deps(), readAgents: () => only } }));
  assert.equal((out.match(/class="mt-agent"/g) ?? []).length, 1);
  assert.match(out, /Tests<\/span><span class="mt-agent-detail">extension\/tests/);
  assert.match(out, /<button[^>]*disabled[^>]*aria-label="A meeting needs at least one agent"/);
});

test("New agent asks for a name and a folder, and offers removed built-in agents back", () => {
  const some = { off: ["graph"], custom: [] };
  const out = html(h(M.MeetingScreen, { active: true, projectRoot: "/p", deps: { ...deps(), readAgents: () => some }, initialAdding: true }));
  assert.match(out, /Add back:/);
  assert.match(out, />Graph agent<\/button>/);
  assert.match(out, /Name/);
  assert.match(out, /Folder in the project/);
  assert.match(out, />Add agent</);
});

test("without a project there is no agents block", () => {
  const out = html(h(M.MeetingScreen, { active: true, projectRoot: null, deps: deps() }));
  assert.doesNotMatch(out, /Agents in this meeting/);
});

test("sound and captions controls: both on by default, with a volume slider", () => {
  const out = html(h(M.MeetingScreen, { active: true, projectRoot: "/p", deps: deps() }));
  assert.match(out, /aria-label="Sound and captions"/);
  assert.match(out, /aria-pressed="true"[^>]*><span class="ui-chip-label">Sound<\/span>/);
  assert.match(out, /aria-pressed="true"[^>]*><span class="ui-chip-label">CC<\/span>/);
  assert.match(out, /type="range"[^>]*aria-label="Voice volume"/);
  assert.doesNotMatch(out, /Read aloud|Stop voice/, "nothing to read before a meeting");
});

test("a finished meeting can be read aloud again, and its lines are at the side as captions", () => {
  const out = html(h(M.MeetingScreen, { active: true, projectRoot: "/p", deps: deps(), initial: view() }));
  assert.match(out, />Read aloud</);
  assert.match(out, /class="mt-stage" data-captions="true"/);
  assert.match(out, /<aside class="mt-cc" aria-label="Captions">/);
  assert.equal((out.match(/class="mt-line"/g) ?? []).length, 3);
});

test("with captions off the lines are hidden and the screen says how to get them back", () => {
  const off = { ...deps(), readSound: () => ({ on: false, volume: 80, captions: false }) };
  const out = html(h(M.MeetingScreen, { active: true, projectRoot: "/p", deps: off, initial: view() }));
  assert.doesNotMatch(out, /mt-cc|class="mt-line"/);
  assert.match(out, /Captions are off\. Turn on CC to read what the agents said\./);
  assert.match(out, /aria-pressed="false"[^>]*><span class="ui-chip-label">CC<\/span>/);
  assert.doesNotMatch(out, /Read aloud/, "sound is off");
});

test("a window without speech synthesis shows captions only and says so", () => {
  const out = html(h(M.MeetingScreen, { active: true, projectRoot: "/p", deps: { ...deps(), voice: voice(false) }, initial: view() }));
  assert.match(out, /This window has no voice, so the meeting is shown as captions only\./);
  assert.doesNotMatch(out, /ui-chip-label">Sound<|Voice volume|Read aloud/);
  assert.equal((out.match(/class="mt-line"/g) ?? []).length, 3);
});

test("captions show only the lines spoken so far and mark the one being spoken", () => {
  const lines = [{ speaker: "Moderator", text: "Welcome." }, { speaker: "Docs agent", text: "All fine." }, { speaker: "Note taker", text: "Summary: fine." }];
  const out = html(h(M.Captions, { lines, revealed: 2, spoken: 1 }));
  assert.equal((out.match(/class="mt-line"/g) ?? []).length, 2);
  assert.doesNotMatch(out, /Summary: fine\./);
  assert.match(out, /aria-current="true"[^>]*>.*Docs agent/s);
  assert.equal((out.match(/aria-current/g) ?? []).length, 1);
  assert.match(html(h(M.Captions, { lines, revealed: 0, spoken: null })), /The captions appear here as the agents speak\./);
});

test("a project folder that is not allowed yet: the screen says what allowing means and offers the one step", () => {
  const out = html(h(M.MeetingScreen, { active: true, projectRoot: "/p", deps: deps(), initialNeedsAllow: true }));
  assert.match(out, /not on your allowed list yet/);
  assert.match(out, /read and edit files in this folder/);
  assert.match(out, />Allow this folder and start</);
  assert.doesNotMatch(html(h(M.MeetingScreen, { active: true, projectRoot: "/p", deps: deps() })), /Allow this folder and start/);
});

test("the screen carries the Settings scale, so the kit's buttons and fields get their sizes", () => {
  assert.match(html(h(M.MeetingScreen, { active: true, projectRoot: "/p", deps: deps() })), /<section class="mt-screen st-root"/);
});
