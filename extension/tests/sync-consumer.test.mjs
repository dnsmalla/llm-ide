import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, randomBytes, createPublicKey } from 'node:crypto';

process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY = 'b'.repeat(48);
process.env.NODE_ENV = 'test';
process.env.LLMIDE_LOG_FILE = 'none';
const tmpDb = path.join(path.dirname(fileURLToPath(import.meta.url)), '_sync-consumer-test.db');
process.env.LLMIDE_DB_PATH = tmpDb;
for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpDb + s); } catch { /* ok */ } }

const kb = await import('../kb/db.mjs');
const users = await import('../server/users.mjs');
const st = await import('../kb/sync-state.mjs');
const S = await import('../core/sync-envelope.mjs');
const { createMemoryStore } = await import('../connectors/sync-store/index.mjs');
const { drainOnce, sweepStuckRequests, projectAllowed, LIMITS } = await import('../routes/sync/consumer.mjs');
const { ensureSyncKeys } = await import('../routes/sync/keys.mjs');

let n = 0;
const NOW = 1_762_300_000_000;
function setup() {
  const u = users.registerUser(kb.getDb(), { email: `sc-${Date.now()}-${++n}@example.com`, password: 'CorrectHorseBattery', displayName: 'c' }).id;
  const state = st.ensureSyncState(u, { storeKind: 'memory', storeConfig: {} });
  st.setSyncEnabled(u, true);
  const sig = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const dev = { deviceId: `h1-dev-${n}`, dir: randomBytes(16).toString('base64url'), tier: 'web', name: 'Phone',
    ecdhSpki: generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ type: 'spki', format: 'der' }), signingSpki: sig.publicKey.export({ type: 'spki', format: 'der' }) };
  st.addSyncDevice(u, { ...dev, now: 1 });
  const keys = ensureSyncKeys(u);
  const dk = S.deviceKeys(keys.root, { userId: u, desktopId: state.syncId, deviceId: dev.deviceId }, keys.epoch);
  const store = createMemoryStore();
  const base = `${state.syncId}/d/${dev.dir}`;
  const send = async (body, { issuedAt = NOW, signer = sig.privateKey, requestId = randomBytes(16).toString('base64url'), epoch = keys.epoch } = {}) => {
    await store.put(`${base}/key.bin`, keys.signingSpki);
    const env = S.seal({ header: { purpose: 'request', userId: u, desktopId: state.syncId, from: dev.deviceId, to: state.syncId, epoch, session: '', seq: 1, issuedAt, tier: '' },
      key: dk.request, plaintext: Buffer.from(JSON.stringify({ v: 1, requestId, class: 'chat.send', text: 'hello', ...body })), signingKey: signer });
    await store.put(`${base}/in/${issuedAt}-${requestId}.bin`, Buffer.from(JSON.stringify(env)));
    return requestId;
  };
  const reply = async (requestId) => {
    const bytes = await store.get(`${base}/out/${requestId}.bin`);
    return bytes && JSON.parse(S.open({ env: JSON.parse(bytes), key: dk.reply, verifyKey: createPublicKey(keys.signingKey), expect: { purpose: 'reply', to: dev.deviceId } }));
  };
  const calls = [];
  const deps = (events = [{ type: 'delta', text: 'hi there' }, { type: 'result' }]) => ({
    phoneChatId: async (userId, projectId) => (projectId ? `phone-chat:${projectId}` : 'phone-chat'),
    projectAllowed: (userId, projectId) => projectId !== 'proj-denied',
    cancel: (userId, id) => calls.push(['cancel', id]),
    turn: async (args) => { calls.push(['turn', args.chatSessionId, args.message, Object.keys(args).sort().join(',')]); for (const e of events) args.onEvent(e); },
  });
  return { u, store, base, send, reply, calls, deps };
}

test('a valid queued prompt runs once through the turn dep and gets an encrypted reply', async () => {
  const t = setup();
  const id = await t.send({});
  assert.deepEqual(await drainOnce({ userId: t.u, store: t.store, now: NOW + 1000, deps: t.deps() }), { ran: 1, refused: 0, replied: 1 });
  assert.deepEqual(await t.reply(id), { v: 1, requestId: id, ok: true, text: 'hi there', finishedAt: NOW + 1000 });
  assert.deepEqual(t.calls[0], ['turn', 'phone-chat', 'hello', 'chatSessionId,message,onEvent,userId'], 'no mode or tool option reaches the turn');
  assert.deepEqual(await t.store.list(`${t.base}/in`), [], 'inbox file removed');
});

