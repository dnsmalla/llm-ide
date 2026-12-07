// Host API v1 Talk (surface `talk`): a direct streaming reply with no engine turn. The gateway runs against the
// real chat and pointer stores; the talk model call and the engine turn are fakes, so no network happens.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY = 'b'.repeat(48);
process.env.NODE_ENV = 'test';
process.env.LLMIDE_LOG_FILE = 'none';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'llmide-talk-'));
process.env.LLMIDE_DB_PATH = path.join(root, 'kb.db');

const { getDb } = await import('../kb/db.mjs');
const { grant } = await import('./helpers/grant.mjs');
const chats = await import('../kb/chat-sessions.mjs');
const { getQuickChatId, setQuickChatId, markTalkSession, isTalkSession } = await import('../kb/host-api-devices.mjs');
const { createGateway } = await import('../routes/host-api/gateway.mjs');
const v2 = await import('../routes/agent-v2.mjs');
const { recordUsage } = await import('../kb/usage.mjs');
const { buildTalkPrompt, runTalkTurn, talkInstruction, canonicalTalkLanguage, TALK_INSTRUCTION, TALK_HISTORY_MESSAGES, TALK_MAX_TOKENS } = await import('../routes/host-api/talk.mjs');

after(() => {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
});

const HELLO = { clientName: 't', clientVersion: '1', platform: 'web', apiVersions: [1] };
const req = (id, command, payload = {}) => JSON.stringify({ apiVersion: 1, id, type: 'request', command, payload, ts: 1 });
const settle = () => new Promise((r) => setTimeout(r, 30));

let seq = 0;
function user() {
  const id = `talk-u-${++seq}`;
  getDb().prepare("INSERT INTO users (id, email, display_name, password_hash, role, status) VALUES (?, ?, 'N', 'x', 'user', 'active')")
    .run(id, `talk-${seq}@example.com`);
  grant(getDb(), id, { teamRole: 'owner', maxMode: 'execute', usdCapMonth: 0 });
  return id;
}

function gatewayFor(userId, { served = ['host', 'chat', 'approvals', 'read', 'compose'], clear = true, talkTurn, turn } = {}) {
  const sent = [];
  const turns = [];
  const talkCalls = [];
  const g = createGateway({
    send: (_s, text) => sent.push(JSON.parse(text)),
    close: () => {},
    hostName: () => 'Test Computer',
    capabilities: () => served,
    member: () => ({ teamRole: 'owner', maxMode: 'execute', usdCapMonth: 0 }),
    projectRequired: () => false,
    chatClearEnabled: () => clear,
    pins: { consumePin: (pin) => (pin === '123456' ? userId : null) },
    devices: {
      issueDeviceToken: (_u, _n, _now, scopes) => ({ deviceId: `h1-${userId}`, token: `tok-${userId}-0123456789`, scopes }),
      authenticateDeviceToken: () => null,
      revokeDevice: () => true,
    },
    turn: turn ?? ((args) => {
      turns.push(args);
      args.onEvent({ type: 'init', sessionId: 'sdk-x' });
      args.onEvent({ type: 'result', subtype: 'success' });
      return Promise.resolve();
    }),
    talkTurn: talkTurn ?? ((args) => {
      talkCalls.push(args);
      args.onEvent({ type: 'init', sessionId: null });
      args.onEvent({ type: 'delta', text: 'Nice! ' });
      args.onEvent({ type: 'delta', text: 'What did you eat?' });
      args.onEvent({ type: 'result' });
      return Promise.resolve();
    }),
    log: () => {},
    audit: () => {},
  });
  const s = {};
  return {
    sent, turns, talkCalls,
    last: () => sent.at(-1),
    lastError: () => sent.at(-1).error,
    commands: () => sent.map((f) => f.command),
    async open() {
      g.opened(s, '127.0.0.1');
      await g.receive(s, req('c-h', 'host.hello', HELLO));
      await g.receive(s, req('c-p', 'host.auth.pair', { pin: '123456' }));
    },
    ask: (id, command, payload) => g.receive(s, req(id, command, payload)),
  };
}

