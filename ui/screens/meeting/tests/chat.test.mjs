import { test } from "node:test";
import assert from "node:assert/strict";
import { EMPTY_CHAT, MAX_HISTORY_LINES, MAX_SAVED_LINES, chatReducer, decodeReply, forEveryone, historyLines, initials, spokenText, transcriptLines, worthSaving } from "../chat.ts";
import { taskById } from "../../tasks/model.ts";

const reply = (over = {}) => ({ speaker: "Code agent", status: "warn", facts: ["3 files changed."], text: "Warning. Three files wait.", model: "claude-haiku-5-5", note: null, ...over });
const run = (...actions) => actions.reduce(chatReducer, EMPTY_CHAT);

test("nothing happens before the user starts: questions and replies are ignored while the meeting is not open", () => {
  assert.equal(chatReducer(EMPTY_CHAT, { type: "ask", text: "hi", to: null }), EMPTY_CHAT);
  assert.equal(chatReducer(EMPTY_CHAT, { type: "reply", reply: reply() }), EMPTY_CHAT);
  assert.equal(chatReducer(EMPTY_CHAT, { type: "end" }), EMPTY_CHAT);
  assert.deepEqual([EMPTY_CHAT.phase, EMPTY_CHAT.messages.length, EMPTY_CHAT.waiting], ["idle", 0, null]);
});

test("start opens the meeting with the Moderator saying who is here and that nobody speaks until asked", () => {
  const s = run({ type: "start", attendees: ["Docs agent", "Tests"] });
  assert.equal(s.phase, "open");
  assert.equal(s.waiting, null);
  assert.deepEqual(s.messages.map((m) => [m.id, m.role, m.speaker]), [[1, "moderator", "Moderator"]]);
  assert.match(s.messages[0].text, /^The meeting is open\. Here: Docs agent, Tests\. I will ask each agent for its status\./);
});

test("a question waits for its answer; a second question is not taken meanwhile; the answer carries status and evidence", () => {
  let s = run({ type: "start", attendees: ["Code agent"] }, { type: "ask", text: "Code agent, status?", to: null });
  assert.equal(s.waiting, "the agents");
  assert.deepEqual(s.messages.at(-1), { id: 2, role: "user", speaker: "You", text: "Code agent, status?", status: null, facts: [], model: null, note: null });
  assert.equal(chatReducer(s, { type: "ask", text: "another", to: null }), s);
  s = chatReducer(s, { type: "reply", reply: reply() });
  assert.equal(s.waiting, null);
  assert.deepEqual(s.messages.at(-1), { id: 3, role: "agent", speaker: "Code agent", text: "Warning. Three files wait.", status: "warn", facts: ["3 files changed."], model: "claude-haiku-5-5", note: null });
  assert.equal(chatReducer(run({ type: "start", attendees: ["Docs agent"] }, { type: "ask", text: "x", to: "Docs agent" }), { type: "failed" }).waiting, null);
  assert.equal(run({ type: "start", attendees: ["Docs agent"] }, { type: "ask", text: "x", to: "Docs agent" }).waiting, "Docs agent");
});

test("the Moderator's answer is a moderator message; ending stops the wait and closes the meeting; reset clears it", () => {
  let s = run({ type: "start", attendees: ["Docs agent"] }, { type: "ask", text: "hello", to: null }, { type: "reply", reply: reply({ speaker: "Moderator", status: null, facts: [], text: "Who should answer?", model: null }) });
  assert.equal(s.messages.at(-1).role, "moderator");
  s = chatReducer(chatReducer(s, { type: "ask", text: "docs?", to: null }), { type: "end" });
  assert.deepEqual([s.phase, s.waiting], ["ended", null]);
  assert.equal(chatReducer(s, { type: "reply", reply: reply() }), s, "a late answer after the end is dropped");
  assert.equal(chatReducer(s, { type: "reset" }), EMPTY_CHAT);
});

test("decodeReply reads the task's answer and refuses a failed or empty one in the task's words", () => {
  const answer = { ok: true, summary: "x", output: "[Code agent] Warning. Three files wait.", warnings: ["The model could not be reached, so Code agent read out its facts."],
    result: { kind: "reply", speaker: "Code agent", area: "code", status: "warn", facts: ["3 files changed.", 7], text: "Warning. Three files wait.", model: null } };
  assert.deepEqual(decodeReply(answer), { speaker: "Code agent", status: "warn", facts: ["3 files changed."], text: "Warning. Three files wait.", model: null, note: "The model could not be reached, so Code agent read out its facts." });
  assert.equal(decodeReply({ ...answer, warnings: [], result: { ...answer.result, status: "weird", model: "m" } }).status, null);
  assert.throws(() => decodeReply({ ok: false, summary: "Ask the agents a question." }), /Ask the agents a question/);
  assert.throws(() => decodeReply({ ok: true, result: { speaker: "", text: "" } }), /empty answer/);
  assert.throws(() => decodeReply(null), /no answer/);
});