test('v2 runs in the project phone chat and passes the project to the turn', async () => {
  const t = setup();
  const id = await t.send({ v: 2, projectId: 'proj-1' });
  await drainOnce({ userId: t.u, store: t.store, now: NOW + 1000, deps: t.deps() });
  assert.deepEqual(await t.reply(id), { v: 1, requestId: id, ok: true, text: 'hi there', finishedAt: NOW + 1000 });
  assert.deepEqual(t.calls[0], ['turn', 'phone-chat:proj-1', 'hello', 'chatSessionId,message,onEvent,projectId,userId']);
});

test('v2 with a refused project replies project_unavailable and never runs', async () => {
  const t = setup();
  const id = await t.send({ v: 2, projectId: 'proj-denied' });
  await drainOnce({ userId: t.u, store: t.store, now: NOW, deps: t.deps() });
  assert.deepEqual(await t.reply(id), { v: 1, requestId: id, ok: false, code: 'project_unavailable' });
  assert.equal(t.calls.length, 0);
});

test('the real project check refuses an unknown project', async () => {
  const t = setup();
  assert.equal(projectAllowed(t.u, 'no-such-project'), false);
});

test('malformed v2 is refused: missing projectId, bad projectId, v1 with projectId, extra key', async () => {
  const t = setup();
  const ids = [];
  ids.push(await t.send({ v: 2 }));
  ids.push(await t.send({ v: 2, projectId: 'bad id!' }));
  ids.push(await t.send({ v: 2, projectId: 'x'.repeat(129) }));
  ids.push(await t.send({ v: 1, projectId: 'proj-1' }));
  ids.push(await t.send({ v: 2, projectId: 'proj-1', extra: 1 }));
  await drainOnce({ userId: t.u, store: t.store, now: NOW, deps: t.deps() });
  for (const id of ids) assert.equal((await t.reply(id)).code, 'refused');
  assert.equal(t.calls.length, 0);
});

test('a replayed request id never runs twice', async () => {
  const t = setup();
  const id = await t.send({});
  await drainOnce({ userId: t.u, store: t.store, now: NOW, deps: t.deps() });
  await t.send({}, { requestId: id });
  assert.deepEqual(await drainOnce({ userId: t.u, store: t.store, now: NOW, deps: t.deps() }), { ran: 0, refused: 0, replied: 0 });
  assert.equal(t.calls.filter((c) => c[0] === 'turn').length, 1);
});

test('refusals: wrong signer, unknown field, wrong class, over-long text, oversize file', async () => {
  const t = setup();
  await t.send({}, { signer: generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey });
  await t.send({ extra: 1 });
  await t.send({ class: 'files.write' });
  await t.send({ text: 'x'.repeat(LIMITS.maxText + 1) });
  await t.store.put(`${t.base}/in/${NOW}-${'Z'.repeat(22)}.bin`, Buffer.alloc(LIMITS.maxFileBytes + 1));
  const r = await drainOnce({ userId: t.u, store: t.store, now: NOW, deps: t.deps() });
  assert.equal(r.ran, 0);
  assert.equal(r.refused, 5);
  assert.equal(t.calls.length, 0);
  assert.deepEqual(await t.store.list(`${t.base}/in`), []);
});

test('age by the desktop clock: too old or too far ahead is expired, not run', async () => {
  const t = setup();
  const old = await t.send({}, { issuedAt: NOW - LIMITS.maxAgeMs - 1 });
  const ahead = await t.send({}, { issuedAt: NOW + LIMITS.maxSkewMs + 1 });
  await drainOnce({ userId: t.u, store: t.store, now: NOW, deps: t.deps() });
  assert.equal((await t.reply(old)).code, 'expired');
  assert.equal((await t.reply(ahead)).code, 'expired');
  assert.equal(t.calls.length, 0);
});

