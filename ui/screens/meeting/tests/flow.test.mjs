import { test } from "node:test";
import assert from "node:assert/strict";
import { createMeetingFlow } from "../flow.ts";

const reply = (speaker) => ({ speaker, status: "ok", facts: [], text: "OK. Fine.", model: null, note: null });
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** Effects that record what happened and let the test decide when the core answers and when the voice is done. */
function io() {
  const log = [];
  const asked = [];
  const said = [];
  return {
    log,
    asked,
    said,
    ask: (question, to, signal) => new Promise((resolve, reject) => { asked.push({ question, to, signal, resolve, reject }); }),
    say: (r) => new Promise((resolve) => { said.push({ speaker: r.speaker, done: resolve }); }),
    onAsk: (question, to) => log.push(`ask ${to ?? "?"}: ${question}`),
    onReply: (r) => log.push(`reply ${r.speaker}`),
    onFailed: (error, question, to) => log.push(`failed ${to ?? "?"}: ${error.message}`),
  };
}

test("nothing is asked before the meeting is open, and one question at a time", async () => {
  const fx = io();
  const flow = createMeetingFlow();
  assert.equal(flow.ask(fx, "Status?", null), false);
  assert.deepEqual([fx.asked.length, fx.log.length, flow.busy()], [0, 0, false]);
  flow.open();
  assert.equal(flow.ask(fx, "Status?", "Docs agent"), true);
  assert.equal(flow.busy(), true);
  assert.equal(flow.ask(fx, "Another?", null), false, "the first question still waits");
  assert.equal(flow.askEach(fx, "Status?", ["Code agent"]), false);
  fx.asked[0].resolve(reply("Docs agent"));
  await tick();
  assert.deepEqual(fx.log, ["ask Docs agent: Status?", "reply Docs agent"]);
  assert.deepEqual([flow.busy(), fx.asked.length, fx.said.length], [false, 1, 1]);
  assert.equal(flow.ask(fx, "Another?", null), true, "answered, so the next question is taken while the voice still speaks");
});

test("Ask everyone asks each agent in turn, each once the answer before it was said", async () => {
  const fx = io();
  const flow = createMeetingFlow(true);
  assert.equal(flow.askEach(fx, "Status?", ["Docs agent", "Code agent", "Graph agent"]), true);
  assert.equal(flow.askEach(fx, "Status?", []), false);
  fx.asked[0].resolve(reply("Docs agent"));
  await tick();
  assert.equal(fx.asked.length, 1, "Code agent is not asked while Docs agent's answer is read aloud");
  fx.said[0].done();
  await tick();
  assert.deepEqual(fx.asked.map((a) => a.to), ["Docs agent", "Code agent"]);
  fx.asked[1].resolve(reply("Code agent"));
  await tick();
  fx.said[1].done();
  await tick();
  fx.asked[2].resolve(reply("Graph agent"));
  await tick();
  fx.said[2].done();
  await tick();
  assert.deepEqual(fx.log, ["ask Docs agent: Status?", "reply Docs agent", "ask Code agent: Status?", "reply Code agent", "ask Graph agent: Status?", "reply Graph agent"]);
  assert.equal(fx.asked.length, 3);
});

test("the user's own question, or stopping the voice, ends Ask everyone", async () => {
  const own = io();
  const flow = createMeetingFlow(true);
  flow.askEach(own, "Status?", ["Docs agent", "Code agent"]);
  own.asked[0].resolve(reply("Docs agent"));
  await tick();
  assert.equal(flow.ask(own, "Docs agent, which links?", null), true);
  own.said[0].done();
  await tick();
  assert.deepEqual(own.asked.map((a) => a.to), ["Docs agent", null], "Code agent is not asked");

  const hushed = io();
  const second = createMeetingFlow(true);
  second.askEach(hushed, "Status?", ["Docs agent", "Code agent"]);
  hushed.asked[0].resolve(reply("Docs agent"));
  await tick();
  second.clearQueue();
  hushed.said[0].done();
  await tick();
  assert.equal(hushed.asked.length, 1);
  assert.equal(second.busy(), false);
});