test("the voice says the speaker's name first; the saved lines are speaker, tab, one-line text", () => {
  assert.equal(spokenText({ speaker: "Docs agent", text: "OK. All links work." }), "Docs agent. OK. All links work.");
  const s = run({ type: "start", attendees: ["Code agent"] }, { type: "ask", text: "Code agent,\n status?", to: null }, { type: "reply", reply: reply() });
  assert.deepEqual(transcriptLines(s.messages).slice(1), ["You\tCode agent, status?", "Code agent\tWarning. Three files wait."]);
  assert.equal(worthSaving(s.messages), true);
  assert.equal(worthSaving(run({ type: "start", attendees: ["Code agent"] }).messages), false);
  const long = Array.from({ length: MAX_SAVED_LINES + 5 }, (_, i) => ({ ...s.messages[1], id: i + 1 }));
  assert.equal(transcriptLines(long).length, MAX_SAVED_LINES, "the core files no more lines than this");
});

test("initials make a short avatar from any name", () => {
  assert.deepEqual(["Docs agent", "Self-Heal agent", "iOS app", "Tests", "Moderator", "You", "  "].map(initials), ["D", "SH", "IA", "T", "M", "Y", "?"]);
});

test("a question asked again because it got no answer is written once; after an answer it is a new question", () => {
  const ask = { type: "ask", text: "Code agent, status?", to: "Code agent" };
  let s = run({ type: "start", attendees: ["Code agent"] }, ask, { type: "failed" }, ask);
  assert.equal(s.waiting, "Code agent");
  assert.equal(s.messages.filter((m) => m.role === "user").length, 1);
  s = chatReducer(chatReducer(s, { type: "reply", reply: reply() }), ask);
  assert.equal(s.messages.filter((m) => m.role === "user").length, 2);
});

test("with the user as Moderator: a note opens the meeting, the user speaks as Moderator, and the app's own Moderator line is a note", () => {
  let s = run({ type: "start", attendees: ["Code agent"], moderator: "user" });
  assert.deepEqual([s.phase, s.moderator, s.messages.length], ["open", "user", 1]);
  assert.deepEqual([s.messages[0].role, s.messages[0].speaker], ["note", ""]);
  assert.match(s.messages[0].text, /^You are the Moderator\. Here: Code agent\./);
  s = chatReducer(s, { type: "ask", text: "hello", to: null });
  assert.deepEqual([s.messages.at(-1).role, s.messages.at(-1).speaker], ["user", "Moderator"]);
  s = chatReducer(s, { type: "reply", reply: reply({ speaker: "Moderator", status: null, facts: [], text: "Who should answer?", model: null }) });
  assert.deepEqual([s.messages.at(-1).role, s.messages.at(-1).speaker, s.messages.at(-1).text], ["note", "", "Who should answer?"]);
  s = chatReducer(chatReducer(s, { type: "ask", text: "Code agent, status?", to: null }), { type: "reply", reply: reply() });
  assert.deepEqual(transcriptLines(s.messages), ["Moderator\thello", "Moderator\tCode agent, status?", "Code agent\tWarning. Three files wait."], "notes are not saved");
  assert.equal(run({ type: "start", attendees: ["Code agent"] }).moderator, "agent", "the app's Moderator unless the user chose otherwise");
  assert.equal(chatReducer(s, { type: "reset" }), EMPTY_CHAT);
});

test("a question of the app's Moderator is the Moderator's line, and a meeting it ran alone is worth saving", () => {
  const ask = { type: "ask", text: "Code agent, what is your status?", to: "Code agent", by: "moderator" };
  let s = run({ type: "start", attendees: ["Code agent"] }, ask);
  assert.deepEqual([s.messages.at(-1).role, s.messages.at(-1).speaker, s.waiting], ["moderator", "Moderator", "Code agent"]);
  assert.equal(chatReducer(chatReducer(s, { type: "failed" }), ask).messages.length, s.messages.length, "asked again, written once");
  s = chatReducer(s, { type: "reply", reply: reply() });
  assert.equal(transcriptLines(s.messages)[1], "Moderator\tCode agent, what is your status?");
  assert.equal(s.messages.some((m) => m.role === "user"), false);
  assert.equal(worthSaving(s.messages), true);
});