function talkChat(userId, title, updatedAt) {
  const c = chats.createChatSession(userId, { title, surface: 'any', mode: 'ask' });
  markTalkSession(userId, c.id);
  if (updatedAt) getDb().prepare('UPDATE chat_sessions SET updated_at = ? WHERE id = ?').run(updatedAt, c.id);
  return c.id;
}

test('talk send streams delta then done, never calls the engine turn, and saves both lines', async () => {
  const u = user();
  const g = gatewayFor(u);
  await g.open();
  await g.ask('c-send', 'chat.send', { surface: 'talk', text: 'I ate rice today' });
  await settle();
  assert.equal(g.turns.length, 0, 'the engine turn is never called for talk');
  assert.equal(g.talkCalls.length, 1);
  assert.equal(g.talkCalls[0].message, 'I ate rice today');
  const cmds = g.commands();
  assert.equal(cmds.at(-1), 'chat.done');
  assert.ok(cmds.indexOf('chat.delta') < cmds.indexOf('chat.done'));
  const text = g.sent.filter((f) => f.command === 'chat.delta').map((f) => f.payload.text).join('');
  assert.equal(text, 'Nice! What did you eat?');
  const saved = chats.getChatSession(u, g.talkCalls[0].chatSessionId).messages;
  assert.deepEqual(saved.map((m) => m.role), ['user', 'assistant']);
  assert.equal(saved[1].content, 'Nice! What did you eat?');
  assert.equal(isTalkSession(u, g.talkCalls[0].chatSessionId), true);
});

test('talk send works without the compose grant (it picks no mode or model)', async () => {
  const u = user();
  const g = gatewayFor(u, { served: ['host', 'chat', 'approvals', 'read'] });
  await g.open();
  await g.ask('c-send', 'chat.send', { surface: 'talk', text: 'hello there' });
  await settle();
  assert.equal(g.sent.some((f) => f.type === 'error'), false, 'no refusal for a missing compose grant');
  assert.equal(g.talkCalls.length, 1);
  assert.equal(g.commands().includes('chat.error'), false);
});

test('talk send refuses attachments and picked mode or model', async () => {
  const u = user();
  const g = gatewayFor(u);
  await g.open();
  await g.ask('c-att', 'chat.send', { surface: 'talk', text: 'x', attachments: [{ name: 'a.md', text: 'a' }] });
  assert.equal(g.lastError().code, 'invalid_payload');
  await g.ask('c-mode', 'chat.send', { surface: 'talk', text: 'x', mode: 'auto' });
  assert.equal(g.lastError().code, 'invalid_payload');
  assert.equal(g.talkCalls.length, 0);
});

test('ask send is unchanged: the engine turn runs, the talk call does not', async () => {
  const u = user();
  const g = gatewayFor(u);
  await g.open();
  await g.ask('c-ask', 'chat.send', { text: 'hello ask' });
  await settle();
  assert.equal(g.turns.length, 1);
  assert.equal(g.turns[0].mode, 'auto');
  assert.equal(g.talkCalls.length, 0);
});

