// ADR 0024: on an SSH server core the redeem key (x-llmide-redeem-key) is the proof for Host API pairing
// (/host-api/pin, /host-api/devices*) only. Anywhere else, and for any other route, it proves nothing.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY = 'b'.repeat(48);
process.env.NODE_ENV = 'test';
process.env.LLMIDE_LOG_FILE = 'none';
const tmpDb = path.join(path.dirname(fileURLToPath(import.meta.url)), '_host-api-ssh-pairing-test.db');
process.env.LLMIDE_DB_PATH = tmpDb;
for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpDb + s); } catch { /* ok */ } }
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-pairing-'));

const kb = await import('../kb/db.mjs');
const users = await import('../server/users.mjs');
const { initCloneRedeemKey } = await import('../server/clone-redeem-key.mjs');
const { handleHostApiRoute } = await import('../routes/host-api/http-routes.mjs');

const KEY = initCloneRedeemKey({ dataDir, serverMode: true });
assert.match(KEY, /^[0-9a-f]{64}$/);

const SSH = { LLMIDE_SSH_SERVER: '1' };
const state = { env: SSH, hub: false };
const userId = users.registerUser(kb.getDb(), { email: `ssh-${Date.now()}@example.com`, password: 'CorrectHorseBattery', displayName: 's' }).id;
const hostApi = { listener: { port: 3016 }, fingerprint: null, gateway: { disconnectDevice: () => {} } };
const server = http.createServer((req, res) => {
  req.user = { id: userId };
  void handleHostApiRoute(req, res, { hostApi: () => hostApi, enabled: true, env: state.env, hub: state.hub, audit: () => ({ record: () => {} }), interfaces: () => ({}) });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
after(() => { server.close(); fs.rmSync(dataDir, { recursive: true, force: true }); for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpDb + s); } catch { /* ok */ } } });

async function call(method, p, key, extraHeaders = {}) {
  const r = await fetch(base + p, { method, headers: { ...(key === undefined ? {} : { 'x-llmide-redeem-key': key }), ...extraHeaders } });
  return { status: r.status, body: await r.json() };
}
const PAIRING = [['POST', '/host-api/pin'], ['GET', '/host-api/devices'], ['DELETE', '/host-api/devices/h1-x']];

test('an SSH server core: the redeem key opens pin and devices', async () => {
  state.env = SSH;
  const pin = await call('POST', '/host-api/pin', KEY);
  assert.equal(pin.status, 200);
  assert.match(pin.body.pin, /^[0-9]{6}$/);
  assert.equal((await call('GET', '/host-api/devices', KEY)).status, 200);
  assert.notEqual((await call('DELETE', '/host-api/devices/h1-x', KEY)).body.error?.code, 'HOST_PROOF_REQUIRED', 'past the proof gate');
});

test('an SSH server core: a missing, wrong or malformed key is refused', async () => {
  state.env = SSH;
  for (const key of [undefined, 'ab'.repeat(32), KEY.toUpperCase(), KEY.slice(1), `${KEY.slice(0, -1)}g`]) {
    for (const [m, p] of PAIRING) {
      const r = await call(m, p, key);
      assert.equal(r.status, 403, `${m} ${p} ${key}`);
      assert.equal(r.body.error.code, 'HOST_PROOF_REQUIRED');
    }
  }
});

test('not an SSH server core: the same key proves nothing', async () => {
  state.env = {};
  for (const [m, p] of PAIRING) assert.equal((await call(m, p, KEY)).status, 403, `${m} ${p}`);
  state.env = SSH;
});

test('the key never opens a non-pairing Host API route (push keeps the host proof)', async () => {
  state.env = SSH;
  const r = await call('GET', '/host-api/push/status', KEY);
  assert.equal(r.status, 403);
  assert.equal(r.body.error.code, 'HOST_PROOF_REQUIRED');
});

test('hub mode: the redeem key does not change the outcome (the hub role branch decides)', async () => {
  state.env = SSH;
  state.hub = true;
  try {
    for (const [m, p] of PAIRING) {
      const withKey = await call(m, p, KEY);
      const noKey = await call(m, p);
      assert.equal(withKey.status, noKey.status, `${m} ${p}`);
      assert.equal(withKey.body.error?.code, noKey.body.error?.code, `${m} ${p}`);
    }
  } finally {
    state.hub = false;
  }
});

test('a proxied request (x-forwarded-for) is refused even with the right key', async () => {
  state.env = SSH;
  const r = await call('POST', '/host-api/pin', KEY, { 'x-forwarded-for': '1.2.3.4' });
  assert.equal(r.status, 403);
  assert.equal(r.body.error.code, 'HOST_PROOF_REQUIRED');
});

test('path tricks with the right key do not open pairing', async () => {
  state.env = SSH;
  const trailing = await call('POST', '/host-api/pin/', KEY);
  assert.equal(trailing.status, 403);
  assert.equal(trailing.body.error.code, 'HOST_PROOF_REQUIRED');
  const query = await call('GET', '/host-api/push/status?x=/host-api/pin', KEY);
  assert.equal(query.status, 403);
  assert.equal(query.body.error.code, 'HOST_PROOF_REQUIRED');
});
