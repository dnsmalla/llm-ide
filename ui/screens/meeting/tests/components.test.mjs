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
const voice = (available = true) => ({ available, voices: () => [], onVoicesChanged: () => noop, voiceCount: () => 2, unlock: noop, cancel: noop, speak: async () => {} });
const deps = (over = {}) => ({
  ask: async () => { throw new Error("not used when rendering"); },
  save: async () => "saved",
  modelLabel: async () => "Strong: claude-opus-5-5",
  allowProject: async () => {},
  openLibrary: noop,
  openModelSettings: noop,
  openVoiceSettings: noop,
  readAgents: () => M.DEFAULT_AGENTS,
  writeAgents: noop,
  voice: voice(),
  readSound: () => M.DEFAULT_SOUND,
  writeSound: noop,
  readVoices: () => ({}),
  ...over,
});
const HERE = ["Docs agent", "Code agent", "Graph agent", "Self-Heal agent"];
const reply = (over = {}) => ({ speaker: "Code agent", status: "warn", facts: ["3 files changed."], text: "Warning. <b>Three</b> files wait.", model: "claude-haiku-5-5", note: null, ...over });
const chat = (...actions) => [{ type: "start", attendees: HERE }, ...actions].reduce(M.chatReducer, M.EMPTY_CHAT);
const screen = (props = {}) => html(h(M.MeetingScreen, { active: true, projectRoot: "/work/demo", deps: deps(), ...props }));
const count = (out, re) => (out.match(re) ?? []).length;

test("two panels, the setup and the chat; before the user starts there is only the Start button", () => {
  const out = screen();
  assert.match(out, /<section class="mt-screen st-root" aria-label="Agent meeting">/, "the Settings scale gives the kit's buttons and fields their sizes");
  assert.match(out, /<aside class="mt-setup" aria-label="Meeting setup">/);
  assert.match(out, /<div class="mt-chat" aria-label="Meeting chat">/);
  assert.ok(out.indexOf("mt-setup") < out.indexOf("mt-chat"), "the setup comes first");
  assert.match(out, /data-phase="idle">Not started</);
  assert.match(out, />Start meeting</);
  assert.match(out, /Nothing runs before you start\./);
  assert.doesNotMatch(out, /mt-log|mt-compose|End meeting|Save to Library/);
});

test("without a project the Start button is disabled, the screen says why, and there is no agents card", () => {
  const out = screen({ projectRoot: null });
  assert.match(out, /<button[^>]*disabled[^>]*>Start meeting/);
  assert.match(out, /Open a project to hold a meeting about it\./);
  assert.match(out, />No project open</);
  assert.doesNotMatch(out, /mt-agent-list/);
});

test("the setup shows the project, each agent with Remove, the model with its shortcut, and the voice controls", () => {
  const out = screen();
  assert.match(out, /class="mt-value">demo</, "the project folder's name");
  for (const name of HERE) assert.match(out, new RegExp(`aria-label="Remove ${name} from the meeting"`));
  assert.equal(count(out, /class="mt-agent"/g), 4);
  assert.match(out, />New agent</);
  assert.doesNotMatch(out, /Folder in the project/);
  assert.match(out, /aria-label="Choose the meeting&#x27;s model in Settings, Model routing"/);
  assert.match(out, /aria-pressed="true"[^>]*><span class="ui-chip-label">Sound on<\/span>/);
  assert.match(out, /type="range"[^>]*aria-label="Voice volume"/);
  assert.match(out, /aria-label="Choose each agent&#x27;s voice in Settings, General"/);
  assert.doesNotMatch(out, /Stop voice/, "nobody is speaking");
});

test("a folder agent is listed with its folder; the last agent cannot be removed", () => {
  const only = { off: ["docs", "code", "graph", "selfHeal"], custom: [{ name: "Tests", folder: "extension/tests" }] };
  const out = screen({ deps: deps({ readAgents: () => only }) });
  assert.equal(count(out, /class="mt-agent"/g), 1);
  assert.match(out, /class="mt-agent-name">Tests<\/span><span class="mt-agent-detail">extension\/tests/);
  assert.match(out, /<button[^>]*disabled[^>]*aria-label="Remove Tests \(a meeting needs at least one agent\)"/);
});