test('a request six days old is still answered: the queue lives as long as the outbox', async () => {
  const t = setup();
  const SIX_DAYS_MS = 6 * 86_400_000;
  const id = await t.send({}, { issuedAt: NOW - SIX_DAYS_MS });
  assert.deepEqual(await drainOnce({ userId: t.u, store: t.store, now: NOW, deps: t.deps() }), { ran: 1, refused: 0, replied: 1 });
  assert.equal((await t.reply(id)).ok, true);
});

test('an approval request is never answered remotely: cancel and reply needs_approval', async () => {
  const t = setup();
  const id = await t.send({});
  await drainOnce({ userId: t.u, store: t.store, now: NOW, deps: t.deps([{ type: 'approval_request', requestId: 'a1', kind: 'ToolApproval' }, { type: 'error', message: 'cancelled' }]) });
  assert.equal((await t.reply(id)).code, 'needs_approval');
  assert.ok(t.calls.some((c) => c[0] === 'cancel'));
});

test('quota: at most perDrain per drain and perDay per device', async () => {
  const t = setup();
  for (let i = 0; i < LIMITS.perDrain + 2; i++) await t.send({}, { issuedAt: NOW + i });
  assert.equal((await drainOnce({ userId: t.u, store: t.store, now: NOW + 100, deps: t.deps() })).ran, LIMITS.perDrain);
  for (let i = 0; i < LIMITS.perDay; i++) st.recordRequest(t.u, `h1-dev-${n}`, `q${i}`.padEnd(22, 'q'), NOW);
  const id = await t.send({}, { issuedAt: NOW + 200 });
  await drainOnce({ userId: t.u, store: t.store, now: NOW + 300, deps: t.deps() });
  assert.equal((await t.reply(id)).code, 'quota');
});

test('startup sweep answers turn_failed for a request left running by a crash', async () => {
  const t = setup();
  const requestId = 'R'.repeat(22);
  await t.store.put(`${t.base}/key.bin`, ensureSyncKeys(t.u).signingSpki);
  st.recordRequest(t.u, 'h1-dev-' + n, requestId, NOW - 1000);
  assert.ok((await sweepStuckRequests({ now: NOW, storeFor: () => t.store })).swept >= 1);
  assert.deepEqual(await t.reply(requestId), { v: 1, requestId, ok: false, code: 'turn_failed' });
  assert.equal(st.countRequestsSince(t.u, 'h1-dev-' + n, 0), 1);
});

test('a long turn that keeps streaming is never cut off; only a silent one is cancelled', async () => {
  const t = setup();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const id = await t.send({});
  const live = { ...t.deps(), idleMs: 40, turn: async (args) => { for (let i = 0; i < 6; i++) { await sleep(20); args.onEvent({ type: 'delta', text: 'a' }); } } };
  await drainOnce({ userId: t.u, store: t.store, now: NOW + 1000, deps: live });
  assert.deepEqual(await t.reply(id), { v: 1, requestId: id, ok: true, text: 'aaaaaa', finishedAt: NOW + 1000 }, 'runs past idleMs in total');
  const id2 = await t.send({}, { issuedAt: NOW + 1 });
  const silent = { ...t.deps(), idleMs: 30, turn: async () => { await sleep(80); } };
  await drainOnce({ userId: t.u, store: t.store, now: NOW + 2000, deps: silent });
  assert.deepEqual(await t.reply(id2), { v: 1, requestId: id2, ok: false, code: 'turn_failed' });
});

test('an event delivered after the turn ended neither re-arms the idle timer nor cancels the next turn', async () => {
  const t = setup();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const id = await t.send({});
  let late = null;
  const quick = { ...t.deps(), idleMs: 20, turn: async (args) => { late = args.onEvent; args.onEvent({ type: 'delta', text: 'done' }); } };
  await drainOnce({ userId: t.u, store: t.store, now: NOW + 1000, deps: quick });
  assert.deepEqual(await t.reply(id), { v: 1, requestId: id, ok: true, text: 'done', finishedAt: NOW + 1000 });
  const cancelsAtEnd = t.calls.filter((c) => c[0] === 'cancel').length;
  late({ type: 'delta', text: ' straggler' });
  late({ type: 'approval_request' });
  await sleep(60);
  assert.equal(t.calls.filter((c) => c[0] === 'cancel').length, cancelsAtEnd, 'no timer was armed after the turn ended');
});
