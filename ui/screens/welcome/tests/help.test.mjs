import { test } from "node:test";
import assert from "node:assert/strict";
import { HELP_TOPICS, HELP_GROUPS, HELP_FLOWS, HELP_WHATS_NEW, HELP_FIXES, HELP_HOME_QUESTIONS, topicFlow, searchHelp, highlightParts, readMinutes } from "../help.ts";
import { SECTIONS } from "../../shell/sections.ts";
import { ALL_GROUPS } from "../../settings/groups.ts";

test("Help covers every toolbar screen and every Settings group", () => {
  const text = HELP_TOPICS.map((t) => `${t.title} ${t.what}`).join(" ").toLowerCase();
  for (const s of SECTIONS.filter((x) => x.id !== "welcome")) {
    assert.ok(text.includes(s.label.toLowerCase()), `missing screen: ${s.label}`);
  }
  for (const g of ALL_GROUPS.filter((x) => x.status !== "dev-only")) {
    assert.ok(text.includes(g.title.toLowerCase()), `missing setting: ${g.title}`);
  }
});

test("Help topics are unique, grouped and every step is actionable", () => {
  assert.deepEqual(new Set(HELP_TOPICS.map((t) => t.id)).size, HELP_TOPICS.length);
  for (const t of HELP_TOPICS) {
    assert.ok(HELP_GROUPS.includes(t.group), t.id);
    assert.ok(t.what.length > 20, `${t.id} needs a beginner explanation`);
    assert.ok(t.steps.length >= 2, `${t.id} needs at least two steps`);
    assert.ok(t.example, `${t.id} needs an example`);
  }
});

test("every Screen and Settings topic can jump to its page; diagrams cover the main flows", () => {
  for (const t of HELP_TOPICS) {
    if (t.group === "Screens" || t.group === "Settings") assert.ok(t.target, `${t.id} needs a navigation target`);
    if (t.group === "Settings") assert.ok(t.settingsGroup, `${t.id} needs a settings group anchor`);
  }
  for (const kind of ["map", "project", "factory", "settings", "issue", "terminal"]) {
    assert.ok(HELP_TOPICS.some((t) => t.diagram === kind), `missing ${kind} diagram`);
  }
});

test("every Start, Screen and Recipe topic has a one-line answer and a clickable flowchart that explains each step", () => {
  for (const t of HELP_TOPICS.filter((x) => x.group !== "Settings")) {
    assert.ok(t.oneLine && t.oneLine.length > 20, `${t.id} needs a one-line answer`);
    const flow = topicFlow(t);
    assert.ok(flow && flow.length >= 3, `${t.id} needs a flowchart of at least three steps`);
    for (const n of flow) assert.ok(n.label.length <= 24 && n.detail.length > 20, `${t.id}: "${n.label}" needs a short label and a real explanation`);
    assert.equal(new Set(flow.map((n) => n.label)).size, flow.length, `${t.id}: step labels repeat`);
  }
  for (const [kind, flow] of Object.entries(HELP_FLOWS)) assert.ok(flow.length >= 3, `${kind} flow is too short`);
});

test("questions have answers and every Read next link points at a real topic", () => {
  const ids = new Set(HELP_TOPICS.map((t) => t.id));
  for (const t of HELP_TOPICS) {
    for (const f of t.faq ?? []) assert.ok(f.q.trim() && f.a.length > 20, `${t.id}: empty question or answer`);
    for (const r of t.related ?? []) { assert.ok(ids.has(r), `${t.id}: unknown related topic ${r}`); assert.notEqual(r, t.id); }
  }
});

test("the Factory topic describes the process board, not the old status columns", () => {
  const f = HELP_TOPICS.find((t) => t.id === "factory");
  assert.match(f.what, /Backlog/);
  assert.doesNotMatch(f.what, /Ready to ship, Shipped/);
  assert.deepEqual(HELP_FLOWS.factory.map((n) => n.label), ["Backlog", "Plan", "Implement", "Verify", "Review", "Done"]);
});

test("What's new and Fix a problem open real topics; What's new stays short", () => {
  const ids = new Set(HELP_TOPICS.map((t) => t.id));
  assert.ok(HELP_WHATS_NEW.length >= 3 && HELP_WHATS_NEW.length <= 5);
  for (const n of HELP_WHATS_NEW) assert.ok(ids.has(n.topic), `what's new: unknown topic ${n.topic}`);
  for (const f of HELP_FIXES) assert.ok(ids.has(f.topic), `fix: unknown topic ${f.topic}`);
  for (const h of HELP_HOME_QUESTIONS) {
    assert.ok(HELP_TOPICS.find((t) => t.id === h.topic)?.faq?.some((f) => f.q === h.q), `home question not found in ${h.topic}: ${h.q}`);
  }
});

test("search needs every word, ranks title matches first and returns the matching sentence", () => {
  assert.deepEqual(searchHelp("   "), []);
  assert.equal(searchHelp("api key")[0].topic.id, "set-providers", "a title-or-answer match wins");
  assert.equal(searchHelp("iphone")[0].topic.id, "recipe-iphone");
  assert.deepEqual(searchHelp("zzqx nothing"), [], "every word must match");
  for (const h of searchHelp("token")) assert.ok(h.snippet.length <= 142, `${h.topic.id}: snippet is clipped`);
});

test("highlightParts marks every matched word, case-insensitively, and keeps the text intact", () => {
  const parts = highlightParts("Paste the API key; the KEY is kept.", "key api");
  assert.equal(parts.map((p) => p.text).join(""), "Paste the API key; the KEY is kept.");
  assert.deepEqual(parts.filter((p) => p.hit).map((p) => p.text), ["API", "key", "KEY"]);
  assert.deepEqual(highlightParts("a (b) c", "(b)"), [{ text: "a ", hit: false }, { text: "(b)", hit: true }, { text: " c", hit: false }], "regex characters are literal");
  assert.ok(readMinutes(HELP_TOPICS[0]) >= 1);
});

test("help never describes the removed Loop approval or a device approval step", () => {
  const text = JSON.stringify(HELP_TOPICS);
  assert.doesNotMatch(text, /approved once on the Loop/);
  assert.doesNotMatch(text, /Approve the (new )?device/);
  const phone = HELP_TOPICS.find((t) => t.id === "recipe-iphone");
  assert.ok(phone, "the iPhone recipe exists");
  assert.match(phone.oneLine, /once/);
});

test("a clipped snippet always shows a matched word, and a title only counts where a word starts with the term", () => {
  for (const q of ["token", "worktree", "budget", "offline", "approval", "tailscale", "revert"]) {
    for (const h of searchHelp(q)) {
      if (h.topic.title.toLowerCase().includes(q)) continue; // a title-only match shows the summary
      assert.ok(h.snippet.toLowerCase().includes(q), `${q} → ${h.topic.id}: snippet hides the match: ${h.snippet}`);
    }
  }
  const fake = [{ id: "x", group: "Screens", title: "Email inbox", what: "Ai helps here with the inbox.", steps: ["a", "b"] }];
  assert.equal(searchHelp("ai", fake)[0].score, 1, "\"ai\" inside \"Email\" is not a title hit");
});
