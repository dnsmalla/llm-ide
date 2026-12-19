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
  readModerator: () => "agent",
  writeModerator: noop,
  dictation: { available: false, start: async () => {}, stop: async () => {} },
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
  for (const name of HERE) {
    assert.match(out, new RegExp(`aria-label="Remove ${name} from the meeting"`));
    assert.match(out, new RegExp(`aria-label="Edit ${name}"`));
  }
  assert.equal(count(out, /class="mt-agent"/g), 4);
  assert.match(out, />New agent</);
  assert.doesNotMatch(out, /Folder in the project/);
  assert.match(out, /aria-label="Choose the meeting&#x27;s model in Settings, Model routing"/);
  assert.match(out, /aria-pressed="true"[^>]*><span class="ui-chip-label">Sound on<\/span>/);
  assert.match(out, /type="range"[^>]*aria-label="Voice volume"/);
  assert.match(out, /aria-label="Choose each agent&#x27;s voice in Settings, General"/);
  assert.doesNotMatch(out, /Stop voice/, "nobody is speaking");
});

test("the setup offers agent-to-agent style when the core runner is available", () => {
  const out = screen({ deps: deps({ runAgents: async () => ({ replies: [], filed: "saved" }) }) });
  assert.match(out, /aria-label="Meeting style"/);
  assert.match(out, />Agent-to-agent</);
  assert.match(out, /Start agent-to-agent meeting/);
});

test("a folder agent is listed with its folder; the last agent cannot be removed", () => {
  const only = { agents: [{ id: "custom-tests", name: "Tests", source: "folder", folder: "extension/tests", skillId: "skills/meeting-folder", template: "" }] };
  const out = screen({ deps: deps({ readAgents: () => only }) });
  assert.equal(count(out, /class="mt-agent"/g), 1);
  assert.match(out, /class="mt-agent-name">Tests<\/span><span class="mt-agent-detail">extension\/tests · meeting-folder/);
  assert.match(out, /<button[^>]*disabled[^>]*aria-label="Remove Tests \(a meeting needs at least one agent\)"/);
});

