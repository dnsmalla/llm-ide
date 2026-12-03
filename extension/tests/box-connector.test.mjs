import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

// NOTE: env vars (incl. LLMIDE_DB_PATH) MUST be set before any static or
// dynamic import of a module that transitively imports kb/db.mjs — its
// DB_PATH is captured at module-load time from core/config.mjs. box.mjs
// imports kb/db.mjs, so it is imported dynamically below, after the env
// vars are set, rather than via a top-level `import` (which ESM hoists
// ahead of these assignments and would silently point at the real
// kb/data.db instead of an isolated test file).
process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY  = 'b'.repeat(48);
process.env.NODE_ENV = 'test';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tmpDb = path.join(__dirname, '_box-connector-test.db');
process.env.LLMIDE_DB_PATH = tmpDb;

const { buildTokenForm, parseFolderItems, toSourceRows, buildAuthCodeForm, buildRefreshForm, boxRequest, postToken, readCappedBuffer } = await import('../connectors/box.mjs');

test('buildTokenForm encodes a CCG request', () => {
  const form = buildTokenForm({ clientId: 'cid', clientSecret: 'sec', subjectType: 'enterprise', subjectId: '123' });
  const p = new URLSearchParams(form);
  assert.equal(p.get('grant_type'), 'client_credentials');
  assert.equal(p.get('client_id'), 'cid');
  assert.equal(p.get('client_secret'), 'sec');
  assert.equal(p.get('box_subject_type'), 'enterprise');
  assert.equal(p.get('box_subject_id'), '123');
});

test('parseFolderItems splits files and subfolders', () => {
  const json = { entries: [
    { type: 'file', id: '1', name: 'a.txt', modified_at: '2026-01-01T00:00:00Z' },
    { type: 'folder', id: '9', name: 'sub' },
    { type: 'web_link', id: '5', name: 'link' },
  ], total_count: 3 };
  const { files, folders } = parseFolderItems(json);
  assert.deepEqual(files.map(f => f.id), ['1']);
  assert.deepEqual(folders.map(f => f.id), ['9']);
  assert.equal(files[0].name, 'a.txt');
});

test('toSourceRows chunks text into doc rows with a folder-scoped ref', () => {
  const rows = toSourceRows({ folderId: 'F', fileId: '42', name: 'notes.md', modifiedAt: 'T', path: 'sub/notes.md', text: 'line1\nline2' });
  assert.ok(rows.length >= 1);
  assert.equal(rows[0].kind, 'doc');
  assert.equal(rows[0].ref, 'box:F:42');
  assert.equal(rows[0].chunkIdx, 0);
  assert.equal(rows[0].title, 'notes.md');
  assert.equal(rows[0].meta.fileId, '42');
  assert.equal(rows[0].meta.folderId, 'F');
  assert.equal(rows[0].meta.path, 'sub/notes.md');
});

test('indexBoxFolder fetches, chunks, and ingests doc rows (skips no-text files)', async () => {
  const dbmod = await import('../kb/db.mjs');
  dbmod.closeDb();
  for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpDb + s); } catch { /* ok */ } }
  const { getDb } = await import('../kb/db.mjs');
  const { registerUser } = await import('../server/users.mjs');
  const db = getDb();
  const userId = registerUser(db, { email: `box-${Math.floor(performance.now()*1000)}@ex.com`, password: 'pw-12345678' }).id;
  const { indexBoxFolder } = await import('../connectors/box.mjs');

  const orig = global.fetch;
  global.fetch = async (urlStr, _init) => {
    const url = String(urlStr);
    const json = (o, ok = true) => ({ ok, json: async () => o, text: async () => '' });
    if (url === 'https://api.box.com/oauth2/token') return json({ access_token: 'tok' });
    if (url.includes('/folders/F/items')) return json({ total_count: 2, entries: [
      { type: 'file', id: '1', name: 'a.md', modified_at: 'T' },
      { type: 'file', id: '2', name: 'binary.png', modified_at: 'T' },
    ]});
    if (url.includes('/files/1?')) return json({ representations: { entries: [
      { representation: 'extracted_text', status: { state: 'success' }, content: { url_template: 'https://dl.box.com/1/text{+asset_path}' } },
    ]}});
    if (url.includes('/files/2?')) return json({ representations: { entries: [] } }); // no text rep → skipped
    if (url === 'https://dl.box.com/1/text') return { ok: true, json: async () => ({}), text: async () => 'hello\nworld' };
    return json({}, false);
  };
  try {
    const r = await indexBoxFolder(userId, { clientId: 'c', clientSecret: 's', subjectType: 'enterprise', subjectId: 'e', folderId: 'F' }, { pollDelayMs: 0 });
    assert.equal(r.indexed, 1, 'one chunk from a.md');
    assert.equal(r.skipped, 1, 'binary.png skipped');
    const row = db.prepare("SELECT ref, title, kind FROM sources WHERE user_id=? AND kind='doc'").get(userId);
    assert.equal(row.ref, 'box:F:1');
    assert.equal(row.title, 'a.md');
  } finally {
    global.fetch = orig;
    dbmod.closeDb();
    for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpDb + s); } catch { /* ok */ } }
  }
});