test("New agent asks for a name and a folder, and offers removed built-in agents back", () => {
  const out = screen({ deps: deps({ readAgents: () => ({ off: ["graph"], custom: [] }) }), initialAdding: true });
  assert.match(out, /Add back:/);
  assert.match(out, />Graph agent<\/button>/);
  assert.match(out, /Folder in the project/);
  assert.match(out, />Add agent</);
});

test("the room, under the setup's cards, shows the Moderator and every agent as an icon; nobody has the turn yet", () => {
  const out = screen();
  assert.match(out, /<ul class="mt-room" aria-label="In the room">/);
  assert.ok(out.indexOf("mt-setup-body") < out.indexOf("mt-room-card"), "the room is the lowest part of the setup");
  assert.equal(count(out, /class="mt-seat" data-turn="idle"/g), 5);
  const room = out.slice(out.indexOf('class="mt-room"'), out.indexOf("</ul>", out.indexOf('class="mt-room"')));
  assert.deepEqual([...room.matchAll(/aria-hidden="true">([^<]+)<\/span><span class="mt-seat-name">([^<]+)</g)].map((m) => [m[1], m[2]]),
    [["M", "Moderator"], ["D", "Docs agent"], ["C", "Code agent"], ["G", "Graph agent"], ["SH", "Self-Heal agent"]]);
});

test("Room: the icon and the seat of the agent whose turn it is change colour, and say Answering or Speaking", () => {
  const people = ["Moderator", "Docs agent", "Code agent"].map((name, tone) => ({ name, tone }));
  const out = html(h(M.Room, { people, turnOf: (name) => (name === "Docs agent" ? "speaking" : name === "Code agent" ? "asked" : "idle") }));
  assert.match(out, /<li class="mt-seat" data-turn="speaking"><span class="mt-avatar" data-tone="1" data-turn="speaking" data-large="true" aria-hidden="true">D<\/span><span class="mt-seat-name">Docs agent<\/span><span class="mt-seat-turn">Speaking<\/span>/);
  assert.match(out, /<li class="mt-seat" data-turn="asked"><span class="mt-avatar" data-tone="2" data-turn="asked"[^>]*>C<\/span><span class="mt-seat-name">Code agent<\/span><span class="mt-seat-turn">Answering<\/span>/);
  assert.match(out, /<li class="mt-seat" data-turn="idle"><span class="mt-avatar" data-tone="0" data-turn="idle"[^>]*>M<\/span><span class="mt-seat-name">Moderator<\/span><span class="mt-seat-turn"><\/span>/);
});

test("an open meeting: the Moderator has opened it, and the user can call an agent with a button or a message", () => {
  const out = screen({ initialChat: chat() });
  assert.match(out, /data-phase="open">In progress</);
  assert.match(out, /<li class="mt-msg" data-role="moderator">.*?<span class="mt-msg-name">Moderator<\/span><\/div><p class="mt-msg-text">The meeting is open\. Here: Docs agent, Code agent, Graph agent, Self-Heal agent\. Nobody speaks until you ask/);
  assert.equal(count(out, /data-role="agent"/g), 0, "no agent has spoken: nobody was called");
  for (const name of HERE) assert.match(out, new RegExp(`<button type="button" class="st-btn">Ask ${name}</button>`));
  assert.match(out, /<button type="button" class="st-btn">Ask everyone<\/button>/);
  assert.match(out, /<div class="mt-log" role="log" aria-label="Messages"><ol class="mt-msgs">/, "the messages stay a list inside the log");
  assert.match(out, /<textarea[^>]*aria-label="Your message to the agents"/);
  assert.match(out, /<button[^>]*disabled[^>]*>Send</, "nothing to send yet");
  assert.match(out, />End meeting</);
});

test("an agent's reply opens with its name and its status, then the answer as plain text, its evidence and who wrote it", () => {
  const out = screen({ initialChat: chat({ type: "ask", text: "Code agent, what is your status?", to: "Code agent" }, { type: "reply", reply: reply() }) });
  assert.match(out, /<li class="mt-msg" data-role="user"><div class="mt-bubble">Code agent, what is your status\?<\/div><\/li>/);
  assert.match(out, /<div class="mt-msg-head"><span class="mt-msg-name">Code agent<\/span><span class="mt-status" data-status="warn">.*?Warning<\/span><\/div><p class="mt-msg-text">Warning\. &lt;b&gt;Three&lt;\/b&gt; files wait\.<\/p>/);
  assert.match(out, /<summary>Evidence<\/summary><ul><li>3 files changed\.<\/li><\/ul>/);
  assert.match(out, /Written by claude-haiku-5-5\./);
  assert.doesNotMatch(out, /data-role="waiting"/);
});

