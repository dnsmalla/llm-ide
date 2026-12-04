// Side-panel desktop pairing: code normalisation, the POST /auth/pair request and the
// messages shown for each failure. Behavioural, with a fake fetch: no server.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  isCompletePairCode,
  normalizePairCode,
  pairErrorMessage,
  pairWithDesktop,
  PairError,
} from '../src/sidepanel/pairing.ts';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const session = { accessToken: 'a.b.c', refreshToken: 'r-1', user: { id: 'u1', email: 'o@x', displayName: 'O', role: 'owner' } };

test('normalizePairCode trims, upper-cases and drops spaces and dashes', () => {
  assert.equal(normalizePairCode('  ab12-cd34 '), 'AB12CD34');
  assert.equal(normalizePairCode('AB12 CD34'), 'AB12CD34');
  assert.equal(normalizePairCode('ab12cd34'), 'AB12CD34');
  assert.equal(normalizePairCode('\tab-12\n-cd-34'), 'AB12CD34');
});

test('isCompletePairCode accepts exactly 8 characters from A-Z0-9', () => {
  assert.equal(isCompletePairCode('AB12CD34'), true);
  assert.equal(isCompletePairCode(''), false);
  assert.equal(isCompletePairCode('AB12CD3'), false);
  assert.equal(isCompletePairCode('AB12CD345'), false);
  assert.equal(isCompletePairCode('AB12CD3!'), false);
  assert.equal(isCompletePairCode(normalizePairCode('ab12-cd3')), false);
  assert.equal(isCompletePairCode(normalizePairCode('ab12-cd34')), true);
});

test('pairWithDesktop POSTs the 8-character code without the dash and returns the session body', async () => {
  let seen: { url: string; init: RequestInit } | null = null;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    seen = { url: String(url), init: init ?? {} };
    return json(200, session);
  }) as typeof fetch;

  const out = await pairWithDesktop('http://127.0.0.1:3456', 'AB12CD34');
  assert.equal(seen!.url, 'http://127.0.0.1:3456/auth/pair');
  assert.equal(seen!.init.method, 'POST');
  assert.deepEqual(JSON.parse(String(seen!.init.body)), { code: 'AB12CD34' });
  assert.equal(out.refreshToken, 'r-1');
  assert.equal(out.accessToken, 'a.b.c');
});

test('pairWithDesktop rejects a 200 body without string tokens', async () => {
  for (const bad of [{}, { accessToken: 'a' }, { accessToken: 'a', refreshToken: 3 }, { accessToken: '', refreshToken: 'r' }]) {
    globalThis.fetch = (async () => json(200, bad)) as typeof fetch;
    await assert.rejects(pairWithDesktop('http://127.0.0.1:3456', 'AB12CD34'), PairError);
  }
});

test('pairWithDesktop carries the server error code and status', async () => {
  globalThis.fetch = (async () =>
    json(401, { error: { code: 'PAIR_CODE_INVALID', message: 'nope' } })) as typeof fetch;
  await assert.rejects(pairWithDesktop('http://127.0.0.1:3456', 'AB12CD34'), (e: unknown) => {
    assert.ok(e instanceof PairError);
    assert.equal(e.status, 401);
    assert.equal(e.code, 'PAIR_CODE_INVALID');
    return true;
  });
});

test('pairErrorMessage maps each failure to the agreed text', () => {
  const wrong = 'That code is wrong or has expired. Show a new one in the desktop app: Settings → Chrome extension.';
  assert.equal(pairErrorMessage(new PairError('x', 401, 'PAIR_CODE_INVALID')), wrong);
  assert.equal(pairErrorMessage(new PairError('x', 429, 'RATE_LIMITED')), 'Too many tries. Wait a minute and try again.');
  assert.equal(pairErrorMessage(new TypeError('Failed to fetch')), 'Desktop app not running. Open LLM-IDE, then try again.');
  assert.equal(pairErrorMessage(new DOMException('aborted', 'AbortError')), 'Server not responding — check that it is running.');
});

test('pairWithDesktop stops when the caller aborts (unmount)', async () => {
  globalThis.fetch = ((_url: string, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    })) as typeof fetch;
  const ctrl = new AbortController();
  const p = pairWithDesktop('http://127.0.0.1:3456', 'AB12CD34', ctrl.signal);
  ctrl.abort();
  await assert.rejects(p, (e: unknown) => e instanceof DOMException && e.name === 'AbortError');
});
