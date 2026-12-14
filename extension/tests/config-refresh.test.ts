// Refresh-token handling in src/lib/config.ts: a transient refresh failure must
// keep the stored token, only a definite refusal (401/403) may drop it, and a
// token rotated by another side panel must be adopted instead of overwritten.
// Pure logic over a fake chrome.storage and a fake fetch: no browser, no network.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { authFetch, clearSession, getSession, setSession } from '../src/lib/config.ts';

const REFRESH_KEY = 'auth.refreshToken';
const API = 'http://localhost:3456/kb/notes';
const REFRESH_URL = 'http://localhost:3456/auth/refresh';

type Handler = (url: string, body: Record<string, unknown>) => Response | Promise<Response>;

const storageData: Record<string, unknown> = {};
let handler: Handler = () => new Response('{}', { status: 500 });
const refreshBodies: string[] = [];

const originalFetch = globalThis.fetch;
const originalChrome = (globalThis as { chrome?: unknown }).chrome;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

// Let the fire-and-forget storage work inside clearSession finish.
async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

beforeEach(() => {
  for (const k of Object.keys(storageData)) delete storageData[k];
  refreshBodies.length = 0;
  handler = () => json(500, {});
  (globalThis as { chrome?: unknown }).chrome = {
    storage: {
      local: {
        get: async (key: string) => ({ [key]: storageData[key] }),
        set: async (obj: Record<string, unknown>) => {
          Object.assign(storageData, obj);
        },
        remove: async (key: string) => {
          delete storageData[key];
        },
      },
    },
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === REFRESH_URL) {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      refreshBodies.push(String(body.refreshToken));
      return handler(url, body);
    }
    // The original request carries the signed-in access token and gets 401,
    // so authFetch refreshes; only a retry with a newly minted token succeeds.
    const auth = new Headers(init?.headers).get('Authorization');
    return auth && auth !== 'Bearer access-old'
      ? json(200, { ok: true })
      : json(401, { error: { code: 'AUTH_REQUIRED' } });
  }) as typeof fetch;
});

afterEach(async () => {
  clearSession({ force: true });
  await flush();
  globalThis.fetch = originalFetch;
  (globalThis as { chrome?: unknown }).chrome = originalChrome;
});

function signIn(refreshToken: string): void {
  setSession({
    accessToken: 'access-old',
    refreshToken,
    user: { id: 'u1', email: 'a@example.com', displayName: 'A', role: 'owner' },
  });
}

test('a 503 from /auth/refresh keeps the stored token and the session', async () => {
  signIn('rt-1');
  handler = () => json(503, {});
  const r = await authFetch(API);
  await flush();
  assert.equal(r.status, 401);
  assert.equal(storageData[REFRESH_KEY], 'rt-1');
  assert.equal(getSession().refreshToken, 'rt-1');
  assert.ok(getSession().user, 'session must not be cleared on a transient failure');
});

test('a network error from /auth/refresh keeps the stored token and the session', async () => {
  signIn('rt-1');
  handler = () => {
    throw new TypeError('fetch failed');
  };
  const r = await authFetch(API);
  await flush();
  assert.equal(r.status, 401);
  assert.equal(storageData[REFRESH_KEY], 'rt-1');
  assert.ok(getSession().user, 'session must not be cleared on a network error');
});

test('a 401 from /auth/refresh with the same token still stored clears it', async () => {
  signIn('rt-1');
  handler = () => json(401, { error: { code: 'AUTH_REQUIRED' } });
  await authFetch(API);
  await flush();
  assert.equal(storageData[REFRESH_KEY], undefined);
  assert.equal(getSession().refreshToken, null);
  assert.equal(getSession().user, null);
});

test('storage holding a newer token than memory sends the stored one', async () => {
  signIn('rt-old');
  // Another panel rotated the token after this panel booted.
  storageData[REFRESH_KEY] = 'rt-new';
  handler = () => json(200, { accessToken: 'access-2', refreshToken: 'rt-2' });
  const r = await authFetch(API);
  assert.equal(r.status, 200, 'retry with the refreshed access token succeeds');
  assert.deepEqual(refreshBodies, ['rt-new']);
  assert.equal(storageData[REFRESH_KEY], 'rt-2');
});

