// Chat premium pass: plain-language tool steps, folded step runs, summarized thinking, message actions, code colours.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { loadChat, h, renderToStaticMarkup as html } from "./helpers.mjs";

let c;
before(async () => { c = await loadChat("premium"); });

const tool = (id, name, args, result = { text: "ok", isError: false, truncated: false, totalChars: 2 }) =>
  ({ kind: "tool", index: Number(id.slice(1)), id, name, args: JSON.stringify(args), argsTruncated: false, result });
const asst = (over = {}) => ({ role: "assistant", id: "a1", status: "done", notices: [], parts: [], ...over });

test("tool steps read as plain language, with a running verb while live", () => {
  assert.deepEqual(c.stepSummary("Read", JSON.stringify({ file_path: "/repo/src/app/main.ts" }), "done"), { verb: "Read", target: "…/app/main.ts", icon: "file-code" });
  assert.equal(c.stepSummary("Read", "{}", "running").verb, "Reading");
  assert.deepEqual(c.stepSummary("Bash", JSON.stringify({ command: "npm test\nmore", description: "Run the tests" }), "done"), { verb: "Ran", target: "Run the tests", icon: "terminal" });
  assert.equal(c.stepSummary("Bash", JSON.stringify({ command: "npm test\nsecond line" }), "done").target, "npm test");
  assert.equal(c.stepSummary("Grep", JSON.stringify({ pattern: "TODO" }), "done").target, "TODO");
  assert.deepEqual(c.stepSummary("mcp__github__create_issue", "{}", "done"), { verb: "github · create issue", target: "", icon: "plug" });
  assert.deepEqual(c.stepSummary("SomethingNew", "{}", "done"), { verb: "SomethingNew", target: "", icon: "code" });
  assert.equal(c.stepSummary("Read", '{"file_path":"/re', "running").target, "", "partial args while streaming never throw");
  const long = c.stepSummary("WebSearch", JSON.stringify({ query: "q".repeat(200) }), "done").target;
  assert.equal(long.length, c.STEP_TARGET_MAX);
});

test("three or more consecutive steps fold into one group; shorter runs and text stay as they are", () => {
  const text = (s) => c.appendText(c.emptyText(), s);
  const parts = [text("Looking.\n\n"), tool("t1", "Read", {}), tool("t2", "Grep", {}), text("  "), tool("t3", "Read", {}), text("Done.\n\n"), tool("t4", "Bash", {})];
  const segs = c.segmentParts(parts);
  assert.deepEqual(segs.map((s) => s.kind === "group" ? `group:${s.tools.length}` : s.part.kind), ["text", "group:3", "text", "tool"]);
  assert.deepEqual(c.segmentParts([tool("t1", "Read", {}), tool("t2", "Read", {})]).map((s) => s.kind), ["part", "part"]);
  assert.equal(c.stepGroupLabel(["done", "failed", "done"]), "3 steps · 1 failed");
});

test("a folded group shows the running step while live, and the steps once opened", () => {
  const running = tool("t3", "Bash", { command: "make test" }, null);
  const m = asst({ status: "streaming", parts: [tool("t1", "Read", {}), tool("t2", "Read", {}), running] });
  const out = html(h(c.MessageView, { m, host: {} }));
  assert.match(out, /class="chat-tool-group" data-state="running"/);
  assert.match(out, />Running</);
  assert.match(out, />make test</);
  assert.match(out, /chat-spinner/);
  assert.doesNotMatch(out, /class="chat-tool" /, "the steps stay folded until opened");
  const done = html(h(c.MessageView, { m: asst({ parts: [tool("t1", "Read", {}), tool("t2", "Read", {}), tool("t3", "Read", {}, { text: "no", isError: true, truncated: false, totalChars: 2 })] }), host: {} }));
  assert.match(done, /data-state="failed"/);
  assert.match(done, />3 steps · 1 failed</);
});