test('cancel aborts the talk call and the reply ends as chat.done with stopReason cancelled', async () => {
  const u = user();
  let aborted = false;
  const talkArgs = [];
  const g = gatewayFor(u, {
    talkTurn: (args) => new Promise((resolve) => {
      const { onEvent, signal } = args;
      talkArgs.push(args);
      onEvent({ type: 'init', sessionId: null });
      onEvent({ type: 'delta', text: 'Partly ' });
      signal.addEventListener('abort', () => {
        aborted = true;
        onEvent({ type: 'result', stopReason: 'cancelled' });
        resolve();
      });
    }),
  });
  await g.open();
  await g.ask('c-send', 'chat.send', { surface: 'talk', text: 'long question' });
  await settle();
  await g.ask('c-cancel', 'chat.cancel', {});
  await settle();
  assert.equal(aborted, true);
  const done = g.sent.find((f) => f.command === 'chat.done');
  assert.equal(done.payload.stopReason, 'cancelled');
  const cancelResponse = g.sent.find((f) => f.replyTo === 'c-cancel');
  assert.equal(cancelResponse.result.cancelled, true);
  const saved = chats.getChatSession(u, talkArgs[0].chatSessionId).messages;
  assert.deepEqual(saved.map((m) => m.content), ['long question', 'Partly ']);
});

test('a talk failure reaches the phone as a generic chat.error, never the raw error text', async () => {
  const u = user();
  const g = gatewayFor(u, { talkTurn: () => Promise.reject(Object.assign(new Error('key sk-secret-123 leaked'), { code: 'ERR_X' })) });
  await g.open();
  await g.ask('c-send', 'chat.send', { surface: 'talk', text: 'hi' });
  await settle();
  assert.equal(g.last().command, 'chat.error');
  assert.equal(g.last().payload.message, 'This computer could not run the turn.');
  assert.doesNotMatch(JSON.stringify(g.sent), /sk-secret/);
});

test('chat.sessions surface talk lists only talk chats, newest first, with paging and the talk pointer', async () => {
  const u = user();
  const other = user();
  chats.createChatSession(u, { title: 'Ask one', surface: 'any', mode: 'agent' });
  const t1 = talkChat(u, 'Talk', 1000);
  const t2 = talkChat(u, 'Talk', 2000);
  const t3 = talkChat(u, 'Talk', 3000);
  talkChat(other, 'Talk', 4000);
  setQuickChatId(u, t2, null, 'talk');
  const g = gatewayFor(u);
  await g.open();

  await g.ask('c-t1', 'chat.sessions', { surface: 'talk', limit: 2 });
  assert.deepEqual(g.last().result.sessions.map((x) => x.id), [t3, t2]);
  assert.equal(g.last().result.nextOffset, 2);
  assert.equal(g.last().result.sessions[1].phoneChat, true, 'the current talk pointer is marked');
  assert.equal(g.last().result.sessions[0].phoneChat, undefined);

  await g.ask('c-t2', 'chat.sessions', { surface: 'talk', limit: 2, offset: 2 });
  assert.deepEqual(g.last().result.sessions.map((x) => x.id), [t1]);
  assert.equal(g.last().result.nextOffset, undefined);
});

test('chat.sessions without talk, or with ask/execute, excludes talk chats', async () => {
  const u = user();
  const askChat = chats.createChatSession(u, { title: 'Ask one', surface: 'any', mode: 'agent' }).id;
  talkChat(u, 'Talk', 9000);
  const g = gatewayFor(u);
  await g.open();
  for (const [id, payload] of [['c-none', {}], ['c-ask', { surface: 'ask' }], ['c-exec', { surface: 'execute' }]]) {
    await g.ask(id, 'chat.sessions', payload);
    assert.deepEqual(g.last().result.sessions.map((x) => x.id), [askChat], `${id} excludes talk`);
  }
});

test('the first talk reply names the chat after the first line once; later replies keep the name', async () => {
  const u = user();
  const g = gatewayFor(u);
  await g.open();
  await g.ask('c-new', 'chat.new', { surface: 'talk' });
  const talkId = g.last().result.sessionId;
  assert.equal(chats.getChatSession(u, talkId).title, 'Talk');
  await g.ask('c-s1', 'chat.send', { surface: 'talk', text: '  I went to the market yesterday and bought apples\nsecond line' });
  await settle();
  assert.equal(chats.getChatSession(u, talkId).title, 'I went to the market yesterday and bough');
  await g.ask('c-s2', 'chat.send', { surface: 'talk', text: 'A completely different opening line' });
  await settle();
  assert.equal(chats.getChatSession(u, talkId).title, 'I went to the market yesterday and bough');
});