// Perf: extracted_text fetches must run with bounded concurrency, not strictly
// one-at-a-time. A large folder where each file's text is briefly 'pending'
// otherwise serializes and blows the route budget. We prove overlap by counting
// in-flight file fetches: sequential processing never exceeds 1.
test('indexBoxFolder fetches extracted text with bounded concurrency (overlaps requests)', async () => {
  const dbmod = await import('../kb/db.mjs');
  dbmod.closeDb();
  for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpDb + s); } catch { /* ok */ } }
  const { getDb } = await import('../kb/db.mjs');
  const { registerUser } = await import('../server/users.mjs');
  const db = getDb();
  const userId = registerUser(db, { email: `boxconc-${Math.floor(performance.now()*1000)}@ex.com`, password: 'pw-12345678' }).id;
  const { indexBoxFolder } = await import('../connectors/box.mjs');

  const files = Array.from({ length: 12 }, (_, i) => ({ type: 'file', id: `f${i}`, name: `f${i}.md`, modified_at: 'T' }));
  let inFlight = 0, maxInFlight = 0;
  const orig = global.fetch;
  global.fetch = async (urlStr) => {
    const url = String(urlStr);
    const json = (o, ok = true) => ({ ok, json: async () => o, text: async () => '' });
    if (url === 'https://api.box.com/oauth2/token') return json({ access_token: 'tok' });
    if (url.includes('/folders/F/items')) return json({ entries: files });
    if (url.includes('/files/') && url.includes('?')) {
      inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(r => setTimeout(r, 5));
      inFlight -= 1;
      return json({ representations: { entries: [
        { representation: 'extracted_text', status: { state: 'success' }, content: { url_template: 'https://dl.box.com/rep{+asset_path}' } },
      ]}});
    }
    if (url === 'https://dl.box.com/rep') return { ok: true, json: async () => ({}), text: async () => 'x' };
    return json({}, false);
  };
  try {
    const r = await indexBoxFolder(userId, { clientId: 'c', clientSecret: 's', subjectType: 'enterprise', subjectId: 'e', folderId: 'F' }, { pollDelayMs: 0 });
    assert.equal(r.indexed, 12, 'every file indexed');
    assert.ok(maxInFlight >= 2, `extract fetches must overlap (saw max ${maxInFlight} in flight; sequential would be 1)`);
  } finally {
    global.fetch = orig;
    dbmod.closeDb();
    for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpDb + s); } catch { /* ok */ } }
  }
});

