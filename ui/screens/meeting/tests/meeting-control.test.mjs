// The AI Office's control channel for the Agent meeting (meeting-control.ts): one command per click, run only when valid.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { officeMeetingActions, takeCommand } from "../meeting-control.ts";

const status = (over = {}) => ({ phase: "open", busy: false, canSave: false, saving: false, saved: false, ...over });
const cmd = (seq, kind) => ({ seq, kind });

test("a command is taken once: a stale or repeated sequence number is ignored and nothing runs", () => {
  const open = status();
  assert.deepEqual(takeCommand(0, undefined, open, "/p"), { seen: 0, run: null }, "no command");
  assert.deepEqual(takeCommand(3, cmd(3, "end"), open, "/p"), { seen: 3, run: null }, "already seen");
  assert.deepEqual(takeCommand(3, cmd(2, "end"), open, "/p"), { seen: 3, run: null }, "older than the seen one");
  assert.deepEqual(takeCommand(0, cmd(1, "end"), open, "/p"), { seen: 1, run: "end" }, "a new command runs");
});

test("an invalid command is still consumed, so it never runs later when the meeting changes", () => {
  const idle = status({ phase: "idle" });
  const taken = takeCommand(0, cmd(5, "end"), idle, "/p");
  assert.deepEqual(taken, { seen: 5, run: null });
  assert.equal(takeCommand(taken.seen, cmd(5, "end"), status(), "/p").run, null, "the same command stays consumed once the meeting is open");
});

test("end runs only while a meeting is open, even when an agent is answering", () => {
  assert.equal(takeCommand(0, cmd(1, "end"), status(), "/p").run, "end");
  assert.equal(takeCommand(0, cmd(1, "end"), status({ busy: true }), "/p").run, "end");
  assert.equal(takeCommand(0, cmd(1, "end"), status({ phase: "idle" }), "/p").run, null);
  assert.equal(takeCommand(0, cmd(1, "end"), status({ phase: "ended" }), "/p").run, null);
});

test("ask everyone needs an open, idle meeting: not while an agent answers or an agent-to-agent meeting runs", () => {
  assert.equal(takeCommand(0, cmd(1, "askEveryone"), status(), "/p").run, "askEveryone");
  assert.equal(takeCommand(0, cmd(1, "askEveryone"), status({ busy: true }), "/p").run, null);
  assert.equal(takeCommand(0, cmd(1, "askEveryone"), status({ phase: "idle" }), "/p").run, null);
  assert.equal(takeCommand(0, cmd(1, "askEveryone"), status({ phase: "ended" }), "/p").run, null);
});

test("save needs an ended meeting that has something to save and is not already saving", () => {
  const ended = status({ phase: "ended", canSave: true });
  assert.equal(takeCommand(0, cmd(1, "save"), ended, "/p").run, "save");
  assert.equal(takeCommand(0, cmd(1, "save"), { ...ended, canSave: false }, "/p").run, null, "nothing worth saving");
  assert.equal(takeCommand(0, cmd(1, "save"), { ...ended, saving: true }, "/p").run, null, "a save is already in flight");
  assert.equal(takeCommand(0, cmd(1, "save"), status({ canSave: true }), "/p").run, null, "an open meeting is not saved");
});

test("save never files the same meeting twice: a meeting already filed (by Save or by an agent-to-agent run) is not saved again", () => {
  const filed = status({ phase: "ended", canSave: true, saved: true });
  assert.equal(takeCommand(0, cmd(1, "save"), filed, "/p").run, null, "a second Save is refused");
  assert.equal(officeMeetingActions(filed).save, false, "the office button is off once filed");
});

test("start is off only while a meeting is open; with no status it is on", () => {
  assert.equal(officeMeetingActions(null).start, true);
  assert.equal(officeMeetingActions(status({ phase: "idle" })).start, true);
  assert.equal(officeMeetingActions(status({ phase: "ended", canSave: true })).start, true);
  assert.equal(officeMeetingActions(status()).start, false);
  assert.equal(officeMeetingActions(status({ busy: true })).start, false);
});

test("no command runs without a project, but the command is still consumed", () => {
  assert.deepEqual(takeCommand(0, cmd(1, "end"), status(), null), { seen: 1, run: null });
  assert.deepEqual(takeCommand(0, cmd(1, "save"), status({ phase: "ended", canSave: true }), null), { seen: 1, run: null });
});

test("the office buttons follow the same rules, with plain labels, and are all off without a status", () => {
  assert.deepEqual(officeMeetingActions(null), { label: "Meeting not opened yet", start: true, end: false, askEveryone: false, save: false });
  assert.deepEqual(officeMeetingActions(status({ phase: "idle" })), { label: "Not started", start: true, end: false, askEveryone: false, save: false });
  assert.deepEqual(officeMeetingActions(status()), { label: "In progress", start: false, end: true, askEveryone: true, save: false });
  assert.deepEqual(officeMeetingActions(status({ busy: true })), { label: "In progress, agents are working", start: false, end: true, askEveryone: false, save: false });
  assert.deepEqual(officeMeetingActions(status({ phase: "ended", canSave: true })), { label: "Ended", start: true, end: false, askEveryone: false, save: true });
  assert.deepEqual(officeMeetingActions(status({ phase: "ended", canSave: true, saving: true })), { label: "Ended", start: false, end: false, askEveryone: false, save: false });
});

test("the meeting runs a command through its refs, from the effect, even while the tab is hidden", () => {
  const src = readFileSync(new URL("../MeetingScreen.tsx", import.meta.url), "utf8");
  assert.match(src, /const commandActions = useRef\(\{ end, askEveryone, save \}\);/);
  assert.match(src, /commandActions\.current = \{ end, askEveryone, save \};/);
  const effect = src.slice(src.indexOf("const commandSeen = useRef"), src.indexOf("const onStatusRef"));
  assert.match(effect, /takeCommand\(commandSeen\.current, command, \{ phase: chat\.phase, busy, canSave, saving, saved: isFiled \}, projectRoot\)/);
  assert.doesNotMatch(effect, /\bactive\b/, "the command effect does not wait for the tab to be active");
  assert.match(src, /onStatusRef\.current\?\.\(\{ phase: chat\.phase, busy, canSave, saving, saved: isFiled \}\);/);
  assert.match(src, /const canSave = worthSaving\(chat\.messages\);/);
});

test("a meeting cannot be started while a save is in flight; the start is on again when the save ends", () => {
  assert.equal(officeMeetingActions(status({ phase: "ended", canSave: true, saving: true })).start, false);
  assert.equal(officeMeetingActions(status({ phase: "ended", canSave: true, saving: false })).start, true);
  assert.equal(officeMeetingActions(status({ phase: "idle", saving: true })).start, false);
});