test('chat.delete of a talk chat works with chat clearing off; an ask chat stays denied', async () => {
  const u = user();
  const askId = chats.createChatSession(u, { title: 'Ask one', surface: 'any', mode: 'agent' }).id;
  const talkId = talkChat(u, 'Talk', 5000);
  const g = gatewayFor(u, { clear: false });
  await g.open();
  await g.ask('c-del-ask', 'chat.delete', { sessionId: askId });
  assert.equal(g.lastError().code, 'denied');
  assert.ok(chats.getChatSession(u, askId));
  await g.ask('c-del-talk', 'chat.delete', { sessionId: talkId });
  assert.deepEqual(g.last().result, { deleted: true });
  assert.equal(chats.getChatSession(u, talkId), null);
  assert.equal(isTalkSession(u, talkId), false, 'the talk marker goes with the chat');
});

test('deleting the current talk chat makes the next talk send start a fresh chat', async () => {
  const u = user();
  const g = gatewayFor(u, { clear: false });
  await g.open();
  await g.ask('c-s1', 'chat.send', { surface: 'talk', text: 'first' });
  await settle();
  const firstId = g.talkCalls[0].chatSessionId;
  await g.ask('c-del', 'chat.delete', { sessionId: firstId });
  assert.deepEqual(g.last().result, { deleted: true });
  await g.ask('c-s2', 'chat.send', { surface: 'talk', text: 'second' });
  await settle();
  assert.notEqual(g.talkCalls[1].chatSessionId, firstId);
});

test('the talk pointer is its own slot: it never replaces the ask chat', async () => {
  const u = user();
  const askId = chats.createChatSession(u, { title: 'Ask', surface: 'any', mode: 'agent' }).id;
  const talkId = talkChat(u, 'Talk', 1000);
  setQuickChatId(u, askId, null, 'ask');
  setQuickChatId(u, talkId, null, 'talk');
  assert.equal(getQuickChatId(u, null, 'ask'), askId);
  assert.equal(getQuickChatId(u, null, 'talk'), talkId);
  assert.equal(getQuickChatId(u, null, 'execute'), null);
});