// B4: a full first page followed by a partial page, with NO total_count in the
// response. The old break-on-`total_count || 0` stopped after page 1 → silent
// data loss. The page-length break condition must fetch page 2.
test('indexBoxFolder paginates past a full page even when total_count is absent', async () => {
  const dbmod = await import('../kb/db.mjs');
  dbmod.closeDb();
  for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpDb + s); } catch { /* ok */ } }
  const { getDb } = await import('../kb/db.mjs');
  const { registerUser } = await import('../server/users.mjs');
  const db = getDb();
  const userId = registerUser(db, { email: `boxpage-${Math.floor(performance.now()*1000)}@ex.com`, password: 'pw-12345678' }).id;
  const { indexBoxFolder } = await import('../connectors/box.mjs');

  const page0 = Array.from({ length: 1000 }, (_, i) => ({ type: 'file', id: `a${i}`, name: `f${i}.md`, modified_at: 'T' }));
  const page1 = [{ type: 'file', id: 'b0', name: 'last.md', modified_at: 'T' }];
  const orig = global.fetch;
  global.fetch = async (urlStr) => {
    const url = String(urlStr);
    const json = (o, ok = true) => ({ ok, json: async () => o, text: async () => '' });
    if (url === 'https://api.box.com/oauth2/token') return json({ access_token: 'tok' });
    if (url.includes('/folders/F/items') && url.includes('offset=0')) return json({ entries: page0 }); // note: no total_count
    if (url.includes('/folders/F/items') && url.includes('offset=1000')) return json({ entries: page1 });
    if (url.includes('/files/') && url.includes('?')) return json({ representations: { entries: [
      { representation: 'extracted_text', status: { state: 'success' }, content: { url_template: 'https://dl.box.com/rep{+asset_path}' } },
    ]}});
    if (url === 'https://dl.box.com/rep') return { ok: true, json: async () => ({}), text: async () => 'x' };
    return json({}, false);
  };
  try {
    const r = await indexBoxFolder(userId, { clientId: 'c', clientSecret: 's', subjectType: 'enterprise', subjectId: 'e', folderId: 'F' }, { pollDelayMs: 0 });
    assert.equal(r.files, 1001, 'both pages indexed (1000 + 1), not just page 1');
    assert.equal(r.indexed, 1001, 'one chunk per single-line file across both pages');
    assert.equal(r.truncated, false, 'below MAX_FILES cap → not truncated');
  } finally {
    global.fetch = orig;
    dbmod.closeDb();
    for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpDb + s); } catch { /* ok */ } }
  }
});

// #7: a 429 on the folder list is retried (with Retry-After/backoff) rather
// than aborting the whole index. retryDelayMs:0 keeps the test instant.
test('indexBoxFolder retries a 429 (rate limit) instead of aborting', async () => {
  const dbmod = await import('../kb/db.mjs');
  dbmod.closeDb();
  for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpDb + s); } catch { /* ok */ } }
  const { getDb } = await import('../kb/db.mjs');
  const { registerUser } = await import('../server/users.mjs');
  const db = getDb();
  const userId = registerUser(db, { email: `box429-${Math.floor(performance.now()*1000)}@ex.com`, password: 'pw-12345678' }).id;
  const { indexBoxFolder } = await import('../connectors/box.mjs');

  let listCalls = 0;
  const orig = global.fetch;
  global.fetch = async (urlStr) => {
    const url = String(urlStr);
    const json = (o, ok = true, status = 200) => ({ ok, status, headers: { get: () => null }, json: async () => o, text: async () => '' });
    if (url === 'https://api.box.com/oauth2/token') return json({ access_token: 'tok' });
    if (url.includes('/folders/F/items')) {
      listCalls += 1;
      if (listCalls === 1) return { ok: false, status: 429, headers: { get: (k) => (k.toLowerCase() === 'retry-after' ? '0' : null) }, json: async () => ({}), text: async () => '' };
      return json({ entries: [{ type: 'file', id: '1', name: 'a.md', modified_at: 'T' }] });
    }
    if (url.includes('/files/1?')) return json({ representations: { entries: [
      { representation: 'extracted_text', status: { state: 'success' }, content: { url_template: 'https://dl.box.com/1/text{+asset_path}' } },
    ]}});
    if (url === 'https://dl.box.com/1/text') return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({}), text: async () => 'hi' };
    return json({}, false, 500);
  };
  try {
    const r = await indexBoxFolder(userId, { clientId: 'c', clientSecret: 's', subjectType: 'enterprise', subjectId: 'e', folderId: 'F' }, { pollDelayMs: 0, retryDelayMs: 0 });
    assert.equal(listCalls, 2, 'folder list retried once after the 429');
    assert.equal(r.indexed, 1, 'indexed the file after the retry succeeded');
  } finally {
    global.fetch = orig;
    dbmod.closeDb();
    for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpDb + s); } catch { /* ok */ } }
  }
});