test("New agent asks for a name, an evidence source, a skill and a template", () => {
  const out = screen({ deps: deps({ readAgents: () => M.DEFAULT_AGENTS }), initialAdding: true });
  assert.match(out, /Evidence source/);
  assert.match(out, /Folder in the project/);
  assert.match(out, />Skill</);
  assert.match(out, /Output template/);
  assert.match(out, /role="dialog" aria-modal="true" aria-labelledby="mt-agent-title"/);
  assert.match(out, /class="mt-modal-backdrop"/);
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
  assert.match(out, /<li class="mt-msg" data-role="moderator">.*?<span class="mt-msg-name">Moderator<\/span><\/div><p class="mt-msg-text">The meeting is open\. Here: Docs agent, Code agent, Graph agent, Self-Heal agent\. I will ask each agent for its status\./);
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
  assert.match(out, /<div class="mt-msg-head"><span class="mt-msg-name">Code agent<\/span><span class="mt-status" data-status="warn">.*?Warning<\/span><\/div><p class="mt-msg-text">&lt;b&gt;Three&lt;\/b&gt; files wait\.<\/p>/);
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

test("the Moderator switch: the app's Moderator by default, and the hint says what each choice means", () => {
  const out = screen();
  assert.match(out, /role="group" aria-label="Who moderates the meeting">/);
  assert.match(out, /aria-pressed="true"[^>]*><span class="ui-chip-label">Agent<\/span>/);
  assert.match(out, /aria-pressed="false"[^>]*><span class="ui-chip-label">You<\/span>/);
  assert.match(out, /The app&#x27;s Moderator runs the meeting: after Start it asks every agent in turn, then closes the meeting\./);
  assert.doesNotMatch(out, /This applies to the next meeting/);
  const you = screen({ deps: deps({ readModerator: () => "user" }) });
  assert.match(you, /aria-pressed="true"[^>]*><span class="ui-chip-label">You<\/span>/);
  assert.match(you, /You are the Moderator: you open the meeting and call the agents/);
  assert.match(you, /<span class="mt-seat-name">Moderator<\/span><span class="mt-seat-turn">You<\/span>/, "the Moderator's seat is the user's");
  assert.match(screen({ initialChat: chat(), deps: deps({ readModerator: () => "user" }) }), /This applies to the next meeting\./, "a meeting keeps the Moderator it started with");
});

test("with the user as Moderator: a note opens the meeting, the user's messages carry the name Moderator, and the app's Moderator never speaks", () => {
  const start = { type: "start", attendees: HERE, moderator: "user" };
  const mine = (...actions) => [start, ...actions].reduce(M.chatReducer, M.EMPTY_CHAT);
  const youDeps = deps({ readModerator: () => "user" });
  const opened = screen({ deps: youDeps, initialChat: mine() });
  assert.match(opened, /<li class="mt-msg" data-role="note"><span class="mt-msg-note">You are the Moderator\. Here: Docs agent, Code agent, Graph agent, Self-Heal agent\./);
  assert.equal(count(opened, /data-role="moderator"/g), 0, "no Moderator bubble of the app");
  const asked = screen({ deps: youDeps, initialChat: mine({ type: "ask", text: "hello", to: null }) });
  assert.match(asked, /<li class="mt-msg" data-role="user"><div class="mt-bubble"><div class="mt-msg-head"><span class="mt-msg-name">Moderator<\/span><\/div>hello<\/div><\/li>/);
  assert.match(asked, /<li class="mt-msg" data-role="waiting"><span class="mt-typing">Finding who should answer/, "no icon: nobody of the app has the turn");
  assert.equal(count(asked, /class="mt-seat" data-turn="asked"/g), 0);
  const unclear = screen({ deps: youDeps, initialChat: mine({ type: "ask", text: "hello", to: null }, { type: "reply", reply: reply({ speaker: "Moderator", status: null, facts: [], text: "Who should answer?", model: null }) }) });
  assert.match(unclear, /<li class="mt-msg" data-role="note"><span class="mt-msg-note">Who should answer\?<\/span><\/li>/);
  // In the meeting the app's Moderator opens, the user's bubble has no name of its own.
  assert.match(screen({ initialChat: chat({ type: "ask", text: "hello", to: null }) }), /<li class="mt-msg" data-role="user"><div class="mt-bubble">hello<\/div><\/li>/);
});

test("the agent editor is shared with the AI Office, not local to the meeting screen", async () => {
  const { readFileSync } = await import("node:fs");
  const screen = readFileSync(new URL("../MeetingScreen.tsx", import.meta.url), "utf8");
  const editor = readFileSync(new URL("../AgentEditor.tsx", import.meta.url), "utf8");
  assert.match(editor, /export function AgentDialog/);
  assert.match(screen, /from "\.\/AgentEditor\.tsx"/);
  assert.doesNotMatch(screen, /function AgentDialog/);
});

test("the microphone: a Speak button beside the message box where the host has Dictation, none elsewhere", () => {
  const dictation = { available: true, start: async () => {}, stop: async () => {} };
  const out = screen({ deps: deps({ dictation }), initialChat: chat() });
  assert.match(out, /<button type="button" class="st-btn mt-mic" aria-pressed="false" aria-label="Speak your message: macOS Dictation writes it into the box">Speak<\/button>/);
  assert.ok(out.indexOf("mt-mic") > out.indexOf("<textarea") && out.indexOf("mt-mic") < out.indexOf(">Send<"), "between the box and Send");
  assert.match(screen({ deps: deps({ dictation }), initialChat: chat({ type: "ask", text: "status?", to: "Code agent" }) }), /class="st-btn mt-mic"[^>]*disabled=""/, "not while an agent is asked");
  assert.doesNotMatch(screen({ initialChat: chat() }), /mt-mic/);
  assert.doesNotMatch(screen({ deps: deps({ dictation }) }), /mt-mic/, "no message box before the meeting starts");
});

const roster = (id, name) => ({ agents: [{ id, name, source: "docs", folder: "", skillId: "skills/meeting-docs", template: "" }] });

test("a shared roster change refreshes an idle meeting at once and waits while a meeting is open", () => {
  const start = M.DEFAULT_AGENTS;
  const first = roster("custom-first", "First");
  const second = roster("custom-second", "Second");
  const idle = M.applyRosterChange("idle", start, first);
  assert.equal(idle.agents, first, "an idle meeting takes the new roster");
  assert.equal(idle.pending, null);
  const running = M.applyRosterChange("open", start, first);
  assert.equal(running.agents, start, "the open meeting keeps its starting roster");
  assert.equal(running.pending, first, "the first change waits for the close");
  const latest = M.applyRosterChange("open", running.agents, second);
  assert.equal(latest.agents, start);
  assert.equal(latest.pending, second, "the latest change wins while the meeting runs");
  const stillOpen = M.applyRosterPhase("open", latest.agents, latest.pending);
  assert.equal(stillOpen.agents, start);
  assert.equal(stillOpen.pending, second);
  const closed = M.applyRosterPhase("ended", latest.agents, latest.pending);
  assert.equal(closed.agents, second, "the latest roster is applied after the meeting closes");
  assert.equal(closed.pending, null);
  const nothingPending = M.applyRosterPhase("ended", start, null);
  assert.equal(nothingPending.agents, start);
  assert.equal(nothingPending.pending, null);
});

test("MeetingScreen subscribes to the shared roster and holds it while a meeting is open", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../MeetingScreen.tsx", import.meta.url), "utf8");
  assert.match(src, /import \{[^}]*subscribeAgents[^}]*\} from "\.\/agents\.ts"/);
  assert.match(src, /return subscribeAgents\(projectRoot, \(next\) => \{/);
  assert.match(src, /const held = applyRosterChange\(phaseRef\.current, agentsRef\.current, next\)/);
  assert.match(src, /pendingRoster\.current = held\.pending/);
  assert.match(src, /const held = applyRosterPhase\(chat\.phase, agentsRef\.current, pendingRoster\.current\)/);
  assert.match(src, /\}, \[projectRoot\]\);/, "the subscription belongs to the project");
});