test("Stop drops the question in flight and the queue: its late answer is neither shown nor spoken", async () => {
  const fx = io();
  const flow = createMeetingFlow(true);
  flow.askEach(fx, "Status?", ["Docs agent", "Code agent"]);
  flow.stop();
  assert.equal(fx.asked[0].signal.aborted, true);
  assert.equal(flow.busy(), false);
  fx.asked[0].resolve(reply("Docs agent"));
  await tick();
  assert.deepEqual([fx.log, fx.said.length, fx.asked.length], [["ask Docs agent: Status?"], 0, 1]);
  assert.equal(flow.ask(fx, "Again?", null), true, "the meeting is still open");
  fx.asked[1].reject(new Error("aborted"));
  flow.stop();
  await tick();
  assert.equal(fx.log.some((l) => l.startsWith("failed")), false, "a stopped question is not reported as a failure");
});

test("ending the meeting drops everything, and nothing is asked after it", async () => {
  const fx = io();
  const flow = createMeetingFlow(true);
  flow.askEach(fx, "Status?", ["Docs agent", "Code agent"]);
  fx.asked[0].resolve(reply("Docs agent"));
  await tick();
  flow.close();
  fx.said[0].done();
  await tick();
  assert.equal(fx.asked.length, 1, "the queue does not go on after the end");
  assert.equal(flow.ask(fx, "Status?", null), false);
  flow.open();
  assert.equal(flow.ask(fx, "Status?", null), true);
});

test("a failed question is reported once with what was asked, and ends Ask everyone", async () => {
  const fx = io();
  const flow = createMeetingFlow(true);
  flow.askEach(fx, "Status?", ["Docs agent", "Code agent"]);
  fx.asked[0].reject(new Error("The project is not allowed."));
  await tick();
  assert.deepEqual(fx.log, ["ask Docs agent: Status?", "failed Docs agent: The project is not allowed."]);
  assert.deepEqual([flow.busy(), fx.asked.length, fx.said.length], [false, 1, 0]);
});

test("a round reports its end once the last answer was said, and not when it was cut short", async () => {
  const fx = io();
  const flow = createMeetingFlow(true);
  let done = 0;
  flow.askEach(fx, "Status?", ["Docs agent", "Code agent"], () => { done += 1; });
  fx.asked[0].resolve(reply("Docs agent"));
  await tick();
  fx.said[0].done();
  await tick();
  fx.asked[1].resolve(reply("Code agent"));
  await tick();
  assert.equal(done, 0, "the last answer is still being read aloud");
  fx.said[1].done();
  await tick();
  assert.equal(done, 1);

  for (const cut of [(f) => f.clearQueue(), (f, x) => f.ask(x, "Mine?", null), (f) => f.close()]) {
    const x = io();
    const f = createMeetingFlow(true);
    let ended = 0;
    f.askEach(x, "Status?", ["Docs agent"], () => { ended += 1; });
    x.asked[0].resolve(reply("Docs agent"));
    await tick();
    cut(f, x);
    x.said[0].done();
    await tick();
    assert.equal(ended, 0);
  }
});

test("a refused round, asked again, goes on from the refused agent and still ends", async () => {
  const fx = io();
  let retry = null;
  fx.onFailed = (error, question, to, again) => { fx.log.push(`failed ${to}`); retry = again; };
  const flow = createMeetingFlow(true);
  let done = 0;
  flow.askEach(fx, "Status?", ["Docs agent", "Code agent"], () => done++);
  fx.asked[0].reject(new Error("project_not_allowed"));
  await tick();
  assert.equal(flow.busy(), false);
  assert.equal(retry(), true);
  assert.equal(retry(), false, "one question at a time");
  fx.asked[1].resolve(reply("Docs agent"));
  await tick();
  fx.said[0].done();
  await tick();
  fx.asked[2].resolve(reply("Code agent"));
  await tick();
  fx.said[1].done();
  await tick();
  assert.deepEqual(fx.asked.map((a) => a.to), ["Docs agent", "Docs agent", "Code agent"]);
  assert.equal(done, 1, "the round's end runs once, after the last agent");
});