test("a reply no model wrote says why, and the Moderator's reply opens with its name too, without a status", () => {
  const note = "The model could not be reached, so Code agent read out its facts.";
  const facts = screen({ initialChat: chat({ type: "ask", text: "status?", to: "Code agent" }, { type: "reply", reply: reply({ model: null, note }) }) });
  assert.match(facts, /class="mt-msg-foot">The model could not be reached, so Code agent read out its facts\.</);
  assert.doesNotMatch(facts, /Written by/);
  const who = screen({ initialChat: chat({ type: "ask", text: "hello", to: null }, { type: "reply", reply: reply({ speaker: "Moderator", status: null, facts: [], text: "Who should answer?", model: null }) }) });
  assert.match(who, /<div class="mt-msg-head"><span class="mt-msg-name">Moderator<\/span><\/div><p class="mt-msg-text">Who should answer\?<\/p><\/div><\/li><\/ol>/);
});

test("while an agent is asked: a waiting row with Stop, its seat has the turn, and the agents cannot be changed", () => {
  const out = screen({ initialChat: chat({ type: "ask", text: "Code agent, what is your status?", to: "Code agent" }) });
  assert.match(out, /<li class="mt-msg" data-role="waiting">.*Code agent is checking.*>Stop<\/button><\/li>/s);
  assert.equal(count(out, /<button type="button" class="st-btn" disabled="">Ask /g), 5, "no second question while one waits");
  assert.match(out, /<li class="mt-seat" data-turn="asked"><span class="mt-avatar" data-tone="2" data-turn="asked"[^>]*>C<\/span><span class="mt-seat-name">Code agent<\/span><span class="mt-seat-turn">Answering</);
  assert.equal(count(out, /class="mt-seat" data-turn="idle"/g), 4);
  assert.equal(count(out, /<button[^>]*disabled=""[^>]*aria-label="Remove /g), 4);
  const unnamed = screen({ initialChat: chat({ type: "ask", text: "anything wrong?", to: null }) });
  assert.match(unnamed, /Finding who should answer/);
  assert.match(unnamed, /<li class="mt-seat" data-turn="asked">(?:(?!<\/li>).)*Moderator/, "the Moderator works out who is meant");
});

test("an ended meeting is saved only when the user says so, and only when something was said", () => {
  const out = screen({ initialChat: chat({ type: "ask", text: "status?", to: "Code agent" }, { type: "reply", reply: reply() }, { type: "end" }) });
  assert.match(out, /data-phase="ended">Ended</);
  assert.match(out, /It is saved only if you save it\./);
  assert.match(out, />Save to Library</);
  assert.match(out, /<button type="button" class="st-btn">New meeting</);
  assert.doesNotMatch(out, /mt-compose|End meeting|Open Library/);
  const many = Array.from({ length: 101 }, () => [{ type: "ask", text: "status?", to: "Code agent" }, { type: "reply", reply: reply() }]).flat();
  assert.match(screen({ initialChat: chat(...many, { type: "end" }) }), /Only its first 200 messages can be saved\./, "a longer chat says what is saved");
  const empty = screen({ initialChat: chat({ type: "end" }) });
  assert.match(empty, /Nothing was asked, so there is nothing to save\./);
  assert.doesNotMatch(empty, /Save to Library/);
});

test("a project folder that is not allowed yet: the screen says what allowing means and offers the one step", () => {
  const out = screen({ initialChat: chat(), initialNeedsAllow: true });
  assert.match(out, /not on your allowed list yet/);
  assert.match(out, /read and edit files in this folder/);
  assert.match(out, />Allow this folder and ask again</);
  assert.doesNotMatch(screen({ initialChat: chat() }), /Allow this folder/);
});

test("a window without speech synthesis says the agents answer in text only", () => {
  const out = screen({ deps: deps({ voice: voice(false) }) });
  assert.match(out, /This window has no voice, so the agents answer in text only\./);
  assert.doesNotMatch(out, /Voice volume|ui-chip-label">Sound/);
});