test("summarized thinking is kept on the reply (capped) and shown as a folded block", () => {
  assert.deepEqual(c.decodeEvent({ type: "thinking", text: "Checking the parser" }).event, { type: "thinking", text: "Checking the parser" });
  assert.equal(c.decodeEvent({ type: "thinking", text: 3 }).ok, false);
  let s = c.reduce(c.initialState("s"), { type: "send", id: "u1", text: "hi" });
  s = c.reduce(s, { type: "events", events: [{ type: "thinking", text: "a" }, { type: "thinking", text: "b" }], malformed: 0 });
  const last = s.messages[s.messages.length - 1];
  assert.equal(last.thinking, "ab");
  let big = c.reduce(c.reduce(c.initialState("s"), { type: "send", id: "u1", text: "hi" }), { type: "events", events: [{ type: "thinking", text: "x".repeat(c.THINKING_CAP + 50) }], malformed: 0 });
  big = c.reduce(big, { type: "events", events: [{ type: "thinking", text: "more" }], malformed: 0 });
  assert.equal(big.messages[big.messages.length - 1].thinking.length, c.THINKING_CAP);
  assert.ok(big.messages[big.messages.length - 1].thinking.endsWith("more"), "the live tail keeps moving past the cap");

  const live = html(h(c.MessageView, { m: asst({ status: "streaming", thinking: "Weighing two fixes" }), host: {} }));
  assert.match(live, /class="chat-thinking" data-live="true"/);
  assert.match(live, />Thinking</);
  assert.match(live, /Weighing two fixes/);
  assert.doesNotMatch(live, /Thinking…/, "the placeholder gives way to the real thinking");
  const stepping = html(h(c.MessageView, { m: asst({ status: "streaming", thinking: "Weighing two fixes", parts: [tool("t1", "Read", {}, null)] }), host: {} }));
  assert.doesNotMatch(stepping, /data-live/, "once a step runs, the thinking row folds and the step says what is happening");
  const done = html(h(c.MessageView, { m: asst({ thinking: "Weighing two fixes", parts: [c.appendText(c.emptyText(), "Answer")] }), host: {} }));
  assert.match(done, />Thought process</);
  assert.match(done, /aria-expanded="false"/);
  assert.doesNotMatch(done, /Weighing two fixes/, "a finished reply folds its thinking");
});

test("your message offers Edit and Resend only when the host can do them", () => {
  const user = { role: "user", id: "u1", text: "fix the bug" };
  const edited = [];
  const resent = [];
  const out = html(h(c.MessageView, { m: user, host: { onEdit: (t) => edited.push(t), onResend: (t) => resent.push(t) } }));
  assert.match(out, /aria-label="Edit your message"/);
  assert.match(out, /aria-label="Send your message again"/);
  assert.doesNotMatch(html(h(c.MessageView, { m: user, host: {} })), /Edit your message|Send your message again/);
});

test("code tokens become coloured segments by family, with no gaps or overlaps", () => {
  assert.equal(c.tokenFamily("keyword.flow.ts"), "keyword");
  assert.equal(c.tokenFamily("regexp.js"), "string");
  assert.equal(c.tokenFamily("identifier.ts"), null);
  const line = "const x = 'a'; // hi";
  const segs = c.lineSegments(line, [
    { offset: 0, type: "keyword.ts" }, { offset: 5, type: "" }, { offset: 6, type: "identifier.ts" }, { offset: 7, type: "" },
    { offset: 8, type: "delimiter.ts" }, { offset: 9, type: "" }, { offset: 10, type: "string.ts" }, { offset: 13, type: "delimiter.ts" },
    { offset: 14, type: "" }, { offset: 15, type: "comment.ts" },
  ]);
  assert.equal(segs.map((s) => s.text).join(""), line, "every character is kept once");
  assert.deepEqual(segs.find((s) => s.family === "string"), { text: "'a'", family: "string" });
  assert.deepEqual(c.lineSegments("plain", []), [{ text: "plain", family: null }]);
  assert.equal(c.lineSegments("  late", [{ offset: 2, type: "keyword" }]).map((s) => s.text).join(""), "  late");
});

test("without a registered highlighter a code block stays plain text", () => {
  c.setCodeHighlighter(null);
  const out = html(h(c.Markdown, { text: "```ts\nconst a = 1;\n```" }));
  assert.match(out, /<code>const a = 1;<\/code>/);
  assert.doesNotMatch(out, /chat-tk-/);
});

test("Resend gets a recent message's own attachments and skills back from the controller", async () => {
  const { fakeCore, hangingStream, sse } = await import("./helpers.mjs");
  const store = new c.MemoryChatStore();
  store.seed("a", "A");
  let n = 0;
  const ctl = new c.ChatController({ core: fakeCore({ streams: [hangingStream(sse())], json: { "POST /agent/v2/cancel": { cancelled: true } } }), store, workspaceRoot: () => "/proj", newId: () => `t${++n}` });
  const attachments = [{ path: "notes.md", content: "the spec" }];
  ctl.send("a", "read this", { mode: "auto", attachments, skills: ["s1"] });
  const user = ctl.getState("a").messages.find((m) => m.role === "user");
  assert.deepEqual(ctl.sentExtras("a", user.id), { skills: ["s1"], attachments });
  assert.equal(ctl.sentExtras("a", "unknown-u"), null, "a message from history has none");
  ctl.abort("a");
});