test("an office start request waits for the Agent tab, restarts an ended meeting, and runs once per increase", () => {
  const root = "/work/demo";
  assert.deepEqual(M.takeStartRequest(0, 1, false, root, "idle", false), { seen: 0, start: "none" }, "inactive leaves the request pending");
  assert.deepEqual(M.takeStartRequest(0, 1, false, root, "ended", false), { seen: 0, start: "none" }, "inactive leaves an ended restart pending");
  assert.deepEqual(M.takeStartRequest(0, 1, true, root, "idle", false), { seen: 1, start: "now" });
  assert.deepEqual(M.takeStartRequest(0, 1, true, root, "ended", false), { seen: 1, start: "new" }, "an ended meeting is started again");
  assert.deepEqual(M.takeStartRequest(0, 1, true, root, "open", false), { seen: 1, start: "none" }, "an open meeting consumes the request");
  assert.deepEqual(M.takeStartRequest(0, 1, true, root, "idle", true), { seen: 1, start: "none" }, "a busy auto meeting consumes the request");
  assert.deepEqual(M.takeStartRequest(1, 1, true, root, "idle", false), { seen: 1, start: "none" }, "the same request runs once");
  assert.deepEqual(M.takeStartRequest(1, 2, true, root, "idle", false), { seen: 2, start: "now" }, "a new increase runs");
  assert.deepEqual(M.takeStartRequest(0, 1, true, root, "idle", false, true), { seen: 0, start: "none" }, "a save in flight keeps the request pending");
  assert.deepEqual(M.takeStartRequest(0, 1, true, root, "idle", false, false), { seen: 1, start: "now" }, "no save in flight starts");
  assert.deepEqual(M.takeStartRequest(0, 1, true, null, "idle", false), { seen: 1, start: "none" }, "no project consumes the request");
});

test("MeetingScreen consumes an office start request only after the Agent tab is active and restarts an ended meeting", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../MeetingScreen.tsx", import.meta.url), "utf8");
  assert.match(src, /const next = takeStartRequest\(startRequestSeen\.current, startRequest \?\? 0, active, projectRoot, chat\.phase, autoBusy, saved\?\.state === "saving"\);/);
  assert.match(src, /startRequestSeen\.current = next\.seen;/);
  assert.match(src, /if \(next\.start === "new"\) dispatch\(\{ type: "reset" \}\);/);
  assert.match(src, /startRef\.current\(\);/);
});