test('a 401 while storage holds another token retries once with it', async () => {
  signIn('rt-A');
  let calls = 0;
  handler = (_url, body) => {
    calls += 1;
    if (body.refreshToken === 'rt-A') {
      // Meanwhile the other panel stored a rotated token B.
      storageData[REFRESH_KEY] = 'rt-B';
      return json(401, { error: { code: 'AUTH_REQUIRED' } });
    }
    return json(200, { accessToken: 'access-B', refreshToken: 'rt-C' });
  };
  await authFetch(API);
  await flush();
  assert.equal(calls, 2, 'exactly one retry');
  assert.deepEqual(refreshBodies, ['rt-A', 'rt-B']);
  assert.equal(storageData[REFRESH_KEY], 'rt-C', 'stored token is the newly returned one');
  assert.equal(getSession().refreshToken, 'rt-C');
});

test('a 200 without a string refreshToken does not overwrite storage', async () => {
  signIn('rt-1');
  handler = () => json(200, { accessToken: 'access-x' });
  await authFetch(API);
  await flush();
  assert.equal(storageData[REFRESH_KEY], 'rt-1');
  assert.equal(getSession().refreshToken, 'rt-1');
});

test('a 403 from /auth/refresh clears the stored token like a 401', async () => {
  signIn('rt-1');
  handler = () => json(403, { error: { code: 'FORBIDDEN' } });
  await authFetch(API);
  await flush();
  assert.equal(storageData[REFRESH_KEY], undefined);
  assert.equal(getSession().user, null);
});

test('a 429 from /auth/refresh keeps the stored token', async () => {
  signIn('rt-1');
  handler = () => json(429, { error: { code: 'RATE_LIMITED' } });
  await authFetch(API);
  await flush();
  assert.equal(storageData[REFRESH_KEY], 'rt-1');
  assert.ok(getSession().user, 'session must survive a rate limit');
});

test('clearSession() without force leaves a token another panel stored', async () => {
  signIn('A');
  storageData[REFRESH_KEY] = 'B';
  clearSession();
  await flush();
  assert.equal(storageData[REFRESH_KEY], 'B');
});

test('clearSession({ force: true }) removes the stored token even if it differs', async () => {
  signIn('A');
  storageData[REFRESH_KEY] = 'B';
  clearSession({ force: true });
  await flush();
  assert.equal(storageData[REFRESH_KEY], undefined);
});

test('clearSession() in a panel that holds no token leaves storage untouched', async () => {
  storageData[REFRESH_KEY] = 'X';
  clearSession();
  await flush();
  assert.equal(storageData[REFRESH_KEY], 'X');
});

test('a retry that is also rejected clears the session and the retried token, with exactly two POSTs', async () => {
  signIn('rt-A');
  handler = (_url, body) => {
    if (body.refreshToken === 'rt-A') {
      storageData[REFRESH_KEY] = 'rt-B';
    }
    return json(401, { error: { code: 'AUTH_REQUIRED' } });
  };
  await authFetch(API);
  await flush();
  assert.deepEqual(refreshBodies, ['rt-A', 'rt-B']);
  assert.equal(storageData[REFRESH_KEY], undefined);
  assert.equal(getSession().refreshToken, null);
  assert.equal(getSession().user, null);
});

test('two concurrent 401s share one refresh POST and both retry with the new token', async () => {
  signIn('rt-1');
  handler = () => json(200, { accessToken: 'access-2', refreshToken: 'rt-2' });
  const [first, second] = await Promise.all([authFetch(API), authFetch(API)]);
  await flush();
  assert.equal(refreshBodies.length, 1, 'exactly one /auth/refresh POST');
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(storageData[REFRESH_KEY], 'rt-2');
});
