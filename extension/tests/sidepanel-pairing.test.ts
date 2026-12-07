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
  assert.equal(normalizePairCode('  ab23-cd4k '), 'AB23CD4K');
  assert.equal(normalizePairCode('AB23 CD4K'), 'AB23CD4K');
  assert.equal(normalizePairCode('ab23cd4k'), 'AB23CD4K');
  assert.equal(normalizePairCode('\tab-23\n-cd-4k'), 'AB23CD4K');
});

test('isCompletePairCode accepts exactly 8 characters of the server alphabet', () => {
  assert.equal(isCompletePairCode('AB23CD4K'), true);
  assert.equal(isCompletePairCode(''), false);
  assert.equal(isCompletePairCode('AB23CD4'), false);
  assert.equal(isCompletePairCode('AB23CD4KZ'), false);
  assert.equal(isCompletePairCode('AB23CD4!'), false);
  assert.equal(isCompletePairCode(normalizePairCode('ab23-cd4')), false);
  assert.equal(isCompletePairCode(normalizePairCode('ab23-cd4k')), true);
});

test('isCompletePairCode refuses I, O, 0 and 1, which the server never issues', () => {
  for (const ch of ['I', 'O', '0', '1']) {
    assert.equal(isCompletePairCode(`AB${ch}3CD4K`), false, `contains ${ch}`);
  }
});

test('pairWithDesktop refuses an impossible code locally, without a request', async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return json(200, session);
  }) as typeof fetch;
  for (const bad of ['AB12CD34', 'AB23CD4', 'AB23CD4O', '0000-0000']) {
    await assert.rejects(pairWithDesktop('http://127.0.0.1:3456', bad), (e: unknown) => {
      assert.ok(e instanceof PairError);
      assert.equal(e.code, 'PAIR_CODE_FORMAT');
      return true;
    });
  }
  assert.equal(calls, 0);
});

test('pairWithDesktop POSTs the 8-character code without the dash and returns the session body', async () => {
  let seen: { url: string; init: RequestInit } | null = null;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    seen = { url: String(url), init: init ?? {} };
    return json(200, session);
  }) as typeof fetch;

  const out = await pairWithDesktop('http://127.0.0.1:3456', 'AB23CD4K');
  assert.equal(seen!.url, 'http://127.0.0.1:3456/auth/pair');
  assert.equal(seen!.init.method, 'POST');
  assert.deepEqual(JSON.parse(String(seen!.init.body)), { code: 'AB23CD4K' });
  assert.equal(out.refreshToken, 'r-1');
  assert.equal(out.accessToken, 'a.b.c');
});

test('pairWithDesktop rejects a 200 body without string tokens', async () => {
  for (const bad of [{}, { accessToken: 'a' }, { accessToken: 'a', refreshToken: 3 }, { accessToken: '', refreshToken: 'r' }]) {
    globalThis.fetch = (async () => json(200, bad)) as typeof fetch;
    await assert.rejects(pairWithDesktop('http://127.0.0.1:3456', 'AB23CD4K'), PairError);
  }
});

test('pairWithDesktop carries the server error code and status', async () => {
  globalThis.fetch = (async () =>
    json(401, { error: { code: 'PAIR_CODE_INVALID', message: 'nope' } })) as typeof fetch;
  await assert.rejects(pairWithDesktop('http://127.0.0.1:3456', 'AB23CD4K'), (e: unknown) => {
    assert.ok(e instanceof PairError);
    assert.equal(e.status, 401);
    assert.equal(e.code, 'PAIR_CODE_INVALID');
    return true;
  });
});

test('pairErrorMessage explains an impossible code instead of showing the wrong-code text', () => {
  const msg = pairErrorMessage(new PairError('x', 400, 'PAIR_CODE_FORMAT'));
  assert.match(msg, /no I, O, 0 or 1/);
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
  const p = pairWithDesktop('http://127.0.0.1:3456', 'AB23CD4K', ctrl.signal);
  ctrl.abort();
  await assert.rejects(p, (e: unknown) => e instanceof DOMException && e.name === 'AbortError');
});