// #6: a 401 (expired CCG token) triggers a one-time token refresh + retry,
// instead of the request silently failing (which would mass-skip documents).
test('indexBoxFolder refreshes the token on a 401 and retries', async () => {
  const dbmod = await import('../kb/db.mjs');
  dbmod.closeDb();
  for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpDb + s); } catch { /* ok */ } }
  const { getDb } = await import('../kb/db.mjs');
  const { registerUser } = await import('../server/users.mjs');
  const db = getDb();
  const userId = registerUser(db, { email: `box401-${Math.floor(performance.now()*1000)}@ex.com`, password: 'pw-12345678' }).id;
  const { indexBoxFolder } = await import('../connectors/box.mjs');

  let tokenCalls = 0, listCalls = 0;
  const orig = global.fetch;
  global.fetch = async (urlStr) => {
    const url = String(urlStr);
    const json = (o) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => o, text: async () => '' });
    if (url === 'https://api.box.com/oauth2/token') { tokenCalls += 1; return json({ access_token: `tok${tokenCalls}` }); }
    if (url.includes('/folders/F/items')) {
      listCalls += 1;
      if (listCalls === 1) return { ok: false, status: 401, headers: { get: () => null }, json: async () => ({}), text: async () => '' };
      return json({ entries: [{ type: 'file', id: '1', name: 'a.md', modified_at: 'T' }] });
    }
    if (url.includes('/files/1?')) return json({ representations: { entries: [
      { representation: 'extracted_text', status: { state: 'success' }, content: { url_template: 'https://dl.box.com/1/text{+asset_path}' } },
    ]}});
    if (url === 'https://dl.box.com/1/text') return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({}), text: async () => 'hi' };
    return { ok: false, status: 500, headers: { get: () => null }, json: async () => ({}), text: async () => '' };
  };
  try {
    const r = await indexBoxFolder(userId, { clientId: 'c', clientSecret: 's', subjectType: 'enterprise', subjectId: 'e', folderId: 'F' }, { pollDelayMs: 0, retryDelayMs: 0 });
    assert.equal(tokenCalls, 2, 'token was refreshed after the 401 (initial + refresh)');
    assert.equal(listCalls, 2, 'folder list retried after refresh');
    assert.equal(r.indexed, 1, 'indexed after the refresh');
  } finally {
    global.fetch = orig;
    dbmod.closeDb();
    for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpDb + s); } catch { /* ok */ } }
  }
});

test('replaceBoxIndex ingests >MAX_INGEST_BATCH rows and rolls back on failure', async () => {
  const dbmod = await import('../kb/db.mjs');
  dbmod.closeDb();
  for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpDb + s); } catch { /* ok */ } }
  const { getDb, MAX_INGEST_BATCH } = await import('../kb/db.mjs');
  const { registerUser } = await import('../server/users.mjs');
  const db = getDb();
  const userId = registerUser(db, { email: `boxrep-${Math.floor(performance.now()*1000)}@ex.com`, password: 'pw-12345678' }).id;
  const { replaceBoxIndex } = await import('../connectors/box.mjs');
  const row = (i) => ({ kind: 'doc', ref: `box:F:${i}`, chunkIdx: 0, title: `t${i}`, body: `c${i}`, meta: {} });
  try {
    const n = MAX_INGEST_BATCH + 10;
    const big = Array.from({ length: n }, (_, i) => row(i));
    assert.equal(replaceBoxIndex(userId, 'F', big), n);
    const count = () => db.prepare("SELECT COUNT(*) c FROM sources WHERE user_id=? AND kind='doc'").get(userId).c;
    assert.equal(count(), n);
    // A bad row in the SECOND page must leave the old index intact.
    const bad = Array.from({ length: n }, (_, i) => row(i));
    // A title whose String() coercion throws aborts the second page.
    bad[MAX_INGEST_BATCH + 1] = { ...row(MAX_INGEST_BATCH + 1), title: { toString() { throw new Error('boom'); } } };
    assert.throws(() => replaceBoxIndex(userId, 'F', bad));
    assert.equal(count(), n, 'old rows survive a failed re-index');
  } finally {
    dbmod.closeDb();
    for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpDb + s); } catch { /* ok */ } }
  }
});

