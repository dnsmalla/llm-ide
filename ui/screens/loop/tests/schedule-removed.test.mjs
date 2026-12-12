import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SCHEDULE_REMOVED_TEXT, dismissScheduleRemovedNotice, scheduleRemovedNotice } from "../native/schedule-removed.ts";

const memory = (init = {}) => {
  const m = new Map(Object.entries(init));
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k), has: (k) => m.has(k) };
};
const CRON = "llmide.loopSchedule.v1./p";
const DONE = "llmide.loopSchedule.removedNotice.v1./p";

test("the notice shows for a saved cron or a loop marked runsOnSchedule, and only then", () => {
  assert.equal(scheduleRemovedNotice(memory(), "/p", [{ runsOnSchedule: false }]), false);
  assert.equal(scheduleRemovedNotice(null, "/p", []), false);
  assert.equal(scheduleRemovedNotice(memory({ [CRON]: JSON.stringify({ cron: "0 2 * * *", last: 1 }) }), "/p", []), true);
  assert.equal(scheduleRemovedNotice(memory({ [CRON]: JSON.stringify({ cron: " " }) }), "/p", []), false);
  assert.equal(scheduleRemovedNotice(memory({ [CRON]: "not json" }), "/p", []), false);
  assert.equal(scheduleRemovedNotice(memory(), "/p", [{ runsOnSchedule: true }]), true);
  assert.equal(scheduleRemovedNotice(memory({ [CRON.replace("/p", "/other")]: JSON.stringify({ cron: "* * * * *" }) }), "/p", []), false);
});

test("dismissing removes the old cron and stays dismissed even if loop.json still says runsOnSchedule", () => {
  const s = memory({ [CRON]: JSON.stringify({ cron: "0 2 * * *" }) });
  dismissScheduleRemovedNotice(s, "/p");
  assert.equal(s.has(CRON), false);
  assert.equal(s.has(DONE), true);
  assert.equal(scheduleRemovedNotice(s, "/p", [{ runsOnSchedule: true }]), false);
});

test("the removal is pinned: no schedule timer in the shell, no Schedule tab on the Loop page", () => {
  const root = new URL("../../../", import.meta.url);
  const shell = readFileSync(new URL("screens/shell/Shell.tsx", root), "utf8");
  assert.doesNotMatch(shell, /loop-schedule|schedule-tick/);
  const page = readFileSync(new URL("screens/loop/native/NativeLoopScreen.tsx", root), "utf8");
  assert.doesNotMatch(page, /id: "schedule"|label: "Schedule"|loop-schedule/);
  assert.match(page, /SCHEDULE_REMOVED_TEXT/);
  assert.match(SCHEDULE_REMOVED_TEXT, /^Loop schedules were removed\./);
});