test("a question to the whole room goes round the table; a question to one agent does not", () => {
  for (const q of ["What do you all think?", "Everyone, is the project healthy?", "Can each of you give an update?", "Let's go round the table.", "Everybody happy?"]) {
    assert.equal(forEveryone(q), true, q);
  }
  for (const q of ["Code agent, what is uncommitted?", "Is the graph fresh?", "What is your status?", "Are all links fine?"]) {
    assert.equal(forEveryone(q), false, q);
  }
});

test("in a round the question is on screen once: the next agent's turn only changes who is waited for", () => {
  let s = run({ type: "start", attendees: ["Docs agent", "Code agent"] }, { type: "ask", text: "What do you all think?", to: null });
  s = chatReducer(s, { type: "reply", reply: reply({ speaker: "Moderator", status: null, facts: [], text: "Let's go round the table." }) });
  const before = s.messages.length;
  s = chatReducer(s, { type: "ask", text: "What do you all think?", to: "Docs agent", silent: true });
  assert.deepEqual([s.messages.length, s.waiting], [before, "Docs agent"]);
  s = chatReducer(s, { type: "reply", reply: reply({ speaker: "Docs agent" }) });
  s = chatReducer(s, { type: "ask", text: "What do you all think?", to: "Code agent", silent: true });
  assert.deepEqual([s.messages.length, s.waiting], [before + 1, "Code agent"]);
  assert.equal(s.messages.filter((m) => m.text === "What do you all think?").length, 1);
});

test("an agent hears no more lines than the core accepts", () => {
  assert.equal(taskById("meeting.repo_status")?.runner?.args?.history?.maxItems, MAX_HISTORY_LINES);
});

test("a question that names an agent is that agent's, even with 'everyone' in it; 'the rest of you' goes round", () => {
  const here = ["Docs agent", "Code agent"];
  assert.equal(forEveryone("Everyone's docs are stale, right, Docs agent?", here), false);
  assert.equal(forEveryone("What do the rest of you think?", here), true);
  assert.equal(forEveryone("Anyone else?", here), true);
  assert.equal(forEveryone("What do you all think about the codebase?", here), true, "a word inside another agent's name is not a mention");
});

test("with the user as Moderator the round's first turn still names the agent it waits for", () => {
  let s = run({ type: "start", attendees: ["Docs agent", "Code agent"], moderator: "user" }, { type: "ask", text: "What do you all think?", to: null });
  assert.equal(s.waiting, "the agents");
  s = chatReducer(s, { type: "ask", text: "What do you all think?", to: "Docs agent", silent: true });
  assert.equal(s.waiting, "Docs agent");
  assert.equal(chatReducer(EMPTY_CHAT, { type: "ask", text: "x", to: "Docs agent", silent: true }), EMPTY_CHAT, "nothing before the meeting is open");
});

test("the saved and heard lines keep each agent's checked status; history is the newest lines of a long chat", () => {
  let s = run({ type: "start", attendees: ["Code agent"] }, { type: "ask", text: "Status?", to: "Code agent" });
  s = chatReducer(s, { type: "reply", reply: reply({ text: "Three files wait to be committed." }) });
  assert.equal(transcriptLines(s.messages).at(-1), "Code agent\t(Warning) Three files wait to be committed.");
  s = chatReducer(chatReducer(s, { type: "ask", text: "Again?", to: "Code agent" }), { type: "reply", reply: reply() });
  assert.equal(transcriptLines(s.messages).at(-1), "Code agent\tWarning. Three files wait.", "a read-out answer already opens with the word");
  s = chatReducer(chatReducer(s, { type: "ask", text: "Third?", to: "Code agent" }), { type: "reply", reply: reply({ text: "(Warning) Already labelled." }) });
  assert.equal(transcriptLines(s.messages).at(-1), "Code agent\t(Warning) Already labelled.", "an existing status prefix is not doubled");
  const long = Array.from({ length: MAX_SAVED_LINES + 30 }, (_, i) => ({ ...s.messages[1], id: i + 1, text: `line ${i}` }));
  const heard = historyLines(long);
  assert.equal(heard.length, MAX_HISTORY_LINES);
  assert.equal(heard.at(-1), `You\tline ${MAX_SAVED_LINES + 29}`, "past the saved-lines cap the history still moves on");
});