test('buildTalkPrompt keeps the newest history window, the mistake rule, and the learner line last', () => {
  const history = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `m${i}` }));
  history.splice(3, 0, { role: 'system', content: 'SYSTEM-LINE' });
  const prompt = buildTalkPrompt({ history, message: 'NEW LINE' });
  assert.ok(prompt.startsWith(TALK_INSTRUCTION));
  assert.match(TALK_INSTRUCTION, /Small tip/);
  assert.match(TALK_INSTRUCTION, /native English speaker/);
  assert.match(TALK_INSTRUCTION, /contractions/);
  assert.ok(prompt.includes('m29') && prompt.includes('m18'), 'the newest twelve are in');
  assert.ok(!prompt.includes('m17') && !prompt.includes('m0 '), 'older lines are out');
  assert.equal(prompt.includes('SYSTEM-LINE'), false, 'only learner and partner lines');
  assert.equal(TALK_HISTORY_MESSAGES, 12);
  const tail = prompt.slice(prompt.indexOf('Learner: NEW LINE'));
  assert.equal(tail.split('\n')[0], 'Learner: NEW LINE', 'the learner line comes right after the transcript');
  assert.doesNotMatch(TALK_INSTRUCTION, /```|markdown table/i);
});

test('English talk prompts keep the original instruction word for word', () => {
  assert.equal(talkInstruction('en-US'), TALK_INSTRUCTION);
  assert.equal(talkInstruction('en-GB'), TALK_INSTRUCTION);
  assert.ok(buildTalkPrompt({ history: [], message: 'hi', language: 'en-GB' }).startsWith(TALK_INSTRUCTION));
  assert.equal(buildTalkPrompt({ history: [], message: 'hi' }), buildTalkPrompt({ history: [], message: 'hi', language: 'en-US' }));
});

test('a non-English talk prompt names the language and asks for corrections in it', () => {
  const prompt = buildTalkPrompt({ history: [], message: 'こんにちは', language: 'ja-JP' });
  assert.match(prompt, /native Japanese speaker/);
  assert.match(prompt, /Reply only in Japanese/);
  assert.match(prompt, /correction IN Japanese/);
  assert.equal(prompt.includes(TALK_INSTRUCTION), false);
  assert.ok(prompt.endsWith('Reply as the Partner with only the words to say aloud.'));
  assert.match(prompt, /Learner: こんにちは\n\nReply as the Partner/);
});

test('canonicalTalkLanguage: absent is en-US, valid tags are canonical, structurally invalid tags are null', () => {
  assert.equal(canonicalTalkLanguage(undefined), 'en-US');
  assert.equal(canonicalTalkLanguage('und'), null, 'undetermined is not a practice language');
  assert.equal(canonicalTalkLanguage('und-JP'), null);
  assert.equal(canonicalTalkLanguage('ja-jp'), 'ja-JP');
  assert.equal(canonicalTalkLanguage('en-ab-cd'), null);
});

test('talk send passes the canonical language to the talk turn; absent means en-US', async () => {
  const u = user();
  const g = gatewayFor(u);
  await g.open();
  await g.ask('c-ja', 'chat.send', { surface: 'talk', text: 'konnichiwa', language: 'ja-jp' });
  await settle();
  await g.ask('c-def', 'chat.send', { surface: 'talk', text: 'hello' });
  await settle();
  assert.equal(g.talkCalls[0].language, 'ja-JP');
  assert.equal(g.talkCalls[1].language, 'en-US');
});

test('talk send with a structurally invalid language is invalid_payload and starts no turn', async () => {
  const u = user();
  const g = gatewayFor(u);
  await g.open();
  await g.ask('c-bad', 'chat.send', { surface: 'talk', text: 'hi', language: 'en-ab-cd' });
  assert.equal(g.lastError().code, 'invalid_payload');
  assert.equal(g.lastError().message, 'Unknown language.');
  assert.equal(g.talkCalls.length, 0);
});

test('the language reaches the talk prompt through runTalkTurn', async () => {
  let prompt;
  await runTalkTurn({ userId: 'nobody', chatSessionId: 'missing', message: 'hi', language: 'ja-JP', signal: new AbortController().signal,
    onEvent: () => {}, route: null, stream: async (p) => { prompt = p; return ''; } });
  assert.match(prompt, /native Japanese speaker/);
});

test('ask send ignores language: the engine turn runs unchanged and no talk call happens', async () => {
  const u = user();
  const g = gatewayFor(u);
  await g.open();
  await g.ask('c-ask-lang', 'chat.send', { text: 'hello ask', language: 'ja-JP' });
  await settle();
  assert.equal(g.turns.length, 1);
  assert.equal(g.turns[0].language, undefined);
  assert.equal(g.talkCalls.length, 0);
  assert.equal(g.sent.some((f) => f.type === 'error'), false);
});

test('runTalkTurn emits init, deltas and result with the cheap route and the talk token cap', async () => {
  const seen = {};
  const events = [];
  const ctrl = new AbortController();
  await runTalkTurn({ userId: 'nobody', chatSessionId: 'missing', message: 'hi', signal: ctrl.signal, onEvent: (e) => events.push(e),
    route: { provider: 'anthropic', model: 'claude-haiku-x' },
    stream: async (prompt, opts) => {
      seen.prompt = prompt; seen.opts = opts;
      opts.onChunk('Hello ');
      opts.onChunk('friend');
      return 'Hello friend';
    },
  });
  assert.deepEqual(events.map((e) => e.type), ['init', 'delta', 'delta', 'result']);
  assert.equal(events[1].text, 'Hello ');
  assert.deepEqual(events[3], { type: 'result' });
  assert.equal(seen.opts.model, 'claude-haiku-x');
  assert.equal(seen.opts.provider, 'anthropic');
  assert.equal(seen.opts.maxTokens, TALK_MAX_TOKENS);
  // The stream gets the caller's cancel combined with the talk timeout: cancelling still reaches it.
  assert.equal(seen.opts.signal.aborted, false);
  ctrl.abort();
  assert.equal(seen.opts.signal.aborted, true);
  assert.equal(seen.opts.userId, 'nobody');
});

test('runTalkTurn without a cheap route passes no model override', async () => {
  let opts;
  await runTalkTurn({ userId: 'nobody', chatSessionId: 'missing', message: 'hi', signal: new AbortController().signal, onEvent: () => {}, route: null,
  stream: async (_p, o) => { opts = o; return ''; },
  });
  assert.equal(opts.model, undefined);
  assert.equal(opts.provider, undefined);
});

test('runTalkTurn: a provider failure is one fixed error event; an abort is a cancelled result', async () => {
  const failed = [];
  await runTalkTurn({ userId: 'nobody', chatSessionId: 'missing', message: 'hi', signal: new AbortController().signal, onEvent: (e) => failed.push(e), route: null,
  stream: async () => { throw new Error('upstream 500 with key sk-zzz'); },
  });
  assert.equal(failed.at(-1).type, 'error');
  assert.equal(failed.at(-1).message, 'The talk reply failed on this computer.');
  assert.doesNotMatch(JSON.stringify(failed), /sk-zzz/);

  const ctrl = new AbortController();
  const cancelled = [];
  await runTalkTurn({ userId: 'nobody', chatSessionId: 'missing', message: 'hi', signal: ctrl.signal, onEvent: (e) => cancelled.push(e), route: null,
  stream: async () => { ctrl.abort(); return 'partial'; },
  });
  assert.deepEqual(cancelled.at(-1), { type: 'result', stopReason: 'cancelled' });
});

test('a talk turn refused by the monthly cap reaches the phone as the same coded chat.error an engine refusal gives', async () => {
  const u = user();
  grant(getDb(), u, { teamRole: 'owner', maxMode: 'execute', usdCapMonth: 1 });
  recordUsage(getDb(), { userId: u, provider: 'anthropic', model: 'claude-haiku-4-5', costUsd: 5, inputTokens: 1, outputTokens: 1 });
  let modelCalls = 0;
  const g = gatewayFor(u, {
    talkTurn: (args) => v2.startHostTalkTurn({ ...args, stream: async () => { modelCalls += 1; return ''; } }),
  });
  await g.open();
  await g.ask('c-send', 'chat.send', { surface: 'talk', text: 'hello' });
  await settle();
  assert.equal(modelCalls, 0);
  assert.equal(g.last().command, 'chat.error');
  assert.equal(g.last().payload.message, 'Monthly USD cap reached');
  assert.equal(g.last().payload.retryable, false);
});

test('runTalkTurn: a stalled stream is cut off by its own timeout and reported as an error, not a cancel', async () => {
  const events = [];
  const stalled = (_prompt, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
  // AbortSignal.timeout's timer is unref'd; hold the loop open or the runner cancels the test before it fires.
  const keepAlive = setTimeout(() => {}, 5_000);
  try {
    await runTalkTurn({ userId: 'nobody', chatSessionId: 'missing', message: 'hi', signal: new AbortController().signal,
      onEvent: (e) => events.push(e), route: null, stream: stalled, timeoutMs: 20 });
  } finally { clearTimeout(keepAlive); }
  const last = events.at(-1);
  assert.equal(last.type, 'error');
  assert.equal(last.retryable, true);
  assert.match(last.message, /too long/);
});