test('replaceBoxIndex keeps the rows of a file whose fetch failed and replaces the rest', async () => {
  const dbmod = await import('../kb/db.mjs');
  dbmod.closeDb();
  for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpDb + s); } catch { /* ok */ } }
  const { getDb } = await import('../kb/db.mjs');
  const { registerUser } = await import('../server/users.mjs');
  const db = getDb();
  const userId = registerUser(db, { email: `boxkeep-${Math.floor(performance.now()*1000)}@ex.com`, password: 'pw-12345678' }).id;
  const { replaceBoxIndex } = await import('../connectors/box.mjs');
  const row = (id, body) => ({ kind: 'doc', ref: `box:F:${id}`, chunkIdx: 0, title: id, body, meta: {} });
  const refs = () => db.prepare("SELECT ref, body FROM sources WHERE user_id=? AND kind='doc' ORDER BY ref").all(userId).map((r) => `${r.ref}=${r.body}`);
  try {
    replaceBoxIndex(userId, 'F', [row('a', 'a1'), row('b', 'b1'), row('gone', 'g1')]);
    // b failed this run: it keeps b1; a is replaced; gone (no longer listed) is dropped.
    replaceBoxIndex(userId, 'F', [row('a', 'a2')], ['box:F:b']);
    assert.deepEqual(refs(), ['box:F:a=a2', 'box:F:b=b1']);
  } finally {
    dbmod.closeDb();
    for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpDb + s); } catch { /* ok */ } }
  }
});

const stubRes = (status, body = '', headers = {}) => new Response(status === 204 ? null : body, { status, headers });
const staticSession = (t = 'tok') => ({ ensure: async () => t, refresh: async () => { throw new Error('no refresh'); } });

test('auth code and refresh forms carry the client secret and the PKCE verifier', () => {
  const a = new URLSearchParams(buildAuthCodeForm({ clientId: 'cid', clientSecret: 'sec', code: 'c1', redirectUri: 'http://127.0.0.1:3456/cb', codeVerifier: 'v1' }));
  assert.deepEqual([a.get('grant_type'), a.get('code'), a.get('client_secret'), a.get('redirect_uri'), a.get('code_verifier')],
    ['authorization_code', 'c1', 'sec', 'http://127.0.0.1:3456/cb', 'v1']);
  const r = new URLSearchParams(buildRefreshForm({ clientId: 'cid', clientSecret: 'sec', refreshToken: 'rt' }));
  assert.deepEqual([r.get('grant_type'), r.get('refresh_token'), r.get('client_id')], ['refresh_token', 'rt', 'cid']);
});

test('boxRequest sends method and body, and refuses a redirect on a write', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => { seen.push([init.method, init.body?.toString()]); return stubRes(302, '', { location: 'https://api.box.com/elsewhere' }); };
  await assert.rejects(boxRequest(staticSession(), 'https://upload.box.com/api/2.0/files/content', { method: 'POST', body: Buffer.from('x'), fetchImpl }),
    (e) => e.code === 'BOX_FETCH_REFUSED');
  assert.deepEqual(seen, [['POST', 'x']]);
});

test('boxRequest returns a 429 at once when retry-after is above maxWaitMs, and retries a short one', async () => {
  let calls = 0;
  const long = async () => { calls += 1; return stubRes(429, '{}', { 'retry-after': '120' }); };
  assert.equal((await boxRequest(staticSession(), 'https://api.box.com/2.0/folders/0', { fetchImpl: long, maxWaitMs: 10_000 })).status, 429);
  assert.equal(calls, 1);
  let n = 0;
  const short = async () => (++n === 1 ? stubRes(429, '{}', { 'retry-after': '0' }) : stubRes(200, '{}'));
  assert.equal((await boxRequest(staticSession(), 'https://api.box.com/2.0/folders/0', { fetchImpl: short, maxWaitMs: 10_000 })).status, 200);
});

test('postToken reports the Box error code and never puts the secret in the message', async () => {
  const fetchImpl = async () => stubRes(400, JSON.stringify({ error: 'invalid_grant', error_description: 'Invalid refresh token' }));
  await assert.rejects(postToken(buildRefreshForm({ clientId: 'cid', clientSecret: 'very-secret-value', refreshToken: 'rt' }), { fetchImpl }),
    (e) => e.code === 'BOX_AUTH_FAILED' && e.boxError === 'invalid_grant' && e.status === 400 && !e.message.includes('very-secret-value'));
});

test('readCappedBuffer returns bytes, an empty buffer for no body, and refuses an oversize body', async () => {
  assert.deepEqual([...(await readCappedBuffer(stubRes(200, new Uint8Array([1, 2, 3])), 10))], [1, 2, 3]);
  assert.equal((await readCappedBuffer(stubRes(204), 10)).length, 0);
  await assert.rejects(readCappedBuffer(stubRes(200, new Uint8Array(11)), 10), (e) => e.code === 'BOX_FETCH_REFUSED');
});
