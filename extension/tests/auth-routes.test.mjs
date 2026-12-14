// HTTP-level tests for server/auth-routes.mjs handleAuth().
// Uses the same req/res double pattern as activity-routes.test.mjs.
// NOTE: rate-limit buckets are module-global — each test uses a unique
// fake IP (auto-incremented) unless it is specifically testing limits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';

process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY  = 'b'.repeat(48);
process.env.NODE_ENV = 'test';
// Never let a plugin-update route spawn the real `claude` CLI.
process.env.LLMIDE_CLAUDE_BIN_DISABLED = '1';
// Saving a forge token would otherwise run the real `glab` / `gh` on this machine (server/cli-login.mjs).
process.env.LLMIDE_CLI_LOGIN = '0';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Every fixture lives in a private temp dir per run: fixed paths under tests/ were shared by any two
// concurrent runs (a pre-push gate and another session), which wiped and installed into each other's dirs.
const fixtureRoot = fs.mkdtempSync(path.join(tmpdir(), 'llmide-auth-routes-'));
process.on('exit', () => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
const tmpDb = path.join(fixtureRoot, '_auth-routes-test.db');
process.env.LLMIDE_DB_PATH = tmpDb;
for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpDb + s); } catch { /* ok */ } }

// Plugin + Claude-bridge routes call claude-adapter.mjs/loader.mjs with NO
// override params, so they always resolve via these env vars. Must be set
// before the first request touches either route family — the native plugin
// registry in llm_agent/skills/registry.mjs caches its directory listing at
// first load and only re-scans on an explicit reload, so a fixture swapped
// in later would be invisible to it.
const claudePluginsFixture = path.join(fixtureRoot, '_claude-plugins-fixture');
process.env.CLAUDE_PLUGINS_DIR = claudePluginsFixture;
const codexHomeFixture = path.join(fixtureRoot, '_codex-home-fixture');
process.env.CODEX_HOME_DIR = codexHomeFixture;
// llm-sources registry state lives at dirname(LLMIDE_PLUGIN_DIR)/llm-sources.json.
// With a flat fixture dir that lands in extension/tests/ itself — a PERSISTED
// (gitignored) file carrying machine-specific source paths, so CI (no file)
// and local (stale file) would exercise different registry states. Nesting
// the fixture one level puts the registry inside the wiped-per-run directory.
const llmidePluginFixture = path.join(fixtureRoot, '_llmide-plugins-fixture', 'plugins');
process.env.LLMIDE_PLUGIN_DIR = llmidePluginFixture;
// resolveCentralSkillsRepo() prefers SKILLS_REPO, then the repo's .skills
// submodule, then well-known home-dir locations. CI checks out neither the
// submodule nor those locations, so the builtin source would seed with
// location=null. Pinning the env var to a fixture repo makes builtin
// resolvable identically in every environment — it's the only always-on
// source now (no fallback copy), so tests below that list/toggle it need it
// to actually resolve.
const skillsRepoFixture = path.join(fixtureRoot, '_skills-repo-fixture');
process.env.SKILLS_REPO = skillsRepoFixture;
// The llm-sources "update" route calls syncBuiltin() for a builtin-origin
// source (registry.mjs), which runs a REAL `git submodule update --init
// .skills` under `process.env.LLMIDE_REPO_ROOT || repoRootFallback()`. Every
// seeded builtin source has origin 'builtin' (seedBuiltinOnce()), so a test
// below that PUTs /auth/me/llm-sources/update with id 'builtin' hits this for
// real. Without pinning the env var, repoRootFallback() resolves to the ACTUAL
// repo root and the command runs against the real .skills checkout — moving
// its HEAD to whatever the parent repo's index currently pins, discarding any
// local commit made there. Point it at a fixture dir instead (no .gitmodules
// needed — the git command just fails harmlessly and is caught).
const repoRootFixture = path.join(fixtureRoot, '_auth-routes-repo-root-fixture');
process.env.LLMIDE_REPO_ROOT = repoRootFixture;
for (const dir of [claudePluginsFixture, codexHomeFixture, llmidePluginFixture, repoRootFixture]) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}
fs.rmSync(skillsRepoFixture, { recursive: true, force: true });
fs.mkdirSync(skillsRepoFixture, { recursive: true });
fs.writeFileSync(path.join(skillsRepoFixture, 'registry.yaml'), 'registryVersion: "3.0.0"\n', 'utf8');
fs.writeFileSync(path.join(codexHomeFixture, 'config.toml'), '', 'utf8');
process.env.CODEX_CONFIG_PATH = path.join(codexHomeFixture, 'config.toml');

// Catalog adds look up the latest package version; never let a test reach the network.
const { _setRegistryFetchForTests, _resetRegistryCacheForTests } = await import('../mcp/registry-versions.mjs');
let registryLatest = { '@playwright/mcp': '1.2.3', 'pkg-one': '2.0.0' };
_setRegistryFetchForTests(async (url) => {
  const name = decodeURIComponent(String(url).split('/-/package/')[1]?.split('/dist-tags')[0] ?? '');
  if (registryLatest === null || !registryLatest[name]) return { ok: false, status: 503, json: async () => ({}) };
  return { ok: true, status: 200, json: async () => ({ latest: registryLatest[name] }) };
});
const kb = await import('../kb/db.mjs');
import { grant } from './helpers/grant.mjs';
const { handleAuth, isAuthRoute } = await import('../server/auth-routes.mjs');
const { handleExtensionRoute, isExtensionRoute } = await import('../routes/extension-routes.mjs');
const { authenticate, isPublicPath } = await import('../server/auth.mjs');
const jwtMod = await import('../server/jwt.mjs');

const noopLogger = { info() {}, warn() {}, error() {}, child() { return this; } };

let ipCounter = 0;
function makeReq({ method, url, body, rawBody, user, headers = {}, ip }) {
  // rawBody carries pre-encoded bytes (e.g. a zip) that must NOT be
  // JSON.stringify'd like a normal test body.
  const chunks = rawBody != null ? [rawBody] : body == null ? [] : [Buffer.from(JSON.stringify(body))];
  const req = {
    method,
    url,
    headers,
    user,
    socket: { remoteAddress: ip || `10.0.0.${++ipCounter}` },
    on(event, cb) {
      if (event === 'data') chunks.forEach((c) => cb(c));
      else if (event === 'end') cb();
      return req;
    },
  };
  return req;
}

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    _body: '',
    headersSent: false,
    writeHead(code, headers) { this.statusCode = code; this.headersSent = true; Object.assign(this.headers, headers || {}); },
    setHeader(k, v) { this.headers[k] = v; },
    write(chunk) { this._body += chunk; },
    end(chunk) { if (chunk) this._body += chunk; this.ended = true; },
    json() { return JSON.parse(this._body); },
  };
}

async function callAuth(reqOpts) {
  const req = makeReq(reqOpts);
  const res = makeRes();
  // Same dispatch order as server.mjs: auth routes first, then the extension routes.
  const handler = isExtensionRoute(req.url) ? handleExtensionRoute : handleAuth;
  await handler(req, res, { db: kb.getDb(), logger: noopLogger, requestId: 'test-req' });
  return res;
}

let emailCounter = 0;
function uniqueEmail() { return `auth-routes-${Date.now()}-${++emailCounter}@example.com`; }
const PASSWORD = 'CorrectHorseBattery';

async function registerAndLogin() {
  const email = uniqueEmail();
  const reg = await callAuth({ method: 'POST', url: '/auth/register', body: { email, password: PASSWORD, displayName: 'T' } });
  assert.equal(reg.statusCode, 201, reg._body);
  const login = await callAuth({ method: 'POST', url: '/auth/login', body: { email, password: PASSWORD } });
  assert.equal(login.statusCode, 200, login._body);
  return { email, ...login.json() };
}

// ADR 0021: an admin-gated route reads the caller's `members` row, never the JWT `role` claim. A test
// that exercises an admin route grants its own account the admin role directly — the grant routes have
// their own tests in team-routes.test.mjs.
function adminUser(userId) {
  kb.getDb().prepare("UPDATE members SET team_role = 'admin' WHERE user_id = ?").run(userId);
  return { id: userId };
}

// The owner is the first account registered on this install (the register route promotes it).
function ownerUser() {
  const row = kb.getDb().prepare("SELECT user_id FROM members WHERE team_role = 'owner'").get();
  assert.ok(row, 'the install has an owner');
  return { id: row.user_id };
}

// ---- routing predicate -------------------------------------------------

test('isAuthRoute matches auth paths and strips query strings', () => {
  assert.equal(isAuthRoute('/auth/login'), true);
  assert.equal(isAuthRoute('/auth/me/audit?limit=5'), true);
  assert.equal(isAuthRoute('/kb/search'), false);
  assert.equal(isAuthRoute('/auth/definitely-not-a-route'), false);
  assert.equal(isAuthRoute('/auth/slack/start'), true);
  assert.equal(isAuthRoute('/auth/slack/callback'), true);
  assert.equal(isAuthRoute('/auth/slack/status?state=abc'), true);
});

// ---- public routes -----------------------------------------------------

test('GET /auth/well-known exposes discovery fields', async () => {
  const res = await callAuth({ method: 'GET', url: '/auth/well-known' });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(typeof body.registrationOpen, 'boolean');
  assert.ok(Array.isArray(body.vaultKeys) && body.vaultKeys.includes('github.token'));
});

test('POST /auth/register creates a user; duplicate email is refused', async () => {
  const email = uniqueEmail();
  const res = await callAuth({ method: 'POST', url: '/auth/register', body: { email, password: PASSWORD } });
  assert.equal(res.statusCode, 201, res._body);
  const user = res.json().user;
  assert.equal(user.email, email);
  assert.ok(user.id);

  const dup = await callAuth({ method: 'POST', url: '/auth/register', body: { email, password: PASSWORD } });
  assert.equal(dup.statusCode, 409, dup._body);
  assert.equal(dup.json().error.code, 'CONFLICT');
});

test('POST /auth/register rejects invalid JSON body with 400', async () => {
  // Hand-built req: raw invalid-JSON chunk (makeReq always JSON-encodes).
  const raw = Buffer.from('{not json');
  const req = {
    method: 'POST',
    url: '/auth/register',
    headers: {},
    socket: { remoteAddress: `10.0.1.${++ipCounter}` },
    on(event, cb) {
      if (event === 'data') cb(raw);
      else if (event === 'end') cb();
      return req;
    },
  };
  const res = makeRes();
  await handleAuth(req, res, { db: kb.getDb(), logger: noopLogger, requestId: 'test-req' });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().error.code, 'VALIDATION_FAILED');
});

test('failed logins are throttled per email without locking out a correct password', async () => {
  const { email } = await registerAndLogin();
  for (let i = 1; i <= 10; i++) {
    const r = await callAuth({ method: 'POST', url: '/auth/login', ip: `10.9.0.${i}`, body: { email, password: 'wrong-password' } });
    assert.equal(r.statusCode, 401, `attempt ${i}: ${r._body}`);
  }
  // The 11th wrong guess from a fresh IP is refused by the looser email bucket...
  const blockedWrong = await callAuth({ method: 'POST', url: '/auth/login', ip: '10.9.1.1', body: { email, password: 'wrong-password' } });
  assert.equal(blockedWrong.statusCode, 429);
  assert.equal(blockedWrong.json().error.code, 'RATE_LIMITED');
  // ...but the correct password from a fresh IP still works: no account lockout.
  const correct = await callAuth({ method: 'POST', url: '/auth/login', ip: '10.9.1.2', body: { email, password: PASSWORD } });
  assert.equal(correct.statusCode, 200, correct._body);
});

test('a spray from one IP is hard-blocked for that email and IP only', async () => {
  const { email } = await registerAndLogin();
  const ip = '10.9.2.1';
  for (let i = 1; i <= 10; i++) {
    const r = await callAuth({ method: 'POST', url: '/auth/login', ip, body: { email, password: 'wrong-password' } });
    assert.equal(r.statusCode, 401, `attempt ${i}: ${r._body}`);
  }
  const sameIp = await callAuth({ method: 'POST', url: '/auth/login', ip, body: { email, password: PASSWORD } });
  assert.equal(sameIp.statusCode, 429, 'the offending address is blocked');
  const otherIp = await callAuth({ method: 'POST', url: '/auth/login', ip: '10.9.2.2', body: { email, password: PASSWORD } });
  assert.equal(otherIp.statusCode, 200, 'another address can still sign in');
});

test('POST /auth/login returns a session; wrong password → 401', async () => {
  const email = uniqueEmail();
  await callAuth({ method: 'POST', url: '/auth/register', body: { email, password: PASSWORD } });
  const ok = await callAuth({ method: 'POST', url: '/auth/login', body: { email, password: PASSWORD } });
  assert.equal(ok.statusCode, 200, ok._body);
  const session = ok.json();
  assert.equal(session.accessToken.split('.').length, 3, 'JWT has three segments');
  assert.ok(session.refreshToken.length > 20);
  assert.equal(session.user.email, email);
  assert.equal(typeof session.accessTokenTTLSec, 'number');

  const bad = await callAuth({ method: 'POST', url: '/auth/login', body: { email, password: 'wrong-password' } });
  assert.equal(bad.statusCode, 401);
});

// Backdate a token's rotation past the retry grace window.
function ageRotation(rawToken, seconds) {
  const { hashRefreshToken } = jwtMod;
  kb.getDb().prepare(
    `UPDATE refresh_tokens SET revoked_at = datetime('now', ?) WHERE token_hash = ?`,
  ).run(`-${seconds} seconds`, hashRefreshToken(rawToken));
}

test('POST /auth/refresh: replaying the old token AFTER the grace window revokes the whole family', async () => {
  const { refreshToken } = await registerAndLogin();

  const first = await callAuth({ method: 'POST', url: '/auth/refresh', body: { refreshToken } });
  assert.equal(first.statusCode, 200, first._body);
  const rotated = first.json().refreshToken;
  assert.ok(rotated && rotated !== refreshToken, 'refresh token rotated on use');

  // Outside the grace window a replay of a rotated token is a theft signal:
  // refreshSession calls logoutAll() and revokes EVERY refresh token for the
  // user — including the unused sibling `rotated`.
  ageRotation(refreshToken, 120);
  const replay = await callAuth({ method: 'POST', url: '/auth/refresh', body: { refreshToken } });
  assert.equal(replay.statusCode, 401, 'replayed refresh token is rejected');

  const second = await callAuth({ method: 'POST', url: '/auth/refresh', body: { refreshToken: rotated } });
  assert.equal(second.statusCode, 401, 'reuse-detection revokes the whole session family, including the just-rotated sibling');
});

test('POST /auth/refresh: a retry with the old token inside the grace window succeeds (lost response)', async () => {
  // The client's first /auth/refresh rotated the token, but the response was
  // lost (timeout / sleep), so it still holds the old token and retries.
  const { refreshToken } = await registerAndLogin();
  const lost = await callAuth({ method: 'POST', url: '/auth/refresh', body: { refreshToken } });
  assert.equal(lost.statusCode, 200, lost._body);
  const neverDelivered = lost.json().refreshToken;

  const retry = await callAuth({ method: 'POST', url: '/auth/refresh', body: { refreshToken } });
  assert.equal(retry.statusCode, 200, `retry within window must succeed: ${retry._body}`);
  const recovered = retry.json().refreshToken;
  assert.ok(recovered && recovered !== refreshToken && recovered !== neverDelivered);
  assert.ok(retry.json().user, 'retry response keeps the session contract');

  // No logoutAll: the recovered token keeps working.
  const next = await callAuth({ method: 'POST', url: '/auth/refresh', body: { refreshToken: recovered } });
  assert.equal(next.statusCode, 200, 'session survives the retry');
});

test('POST /auth/refresh retry: kills access tokens from the lost response, keeps the retry token valid', async () => {
  const { authenticate } = await import('../server/auth.mjs');
  const { refreshToken } = await registerAndLogin();
  const lost = await callAuth({ method: 'POST', url: '/auth/refresh', body: { refreshToken } });
  const lostAccess = lost.json().accessToken;
  // Push the lost response's access token into an earlier second so the
  // retry's cutoff is strictly after its iat.
  const { signAccessToken, verifyAccessToken } = jwtMod;
  const claims = verifyAccessToken(lostAccess);
  const realNow = Date.now;
  Date.now = () => realNow() - 5000;
  const olderAccess = signAccessToken({ userId: claims.userId, role: claims.role });
  Date.now = realNow;

  const retry = await callAuth({ method: 'POST', url: '/auth/refresh', body: { refreshToken } });
  assert.equal(retry.statusCode, 200, retry._body);
  const gate = (tok) => authenticate({ method: 'GET', url: '/auth/me', headers: { authorization: `Bearer ${tok}` } });
  assert.throws(() => gate(olderAccess), /revoked/i, 'pre-retry access token is dead');
  assert.equal(gate(retry.json().accessToken), true, 'access token minted by the retry (same second as the cutoff) is valid');
});

test('POST /auth/refresh retry: the killed successor is NOT retry-eligible (no ping-pong)', async () => {
  const { refreshToken } = await registerAndLogin();
  const lost = await callAuth({ method: 'POST', url: '/auth/refresh', body: { refreshToken } });
  const killedSuccessor = lost.json().refreshToken;
  const retry = await callAuth({ method: 'POST', url: '/auth/refresh', body: { refreshToken } });
  assert.equal(retry.statusCode, 200, retry._body);
  const recovered = retry.json().refreshToken;

  // Within 60 s, presenting the killed successor is theft → logoutAll.
  const replay = await callAuth({ method: 'POST', url: '/auth/refresh', body: { refreshToken: killedSuccessor } });
  assert.equal(replay.statusCode, 401);
  const after = await callAuth({ method: 'POST', url: '/auth/refresh', body: { refreshToken: recovered } });
  assert.equal(after.statusCode, 401, 'logoutAll revoked the recovered token too');
});

test('POST /auth/refresh: old token replayed after its successor was USED revokes the whole family', async () => {
  const { refreshToken } = await registerAndLogin();
  const first = await callAuth({ method: 'POST', url: '/auth/refresh', body: { refreshToken } });
  assert.equal(first.statusCode, 200, first._body);
  const rotated = first.json().refreshToken;
  const used = await callAuth({ method: 'POST', url: '/auth/refresh', body: { refreshToken: rotated } });
  assert.equal(used.statusCode, 200, 'successor used normally');
  const latest = used.json().refreshToken;

  // Within the window, but the successor has been used: two holders → theft.
  const replay = await callAuth({ method: 'POST', url: '/auth/refresh', body: { refreshToken } });
  assert.equal(replay.statusCode, 401, 'replay after successor use is rejected');
  const after = await callAuth({ method: 'POST', url: '/auth/refresh', body: { refreshToken: latest } });
  assert.equal(after.statusCode, 401, 'logoutAll revoked the live token too');
});

test('POST /auth/refresh: a token revoked by logout is never retry-eligible', async () => {
  const { refreshToken } = await registerAndLogin();
  const { logout } = await import('../server/users.mjs');
  logout(kb.getDb(), refreshToken);
  const replay = await callAuth({ method: 'POST', url: '/auth/refresh', body: { refreshToken } });
  assert.equal(replay.statusCode, 401);
});

test('POST /auth/refresh: a logout-revoked token is a plain 401 and does NOT revoke other sessions', async () => {
  const a = await registerAndLogin();
  const login2 = await callAuth({ method: 'POST', url: '/auth/login', body: { email: a.email, password: PASSWORD } });
  assert.equal(login2.statusCode, 200, login2._body);
  const other = login2.json().refreshToken;
  const { logout } = await import('../server/users.mjs');
  logout(kb.getDb(), a.refreshToken);
  const replay = await callAuth({ method: 'POST', url: '/auth/refresh', body: { refreshToken: a.refreshToken } });
  assert.equal(replay.statusCode, 401);
  const stillOk = await callAuth({ method: 'POST', url: '/auth/refresh', body: { refreshToken: other } });
  assert.equal(stillOk.statusCode, 200, 'explicit logout of one device must not log out the others');
});

test('POST /auth/refresh response carries the user object (client session contract)', async () => {
  // The Mac app decodes this response as SessionResponse, whose `user`
  // field is required. When refresh omitted `user`, every refresh failed
  // decoding client-side AFTER the server had already rotated the token;
  // the client kept the old (revoked) token, replayed it ~25s later, and
  // the theft heuristic in refreshSession logged the user out everywhere.
  const { email, refreshToken } = await registerAndLogin();
  const r = await callAuth({ method: 'POST', url: '/auth/refresh', body: { refreshToken } });
  assert.equal(r.statusCode, 200, r._body);
  const session = r.json();
  assert.ok(session.user, 'refresh response must include the user object');
  assert.equal(session.user.email, email);
  // Pin every field the Mac's UserInfo decoder requires (id, email,
  // displayName, role) — a missing one fails the whole client-side decode,
  // which is the exact bug class this test exists to prevent.
  assert.equal(typeof session.user.id, 'string');
  assert.equal(typeof session.user.displayName, 'string');
  assert.equal(typeof session.user.role, 'string');
  assert.equal(typeof session.accessTokenTTLSec, 'number');
});

test('POST /auth/refresh rotation: rotated token works when the old one is never replayed', async () => {
  // Companion to the theft-detection test above: absent any replay of a
  // revoked token, the newly rotated token is fully usable. This isolates
  // "rotation issues a working token" from "replay nukes the family".
  const { refreshToken } = await registerAndLogin();

  const first = await callAuth({ method: 'POST', url: '/auth/refresh', body: { refreshToken } });
  assert.equal(first.statusCode, 200, first._body);
  const rotated = first.json().refreshToken;

  const second = await callAuth({ method: 'POST', url: '/auth/refresh', body: { refreshToken: rotated } });
  assert.equal(second.statusCode, 200, 'rotated token works when not preceded by a replay of its predecessor');
  assert.ok(second.json().refreshToken !== rotated, 'second rotation issues yet another new token');
});

test('POST /auth/register is rate-limited per IP (429 + Retry-After)', async () => {
  // authRegister bucket: capacity 3 per IP (server/rate-limit.mjs).
  const ip = '10.99.99.99';
  let got429 = null;
  for (let i = 0; i < 5; i++) {
    const res = await callAuth({ method: 'POST', url: '/auth/register', ip, body: { email: uniqueEmail(), password: PASSWORD } });
    if (res.statusCode === 429) { got429 = res; break; }
  }
  assert.ok(got429, 'expected a 429 within 5 attempts from one IP');
  assert.ok(Number(got429.headers['Retry-After']) > 0, 'Retry-After header present');
});

test('GET /auth/*/callback is rate-limited per IP — the public OAuth redirects had no bucket', async () => {
  // authPublic bucket: capacity 10 per IP. A bogus state is rejected before
  // any outbound exchange, so this loop costs lookups only — but a public
  // GET with no throttle is still a free loop.
  const ip = `10.0.9.${++ipCounter}`;
  let got429 = null;
  for (let i = 0; i < 12; i += 1) {
    const res = await callAuth({ method: 'GET', url: `/auth/google/callback?state=bogus${i}`, ip });
    if (res.statusCode === 429) { got429 = res; break; }
  }
  assert.ok(got429, 'expected a 429 within 12 callback hits from one IP');
  assert.ok(Number(got429.headers['Retry-After']) > 0, 'Retry-After header present');
  // A browser tab is looking at this route, so the 429 is the HTML page.
  assert.equal(got429.headers['Content-Type'], 'text/html');
  assert.match(got429._body, /Too many sign-in attempts/);
  // All three callbacks share that IP's bucket…
  const slack = await callAuth({ method: 'GET', url: '/auth/slack/callback?state=bogus', ip });
  assert.equal(slack.statusCode, 429);
  const mcp = await callAuth({ method: 'GET', url: '/auth/mcp-connector/callback?state=bogus', ip });
  assert.equal(mcp.statusCode, 429);
  // …and a different IP is unaffected.
  const fresh = await callAuth({ method: 'GET', url: '/auth/slack/callback?state=bogus' });
  assert.notEqual(fresh.statusCode, 429);
});

// ---- authenticated routes ------------------------------------------------
// handleAuth expects req.user pre-set by the authenticate middleware;
// we set it directly (unit boundary is the route handler, not the JWT).

test('authed routes reject requests without req.user (401 guard)', async () => {
  const res = await callAuth({ method: 'GET', url: '/auth/me' });
  assert.equal(res.statusCode, 401);
  assert.equal(res.json().error.code, 'AUTH_REQUIRED');
});

test('GET /auth/me returns the profile; unknown id → 404', async () => {
  const { user } = await registerAndLogin();
  const ok = await callAuth({ method: 'GET', url: '/auth/me', user: { id: user.id } });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().email, user.email);

  const gone = await callAuth({ method: 'GET', url: '/auth/me', user: { id: 'u_does_not_exist' } });
  assert.equal(gone.statusCode, 404);
});

test('GET /auth/me carries the caller\'s member authority (ADR 0021)', async () => {
  // The first account on the install is the owner; the one registered here is a member with execute.
  const owner = await callAuth({ method: 'GET', url: '/auth/me', user: ownerUser() });
  assert.equal(owner.statusCode, 200);
  assert.deepEqual(owner.json().member, {
    teamRole: 'owner', maxMode: 'execute', usdCapMonth: 0,
    permissions: ['self.read', 'self.write', 'model.ask', 'model.read', 'model.exec', 'fs.read', 'fs.write',
      'external.read', 'external.write', 'install', 'admin', 'project.admin', 'host'],
  });
  assert.ok(Array.isArray(owner.json().member.permissions) && owner.json().member.permissions.includes('self.read'));

  const { user } = await registerAndLogin();
  const me = await callAuth({ method: 'GET', url: '/auth/me', user: { id: user.id } });
  assert.equal(me.statusCode, 200);
  assert.deepEqual(me.json().member, {
    teamRole: 'member', maxMode: 'execute', usdCapMonth: 0,
    permissions: ['self.read', 'self.write', 'model.ask', 'model.read', 'model.exec', 'fs.read', 'fs.write',
      'external.read', 'external.write', 'install', 'host'],
  });
});

test('registration grants a members row in the same request', async () => {
  const { user } = await registerAndLogin();
  const row = kb.getDb().prepare('SELECT team_role, max_mode, usd_cap_month FROM members WHERE user_id = ?').get(user.id);
  assert.deepEqual(row, { team_role: 'member', max_mode: 'execute', usd_cap_month: 0 });
});

test('the first account ever registered on a fresh install becomes the owner', async () => {
  // This file's DB was created empty: the migration bootstrapped no owner (zero users), so the first
  // POST /auth/register above made one. That owner is protected from demotion (team-routes tests cover
  // the guard); here we only assert the bootstrap happened.
  const owners = kb.getDb().prepare("SELECT COUNT(*) AS n FROM members WHERE team_role = 'owner'").get().n;
  assert.equal(owners, 1);
});

test('POST /auth/logout revokes the access-token jti and all refresh tokens', async () => {
  const { user, refreshToken, accessToken } = await registerAndLogin();
  // Extract jti + exp from the real access token payload.
  const payload = JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64url').toString());
  assert.ok(payload.jti, 'access token carries a jti');

  const res = await callAuth({
    method: 'POST', url: '/auth/logout',
    user: { id: user.id, jti: payload.jti, tokenExp: payload.exp },
    body: {},
  });
  assert.equal(res.statusCode, 200, res._body);

  assert.equal(kb.isJtiRevoked(payload.jti), true, 'jti revoked');

  const refresh = await callAuth({ method: 'POST', url: '/auth/refresh', body: { refreshToken } });
  assert.equal(refresh.statusCode, 401, 'bearer-only logout revokes ALL refresh tokens (fail-safe)');
});

test('POST /auth/me/password changes the password and old creds stop working', async () => {
  const { user, email } = await registerAndLogin();
  const newPassword = 'EvenMoreCorrectStaple';
  const res = await callAuth({
    method: 'POST', url: '/auth/me/password',
    user: { id: user.id },
    body: { currentPassword: PASSWORD, newPassword },
  });
  assert.equal(res.statusCode, 200, res._body);

  const oldLogin = await callAuth({ method: 'POST', url: '/auth/login', body: { email, password: PASSWORD } });
  assert.equal(oldLogin.statusCode, 401);
  const newLogin = await callAuth({ method: 'POST', url: '/auth/login', body: { email, password: newPassword } });
  assert.equal(newLogin.statusCode, 200);
});

test('POST /auth/me/password with wrong current password → 401, audit-safe', async () => {
  const { user } = await registerAndLogin();
  const res = await callAuth({
    method: 'POST', url: '/auth/me/password',
    user: { id: user.id },
    body: { currentPassword: 'nope', newPassword: 'WhateverItWontApply1' },
  });
  assert.equal(res.statusCode, 401);
});

test('POST /auth/me/password and /auth/me/delete are throttled per user (burst 5, then 429)', async () => {
  // Each attempt runs a bcrypt compare that blocks the event loop, so a signed-in user must not be able to
  // loop them, and a stolen access token must not get unlimited online guesses at the password.
  for (const url of ['/auth/me/password', '/auth/me/delete']) {
    const { user } = await registerAndLogin();
    const body = url === '/auth/me/delete'
      ? { password: 'nope' }
      : { currentPassword: 'nope', newPassword: 'WhateverItWontApply1' };
    const statuses = [];
    let last = null;
    for (let i = 0; i < 6; i += 1) {
      last = await callAuth({ method: 'POST', url, user: { id: user.id }, body });
      statuses.push(last.statusCode);
    }
    assert.deepEqual(statuses.slice(0, 5), [401, 401, 401, 401, 401], `${url} ${statuses}`);
    assert.equal(statuses[5], 429, `${url} 6th attempt should be 429, got ${statuses}`);
    assert.equal(last.json().error.code, 'RATE_LIMITED');
    assert.ok(Number(last.headers['Retry-After']) >= 1, 'Retry-After header is set');
    // Another user is not held back by this user's bucket.
    const other = await registerAndLogin();
    const fresh = await callAuth({ method: 'POST', url, user: { id: other.user.id }, body });
    assert.equal(fresh.statusCode, 401, `${url} other user is not throttled`);
  }
});

test('registration refuses a password over 72 UTF-8 bytes; 72 bytes exactly is accepted', async () => {
  // bcrypt only hashes the first 72 bytes, so a longer password would compare equal to its prefix.
  const kana = 'あ'.repeat(25); // 25 characters but 75 bytes
  const tooLong = await callAuth({ method: 'POST', url: '/auth/register', body: { email: uniqueEmail(), password: kana } });
  assert.equal(tooLong.statusCode, 400, tooLong._body);
  assert.equal(tooLong.json().error.code, 'VALIDATION_FAILED');
  assert.match(tooLong.json().error.message, /72 bytes at most/);
  const exact = await callAuth({ method: 'POST', url: '/auth/register', body: { email: uniqueEmail(), password: 'a'.repeat(72) } });
  assert.equal(exact.statusCode, 201, exact._body);
});

test('vault secrets: set → list → delete roundtrip; unknown key refused', async () => {
  const { user } = await registerAndLogin();
  const u = { id: user.id };

  const set = await callAuth({ method: 'POST', url: '/auth/me/secrets', user: u, body: { key: 'github.token', value: 'ghp_test_value' } });
  assert.equal(set.statusCode, 200, set._body);

  let list = await callAuth({ method: 'GET', url: '/auth/me/secrets', user: u });
  assert.equal(list.statusCode, 200);
  assert.ok(list.json().secrets.some((s) => s.key === 'github.token'));

  // The desktop Settings → Repositories card also stores a GitLab PAT in the vault.
  const gl = await callAuth({ method: 'POST', url: '/auth/me/secrets', user: u, body: { key: 'gitlab.token', value: 'glpat_test' } });
  assert.equal(gl.statusCode, 200, gl._body);
  list = await callAuth({ method: 'GET', url: '/auth/me/secrets', user: u });
  assert.ok(list.json().secrets.some((s) => s.key === 'gitlab.token'));

  const bad = await callAuth({ method: 'POST', url: '/auth/me/secrets', user: u, body: { key: 'evil.key', value: 'x' } });
  assert.equal(bad.statusCode, 400);

  // Empty value deletes.
  const del = await callAuth({ method: 'POST', url: '/auth/me/secrets', user: u, body: { key: 'github.token', value: null } });
  assert.equal(del.statusCode, 200);
  await callAuth({ method: 'POST', url: '/auth/me/secrets', user: u, body: { key: 'gitlab.token', value: null } });
  list = await callAuth({ method: 'GET', url: '/auth/me/secrets', user: u });
  assert.equal(list.json().secrets.length, 0);
});

test('secrets: a custom provider key (custom.<uuid>.apiKey) can be set and cleared; MCP keys cannot', async () => {
  const { user } = await registerAndLogin();
  const u = { id: user.id };
  const key = 'custom.3f2b8c1e-0d4a-4b7e-9a51-2c6d8e9f0a1b.apiKey';
  const set = await callAuth({ method: 'POST', url: '/auth/me/secrets', user: u, body: { key, value: 'sk-test' } });
  assert.equal(set.statusCode, 200, set._body);
  let list = await callAuth({ method: 'GET', url: '/auth/me/secrets', user: u });
  assert.ok(list.json().secrets.some((s) => s.key === key));
  const del = await callAuth({ method: 'POST', url: '/auth/me/secrets', user: u, body: { key, value: '' } });
  assert.equal(del.statusCode, 200);
  list = await callAuth({ method: 'GET', url: '/auth/me/secrets', user: u });
  assert.ok(!list.json().secrets.some((s) => s.key === key));
  const mcp = await callAuth({ method: 'POST', url: '/auth/me/secrets', user: u, body: { key: 'mcp.github.token', value: 'x' } });
  assert.equal(mcp.statusCode, 400, 'MCP credentials are written by their own connect flow');
});

test('prefs: PUT stores only allow-listed keys, GET returns them', async () => {
  const { user } = await registerAndLogin();
  const u = { id: user.id };
  // Allow-list is {language, bilingual} (kb/user.mjs ALLOWED_UI_PREF_KEYS).
  const put = await callAuth({ method: 'PUT', url: '/auth/me/prefs', user: u, body: { language: 'ja', bilingual: true, evil: 'dropped' } });
  assert.equal(put.statusCode, 200, put._body);
  const prefs = put.json().prefs;
  assert.equal(prefs.language, 'ja');
  assert.equal(prefs.bilingual, true);
  assert.equal(prefs.evil, undefined, 'unknown pref keys are silently dropped');

  const get = await callAuth({ method: 'GET', url: '/auth/me/prefs', user: u });
  assert.equal(get.json().prefs.language, 'ja');
});

test('unknown authed auth-route → 404 envelope', async () => {
  const { user } = await registerAndLogin();
  const res = await callAuth({ method: 'POST', url: '/auth/definitely-not-a-route', user: { id: user.id } });
  assert.equal(res.statusCode, 404);
  assert.equal(res.json().error.code, 'NOT_FOUND');
});

// ---- password-reset public-path regression ---------------------------------
// These routes are public but were missing from auth.mjs PUBLIC_PATHS, so a
// real unauthenticated client (no Authorization header) got 401 AUTH_REQUIRED
// from the authenticate() gate in server.mjs BEFORE ever reaching the handler.
// The tests above call handleAuth directly and so bypass that gate; these run
// authenticate() first, exactly as server.mjs does on every request.

// Mimics server.mjs: authenticate() runs on EVERY request before dispatch.
// Returns { authError } if the gate rejected the request (401 before the
// handler), otherwise runs the real handler and returns { res }.
async function callThroughGate(reqOpts, logger = noopLogger) {
  const req = makeReq(reqOpts);
  const res = makeRes();
  try {
    authenticate(req);
  } catch (err) {
    return { authError: err };
  }
  await handleAuth(req, res, { db: kb.getDb(), logger, requestId: 'test-req' });
  return { res };
}

// The reset token is delivered only through the `password_reset_token` log line, so a test reads it there.
function capturingLogger() {
  const lines = [];
  return { ...noopLogger, warn(msg, fields) { lines.push({ msg, ...fields }); }, lines };
}

test('reset-request and reset-confirm are registered as public paths', () => {
  assert.equal(isPublicPath('POST', '/auth/reset-request'), true);
  assert.equal(isPublicPath('POST', '/auth/reset-confirm'), true);
});

test('authenticate() gate still rejects a non-public route with no bearer token', () => {
  // Control: proves the gate is real — a non-public path with no Authorization
  // header must throw AUTH_REQUIRED, so the passing reset tests below mean the
  // routes are genuinely exempt (not that the gate is inert).
  const req = makeReq({ method: 'GET', url: '/auth/me' });
  assert.throws(
    () => authenticate(req),
    (e) => e.code === 'AUTH_REQUIRED' && e.status === 401,
  );
});

test('POST /auth/reset-request passes the authenticate() gate with no Authorization header', async () => {
  const { authError, res } = await callThroughGate({
    method: 'POST', url: '/auth/reset-request', body: { email: uniqueEmail() },
  });
  assert.equal(authError, undefined, 'authenticate() must not reject the public reset-request route');
  assert.equal(res.statusCode, 200, res._body);
});

test('POST /auth/reset-confirm passes the authenticate() gate with no Authorization header', async () => {
  // Even with a bogus token the request must REACH the handler. The gate
  // never runs the handler when it rejects, so `authError === undefined`
  // is the signal that the route is exempt. (The handler then legitimately
  // rejects the bad token itself — that is a handler outcome, not the gate.)
  const { authError, res } = await callThroughGate({
    method: 'POST', url: '/auth/reset-confirm', body: { token: 'nope', newPassword: 'NewCorrectHorse1' },
  });
  assert.equal(authError, undefined, 'authenticate() must not reject the public reset-confirm route');
  assert.ok(res.ended, 'the reset-confirm handler must have run and produced a response');
});

/** The reset token the route wrote for `email`: a 0600 file under <data dir>/password-reset/ (never the log). */
async function resetTokenFile(email) {
  const { config } = await import('../core/config.mjs');
  const { createHash } = await import('node:crypto');
  const file = path.join(config.dataDir ?? path.dirname(config.dbPath), 'password-reset', `${createHash('sha256').update(String(email).trim().toLowerCase()).digest('hex').slice(0, 16)}.txt`);
  return { file, text: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null };
}

test('password reset flow (request → confirm) works end-to-end through the real gate with no auth', async () => {
  const { email } = await registerAndLogin();

  const logger = capturingLogger();
  const reqRes = await callThroughGate({ method: 'POST', url: '/auth/reset-request', body: { email } }, logger);
  assert.equal(reqRes.authError, undefined);
  assert.equal(reqRes.res.statusCode, 200, reqRes.res._body);
  const { file, text } = await resetTokenFile(email);
  const token = /^token: (\S+)$/m.exec(text ?? '')?.[1];
  assert.ok(token, 'the reset token must reach the operator through the data-folder file');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'the token file is owner-only');
  assert.ok(!JSON.stringify(logger.lines).includes(token), 'the token never reaches the log');

  const newPassword = 'NewCorrectHorse1';
  const confirmRes = await callThroughGate({
    method: 'POST', url: '/auth/reset-confirm', body: { token, newPassword },
  });
  assert.equal(confirmRes.authError, undefined, 'authenticate() must not reject the public reset-confirm route');
  assert.equal(confirmRes.res.statusCode, 200, confirmRes.res._body);

  // The new password is usable; the old one is not.
  const good = await callAuth({ method: 'POST', url: '/auth/login', body: { email, password: newPassword } });
  assert.equal(good.statusCode, 200, good._body);
  const bad = await callAuth({ method: 'POST', url: '/auth/login', body: { email, password: PASSWORD } });
  assert.equal(bad.statusCode, 401, bad._body);
});

test('reset-request never returns the token and a known email looks like an unknown one', async () => {
  const { email } = await registerAndLogin();
  const logger = capturingLogger();
  const known = await callThroughGate({ method: 'POST', url: '/auth/reset-request', body: { email } }, logger);
  const unknown = await callThroughGate({
    method: 'POST', url: '/auth/reset-request', body: { email: uniqueEmail() },
  }, capturingLogger());

  assert.equal(known.res.statusCode, 200, known.res._body);
  assert.equal('token' in known.res.json(), false, 'the response must never carry a reset token');
  assert.equal('expiresAt' in known.res.json(), false);
  assert.ok(logger.lines.some((line) => line.msg === 'password_reset_token_issued'), 'a known email notes that a token was issued');
  assert.ok(!JSON.stringify(logger.lines).includes(email), 'the log does not name the email');
  assert.equal(known.res.statusCode, unknown.res.statusCode);
  assert.deepEqual(known.res.json(), unknown.res.json());
  assert.equal(known.res._body, unknown.res._body);
});

// ---- plugin management ---------------------------------------------------
// Native install/toggle/reload/uninstall. Underlying functions (loader.mjs,
// installer.mjs) have their own deep unit tests — these confirm the HTTP
// layer wires method/path/admin-gate/body correctly to those functions.

function hasZip() {
  const r = spawnSync('zip', ['--version'], { stdio: 'ignore' });
  return r.status === 0;
}
const zipSkipReason = hasZip() ? null : 'system zip not available';

function buildPluginZip(manifest) {
  const stage = fs.mkdtempSync(path.join(tmpdir(), 'auth-routes-plugin-zip-'));
  const srcDir = path.join(stage, manifest.name);
  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'plugin.json'), JSON.stringify(manifest), 'utf8');
  const zipPath = path.join(stage, 'pkg.zip');
  const r = spawnSync('zip', ['-r', '-q', zipPath, manifest.name], { cwd: stage, stdio: 'pipe' });
  if (r.status !== 0) throw new Error(`zip failed: ${r.stderr?.toString()}`);
  const bytes = fs.readFileSync(zipPath);
  fs.rmSync(stage, { recursive: true, force: true });
  return bytes;
}

test('plugin lifecycle: install (admin) -> list -> toggle -> uninstall (admin)', { skip: zipSkipReason || false }, async () => {
  const { user } = await registerAndLogin();
  const admin = adminUser(user.id);
  const plain = { id: user.id };

  const before = await callAuth({ method: 'GET', url: '/auth/me/plugins', user: plain });
  assert.equal(before.statusCode, 200);
  assert.equal(before.json().pluginDir, llmidePluginFixture);
  const countBefore = before.json().plugins.length;

  const zipBytes = buildPluginZip({
    name: 'lifecycle-plugin', version: '1.0.0',
    displayName: 'Lifecycle Plugin', description: 'test fixture', author: 'test',
  });
  const install = await callAuth({ method: 'POST', url: '/auth/me/plugins/install', user: admin, rawBody: zipBytes });
  assert.equal(install.statusCode, 200, install._body);
  assert.equal(install.json().plugin.name, 'lifecycle-plugin');

  const afterInstall = await callAuth({ method: 'GET', url: '/auth/me/plugins', user: plain });
  assert.equal(afterInstall.json().plugins.length, countBefore + 1);
  const entry = afterInstall.json().plugins.find((p) => p.name === 'lifecycle-plugin');
  assert.ok(entry, 'installed plugin appears in the list');
  assert.equal(entry.enabled, false, 'plugins are opt-in, not auto-enabled');

  const toggleOn = await callAuth({ method: 'POST', url: '/auth/me/plugins/toggle', user: plain, body: { name: 'lifecycle-plugin', enabled: true } });
  assert.equal(toggleOn.statusCode, 200, toggleOn._body);
  const afterToggle = await callAuth({ method: 'GET', url: '/auth/me/plugins', user: plain });
  assert.equal(afterToggle.json().plugins.find((p) => p.name === 'lifecycle-plugin').enabled, true);

  const uninstallRes = await callAuth({ method: 'DELETE', url: '/auth/me/plugins/uninstall/lifecycle-plugin', user: admin });
  assert.equal(uninstallRes.statusCode, 200, uninstallRes._body);
  const afterUninstall = await callAuth({ method: 'GET', url: '/auth/me/plugins', user: plain });
  assert.equal(afterUninstall.json().plugins.length, countBefore);
});

function srcHeader(obj) {
  return { 'x-llmide-plugin-source': Buffer.from(JSON.stringify(obj)).toString('base64url') };
}
const GIT_SRC = { kind: 'git', url: 'https://github.com/example/demo.git', commit: 'a'.repeat(40) };

test('install with a git source header records it and lists it', { skip: zipSkipReason || false }, async () => {
  const { user } = await registerAndLogin();
  const admin = adminUser(user.id);
  const zip = buildPluginZip({ name: 'src-plugin-a', version: '1.0.0', displayName: 'A', description: 'd', author: 't' });
  const res = await callAuth({ method: 'POST', url: '/auth/me/plugins/install', user: admin, rawBody: zip, headers: srcHeader(GIT_SRC) });
  assert.equal(res.statusCode, 200, res._body);
  assert.equal(res.json().installSource.kind, 'git');
  assert.equal(res.json().plugin.replaced, false);
  const list = await callAuth({ method: 'GET', url: '/auth/me/plugins', user: { id: user.id } });
  assert.equal(list.json().plugins.find((p) => p.name === 'src-plugin-a').installSource.kind, 'git');
  await callAuth({ method: 'DELETE', url: '/auth/me/plugins/uninstall/src-plugin-a', user: admin });
});

test('invalid source header is 400 and installs nothing', { skip: zipSkipReason || false }, async () => {
  const { user } = await registerAndLogin();
  const admin = adminUser(user.id);
  const zip = buildPluginZip({ name: 'src-plugin-b', version: '1.0.0', displayName: 'B', description: 'd', author: 't' });
  const res = await callAuth({ method: 'POST', url: '/auth/me/plugins/install', user: admin, rawBody: zip, headers: srcHeader({ kind: 'git', url: 'file:///etc' }) });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().error.code, 'INVALID_SOURCE');
  assert.equal(fs.existsSync(path.join(llmidePluginFixture, 'src-plugin-b')), false);
});

test('failed install keeps the old record', { skip: zipSkipReason || false }, async () => {
  const { user } = await registerAndLogin();
  const admin = adminUser(user.id);
  const zip = buildPluginZip({ name: 'src-plugin-c', version: '1.0.0', displayName: 'C', description: 'd', author: 't' });
  await callAuth({ method: 'POST', url: '/auth/me/plugins/install', user: admin, rawBody: zip, headers: srcHeader(GIT_SRC) });
  const bad = await callAuth({ method: 'POST', url: '/auth/me/plugins/install?replace=1', user: admin, rawBody: Buffer.from('not a zip'),
    headers: srcHeader({ kind: 'git', url: 'https://github.com/example/other.git', commit: 'b'.repeat(40) }) });
  assert.notEqual(bad.statusCode, 200);
  const { getSource } = await import('../plugins/source-store.mjs');
  assert.equal(getSource('src-plugin-c').url, GIT_SRC.url);
  await callAuth({ method: 'DELETE', url: '/auth/me/plugins/uninstall/src-plugin-c', user: admin });
});

test('install without header clears a stale record when it replaces nothing', { skip: zipSkipReason || false }, async () => {
  const { user } = await registerAndLogin();
  const admin = adminUser(user.id);
  const { getSource, setSource } = await import('../plugins/source-store.mjs');
  setSource('src-plugin-d', GIT_SRC);
  const zip = buildPluginZip({ name: 'src-plugin-d', version: '1.0.0', displayName: 'D', description: 'd', author: 't' });
  const res = await callAuth({ method: 'POST', url: '/auth/me/plugins/install', user: admin, rawBody: zip });
  assert.equal(res.statusCode, 200, res._body);
  assert.equal(getSource('src-plugin-d'), null);
  assert.equal(res.json().installSource, null);
  await callAuth({ method: 'DELETE', url: '/auth/me/plugins/uninstall/src-plugin-d', user: admin });
});

test('install ?expect= guards an update against another plugin', { skip: zipSkipReason || false }, async () => {
  const { user } = await registerAndLogin();
  const admin = adminUser(user.id);
  const meta = (name, version) => ({ name, version, displayName: 'X', description: 'd', author: 't' });
  await callAuth({ method: 'POST', url: '/auth/me/plugins/install', user: admin, rawBody: buildPluginZip(meta('expect-a', '1.0.0')), headers: srcHeader(GIT_SRC) });
  await callAuth({ method: 'POST', url: '/auth/me/plugins/install', user: admin, rawBody: buildPluginZip(meta('expect-b', '1.0.0')) });

  const ok = await callAuth({ method: 'POST', url: '/auth/me/plugins/install?replace=1&expect=expect-a', user: admin, rawBody: buildPluginZip(meta('expect-a', '1.1.0')) });
  assert.equal(ok.statusCode, 200, ok._body);

  const { getSource } = await import('../plugins/source-store.mjs');
  const before = getSource('expect-b');
  const mismatch = await callAuth({ method: 'POST', url: '/auth/me/plugins/install?replace=1&expect=expect-a', user: admin,
    rawBody: buildPluginZip(meta('expect-b', '2.0.0')), headers: srcHeader(GIT_SRC) });
  assert.equal(mismatch.statusCode, 409);
  assert.equal(mismatch.json().error.code, 'NAME_MISMATCH');
  const list = (await callAuth({ method: 'GET', url: '/auth/me/plugins', user: { id: user.id } })).json().plugins;
  assert.equal(list.find((p) => p.name === 'expect-a').version, '1.1.0');
  assert.equal(list.find((p) => p.name === 'expect-b').version, '1.0.0');
  assert.deepEqual(getSource('expect-b'), before);

  const bad = await callAuth({ method: 'POST', url: '/auth/me/plugins/install?expect=Bad_Name', user: admin, rawBody: buildPluginZip(meta('expect-a', '1.2.0')) });
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.json().error.code, 'VALIDATION_FAILED');

  await callAuth({ method: 'DELETE', url: '/auth/me/plugins/uninstall/expect-a', user: admin });
  await callAuth({ method: 'DELETE', url: '/auth/me/plugins/uninstall/expect-b', user: admin });
});

test('uninstall removes the record', { skip: zipSkipReason || false }, async () => {
  const { user } = await registerAndLogin();
  const admin = adminUser(user.id);
  const zip = buildPluginZip({ name: 'src-plugin-e', version: '1.0.0', displayName: 'E', description: 'd', author: 't' });
  await callAuth({ method: 'POST', url: '/auth/me/plugins/install', user: admin, rawBody: zip, headers: srcHeader(GIT_SRC) });
  await callAuth({ method: 'DELETE', url: '/auth/me/plugins/uninstall/src-plugin-e', user: admin });
  const { getSource } = await import('../plugins/source-store.mjs');
  assert.equal(getSource('src-plugin-e'), null);
});

test('POST /auth/me/plugins/toggle validates the plugin slug and installed-state', async () => {
  const { user } = await registerAndLogin();
  const u = { id: user.id };

  const badSlug = await callAuth({ method: 'POST', url: '/auth/me/plugins/toggle', user: u, body: { name: '../evil', enabled: true } });
  assert.equal(badSlug.statusCode, 400);
  assert.equal(badSlug.json().error.code, 'VALIDATION_FAILED');

  const notInstalled = await callAuth({ method: 'POST', url: '/auth/me/plugins/toggle', user: u, body: { name: 'never-installed-plugin', enabled: true } });
  assert.equal(notInstalled.statusCode, 400);
});

test('plugin management routes need an engineer with execute (plan H1.2)', async () => {
  // The 2026-08-20 "every user is an admin" rule is retired: authority comes from `members`.
  const { user } = await registerAndLogin(); // second+ account on this install → member
  const viewer = { id: user.id };
  grant(kb.getDb(), user.id, { teamRole: 'viewer', maxMode: 'read_only' });
  const calls = [
    { method: 'POST', url: '/auth/me/plugins/reload' },
    { method: 'POST', url: '/auth/me/plugins/install', rawBody: Buffer.from('not a zip') },
    { method: 'DELETE', url: '/auth/me/plugins/uninstall/whatever' },
    { method: 'POST', url: '/auth/me/claude-plugins/import', body: { source: 'installed', name: 'whatever' } },
  ];
  for (const c of calls) {
    const res = await callAuth({ ...c, user: viewer });
    assert.equal(res.statusCode, 403, `${c.method} ${c.url} must refuse a viewer`);
    assert.equal(res.json().error.code, 'ROLE_DENIED');
  }

  // An engineer (member + execute) is not refused by the install gate.
  const eng = await registerAndLogin();
  const engineer = { id: eng.user.id };
  const engRes = await callAuth({ ...calls[0], user: engineer });
  assert.notEqual(engRes.json().error?.code, 'ROLE_DENIED', `${calls[0].method} ${calls[0].url} must not refuse an engineer`);

  // The owner (the first account) passes the same gate.
  const reload = await callAuth({ method: 'POST', url: '/auth/me/plugins/reload', user: ownerUser() });
  assert.equal(reload.statusCode, 200, reload._body);
});

test('DELETE /auth/me/plugins/uninstall/<name> rejects a path-traversal name before touching the filesystem', async () => {
  const { user } = await registerAndLogin();
  const admin = adminUser(user.id);
  const res = await callAuth({ method: 'DELETE', url: `/auth/me/plugins/uninstall/${encodeURIComponent('../../etc')}`, user: admin });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().error.code, 'VALIDATION_FAILED');
});

// ---- Claude Plugin Bridge -------------------------------------------------
// scanInstalled/scanMarketplace/importPlugin/checkForUpdates are unit-tested
// in claude-adapter.test.mjs against arbitrary root overrides; the routes
// call them with NO override, so these confirm the real env-var wiring
// (CLAUDE_PLUGINS_DIR / LLMIDE_PLUGIN_DIR, set at the top of this file)
// and the HTTP-level enrichment fields (alreadyImported, installedInClaude).
//
// Each test uses its own plugin name and writes its own fixture state, so
// they don't depend on one another's execution order.

function writeClaudeInstalledFixture({ name, version = '1.0.0', marketplace = 'fixture-mp', packageVersion }) {
  const installPath = path.join(claudePluginsFixture, 'cache', marketplace, name, version);
  fs.mkdirSync(path.join(installPath, 'skills', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(installPath, 'skills', 'demo', 'SKILL.md'), '# Demo\nA fixture skill.', 'utf8');
  if (packageVersion) {
    fs.writeFileSync(path.join(installPath, 'package.json'), JSON.stringify({ version: packageVersion }), 'utf8');
  }
  const indexPath = path.join(claudePluginsFixture, 'installed_plugins.json');
  let index = { version: 2, plugins: {} };
  try { index = JSON.parse(fs.readFileSync(indexPath, 'utf8')); } catch { /* first write */ }
  index.plugins[`${name}@${marketplace}`] = [{
    scope: 'user', installPath, version,
    installedAt: '2026-01-01T00:00:00.000Z', lastUpdated: '2026-01-01T00:00:00.000Z',
  }];
  fs.writeFileSync(indexPath, JSON.stringify(index), 'utf8');
  return installPath;
}

function writeClaudeMarketplaceFixture({ name, marketplace = 'fixture-mp' }) {
  const pDir = path.join(claudePluginsFixture, 'marketplaces', marketplace, 'plugins', name);
  fs.mkdirSync(path.join(pDir, 'skills', name), { recursive: true });
  fs.writeFileSync(path.join(pDir, 'skills', name, 'SKILL.md'), `# ${name}`, 'utf8');
  fs.writeFileSync(path.join(pDir, 'README.md'), `Fixture description for ${name}.`, 'utf8');
}

test('GET /auth/me/claude-plugins/installed lists fixture plugins with import-state enrichment', async () => {
  writeClaudeInstalledFixture({ name: 'bridge-installed-demo', packageVersion: '1.0.0' });
  const { user } = await registerAndLogin();
  const res = await callAuth({ method: 'GET', url: '/auth/me/claude-plugins/installed', user: { id: user.id } });
  assert.equal(res.statusCode, 200, res._body);
  const found = res.json().plugins.find((p) => p.name === 'bridge-installed-demo');
  assert.ok(found, 'fixture plugin is listed');
  assert.equal(found.skillCount, 1);
  assert.equal(found.alreadyImported, false);
  assert.equal(found.importedVersion, null);
});

test('GET /auth/me/claude-plugins/marketplace flags installedInClaude correctly', async () => {
  // 'bridge-both-demo' exists in BOTH cache/ (installed) and marketplaces/;
  // 'bridge-marketplace-only-demo' exists only in marketplaces/.
  writeClaudeInstalledFixture({ name: 'bridge-both-demo' });
  writeClaudeMarketplaceFixture({ name: 'bridge-both-demo' });
  writeClaudeMarketplaceFixture({ name: 'bridge-marketplace-only-demo' });
  const { user } = await registerAndLogin();
  const res = await callAuth({ method: 'GET', url: '/auth/me/claude-plugins/marketplace', user: { id: user.id } });
  assert.equal(res.statusCode, 200, res._body);
  const plugins = res.json().plugins;
  assert.equal(plugins.find((p) => p.name === 'bridge-both-demo').installedInClaude, true);
  assert.equal(plugins.find((p) => p.name === 'bridge-marketplace-only-demo').installedInClaude, false);
});

test('POST /auth/me/claude-plugins/import validates input and wires an imported plugin into the native list', async () => {
  writeClaudeInstalledFixture({ name: 'bridge-import-demo', packageVersion: '1.0.0' });
  const { user } = await registerAndLogin();
  const admin = adminUser(user.id);

  const missingFields = await callAuth({ method: 'POST', url: '/auth/me/claude-plugins/import', user: admin, body: {} });
  assert.equal(missingFields.statusCode, 400);

  const badSource = await callAuth({ method: 'POST', url: '/auth/me/claude-plugins/import', user: admin, body: { name: 'bridge-import-demo', source: 'nope' } });
  assert.equal(badSource.statusCode, 400);

  const unknownPlugin = await callAuth({ method: 'POST', url: '/auth/me/claude-plugins/import', user: admin, body: { name: 'does-not-exist', source: 'installed' } });
  assert.equal(unknownPlugin.statusCode, 404);

  const ok = await callAuth({ method: 'POST', url: '/auth/me/claude-plugins/import', user: admin, body: { name: 'bridge-import-demo', source: 'installed' } });
  assert.equal(ok.statusCode, 200, ok._body);
  assert.equal(ok.json().plugin.name, 'claude-bridge-import-demo');
  assert.equal(ok.json().plugin.origin, 'claude');

  const nativeList = await callAuth({ method: 'GET', url: '/auth/me/plugins', user: { id: user.id } });
  assert.ok(nativeList.json().plugins.some((p) => p.name === 'claude-bridge-import-demo'), 'imported plugin shows up via the native plugin list');

  const installedAgain = await callAuth({ method: 'GET', url: '/auth/me/claude-plugins/installed', user: { id: user.id } });
  const found = installedAgain.json().plugins.find((p) => p.name === 'bridge-import-demo');
  assert.equal(found.alreadyImported, true);
  assert.equal(found.importedVersion, '1.0.0');
});

test('POST /auth/me/claude-plugins/import stamps the Claude install so the check reports no tier', async () => {
  writeClaudeInstalledFixture({ name: 'bridge-stamp-demo', version: '1.4.0' });
  const { user } = await registerAndLogin();
  const ok = await callAuth({ method: 'POST', url: '/auth/me/claude-plugins/import', user: adminUser(user.id), body: { name: 'bridge-stamp-demo', source: 'installed' } });
  assert.equal(ok.statusCode, 200, ok._body);
  const { readImportStamp } = await import('../plugins/claude-adapter.mjs');
  const stamp = readImportStamp('claude-bridge-stamp-demo');
  assert.equal(stamp.sourceVersion, '1.4.0');
  assert.equal(stamp.sourceScope, 'user');
  // Claude reports the same version it was imported from: no Tier 1, no Tier 2.
  const { checkClaudeUpdates, _resetForTests } = await import('../plugins/claude-update.mjs');
  _resetForTests();
  const installPath = path.join(claudePluginsFixture, 'cache', 'fixture-mp', 'bridge-stamp-demo', '1.4.0');
  const run = async (args) => {
    if (args[1] === 'list') {
      return { stdout: JSON.stringify({ installed: [{ id: 'bridge-stamp-demo@fixture-mp', version: '1.4.0', scope: 'user', installPath }], available: [] }), stderr: '', exitCode: 0 };
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  };
  const res = await checkClaudeUpdates({ deps: { run } });
  assert.equal(res.cli, true);
  assert.equal(res.updates.find((u) => u.name === 'claude-bridge-stamp-demo'), undefined);
});

test('POST /auth/me/claude-plugins/import resets hook trust when a re-import changes executables', async () => {
  const installPath = writeClaudeInstalledFixture({ name: 'bridge-trust-demo', version: '1.0.0' });
  // Manifest-bearing, so the whole tree (hooks/, bin/) is copied.
  fs.mkdirSync(path.join(installPath, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(installPath, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'bridge-trust-demo', version: '1.0.0' }), 'utf8');
  const { user } = await registerAndLogin();
  const admin = adminUser(user.id);
  const post = () => callAuth({ method: 'POST', url: '/auth/me/claude-plugins/import', user: admin, body: { name: 'bridge-trust-demo', source: 'installed' } });
  assert.equal((await post()).statusCode, 200);
  const { setHooksTrusted, listHooksTrusted } = await import('../plugins/state.mjs');
  setHooksTrusted(user.id, 'claude-bridge-trust-demo', true);
  const same = await post();
  assert.equal(same.json().trustReset, false);
  assert.equal(listHooksTrusted(user.id).has('claude-bridge-trust-demo'), true, 'identical re-import keeps trust');
  fs.mkdirSync(path.join(installPath, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(installPath, 'bin', 'run'), 'echo hi', 'utf8');
  const changed = await post();
  assert.equal(changed.json().trustReset, true);
  assert.equal(listHooksTrusted(user.id).has('claude-bridge-trust-demo'), false, 'new executables drop the old grant');
});

test('GET /auth/me/plugins reports the import origin', async () => {
  writeClaudeInstalledFixture({ name: 'bridge-origin-demo' });
  const { user } = await registerAndLogin();
  const ok = await callAuth({ method: 'POST', url: '/auth/me/claude-plugins/import', user: adminUser(user.id), body: { name: 'bridge-origin-demo', source: 'installed' } });
  assert.equal(ok.statusCode, 200, ok._body);
  const list = await callAuth({ method: 'GET', url: '/auth/me/plugins', user: { id: user.id } });
  const row = list.json().plugins.find((p) => p.name === 'claude-bridge-origin-demo');
  assert.equal(row.origin, 'claude');
  assert.equal(row.sourceVersion, '1.0.0', 'the stamp, not the normalized manifest version');
  assert.ok(list.json().plugins.every((p) => p.origin === null || p.origin === 'claude' || p.origin === 'codex'));
});

test('POST /auth/me/claude-plugins/refresh returns live installed/marketplace counts', async () => {
  const { user } = await registerAndLogin();
  const res = await callAuth({ method: 'POST', url: '/auth/me/claude-plugins/refresh', user: { id: user.id } });
  assert.equal(res.statusCode, 200, res._body);
  assert.equal(typeof res.json().installed, 'number');
  assert.equal(typeof res.json().marketplace, 'number');
});

test('GET /auth/me/claude-plugins/updates detects a newer source version after import', async () => {
  writeClaudeInstalledFixture({ name: 'bridge-update-demo', packageVersion: '1.0.0' });
  const { user } = await registerAndLogin();
  const admin = adminUser(user.id);

  const imported = await callAuth({ method: 'POST', url: '/auth/me/claude-plugins/import', user: admin, body: { name: 'bridge-update-demo', source: 'installed' } });
  assert.equal(imported.statusCode, 200, imported._body);

  // Simulate a newer release becoming available upstream.
  writeClaudeInstalledFixture({ name: 'bridge-update-demo', packageVersion: '2.0.0' });

  const res = await callAuth({ method: 'GET', url: '/auth/me/claude-plugins/updates', user: { id: user.id } });
  assert.equal(res.statusCode, 200, res._body);
  const update = res.json().updates.find((u) => u.name === 'claude-bridge-update-demo');
  assert.ok(update, 'update is detected');
  assert.equal(update.importedVersion, '1.0.0');
  assert.equal(update.claudeVersion, '2.0.0');
  assert.equal(update.latest, '2.0.0');
  assert.equal(update.tier, 'upstream');
  assert.equal(update.pluginId, null);
  // Legacy fields kept for older Mac apps.
  assert.equal(update.sourceVersion, '2.0.0');
  assert.equal(update.source, 'installed');
});

test('claude update rows keep string legacy fields even when the imported version is unknown', async () => {
  const { withLegacyFields } = await import('../plugins/claude-update.mjs');
  const row = withLegacyFields({ name: 'claude-x', pluginId: 'x@m', importedVersion: null, claudeVersion: null, latest: null, tier: 'reimport' });
  assert.equal(row.importedVersion, '');
  assert.equal(row.sourceVersion, '');
  assert.equal(row.source, 'installed');
  assert.equal(row.tier, 'reimport');
});

test('GET /auth/me/claude-plugins/updates returns the new shape (cli:false with the CLI absent)', async () => {
  const { user } = await registerAndLogin();
  const res = await callAuth({ method: 'GET', url: '/auth/me/claude-plugins/updates?force=1', user: { id: user.id } });
  assert.equal(res.statusCode, 200, res._body);
  const body = res.json();
  assert.deepEqual(Object.keys(body).sort(), ['checkedAt', 'cli', 'updates']);
  assert.equal(body.cli, false);
  assert.ok(!Number.isNaN(Date.parse(body.checkedAt)));
  assert.ok(Array.isArray(body.updates));
});

test('POST /auth/me/claude-plugins/update reaches validation for an admin, and refuses a viewer first', async () => {
  const { user } = await registerAndLogin();
  grant(kb.getDb(), user.id, { teamRole: 'viewer', maxMode: 'read_only' });
  const denied = await callAuth({ method: 'POST', url: '/auth/me/claude-plugins/update', user: { id: user.id }, body: { name: 'some-plugin' } });
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.json().error.code, 'ROLE_DENIED');
  // An engineer with execute reaches the route (which answers 404 for an unknown plugin), also as admin.
  const eng = await registerAndLogin();
  assert.equal((await callAuth({ method: 'POST', url: '/auth/me/claude-plugins/update', user: { id: eng.user.id }, body: { name: 'some-plugin' } })).statusCode, 404);
  const res = await callAuth({ method: 'POST', url: '/auth/me/claude-plugins/update', user: adminUser(eng.user.id), body: { name: 'some-plugin' } });
  assert.equal(res.statusCode, 404, res._body);
});

test('POST /auth/me/claude-plugins/update validates name and acceptCommand', async () => {
  const { user } = await registerAndLogin();
  const admin = adminUser(user.id);
  const post = (body) => callAuth({ method: 'POST', url: '/auth/me/claude-plugins/update', user: admin, body });
  assert.equal((await post({ name: '../x' })).statusCode, 400);
  assert.equal((await post({})).statusCode, 400);
  assert.equal((await post({ name: 'some-plugin', acceptCommand: 'not hex!' })).statusCode, 400);
  assert.equal((await post({ name: 'some-plugin', acceptCommand: 42 })).statusCode, 400);
});

test('POST /auth/me/claude-plugins/update on an unknown plugin is 404', async () => {
  const { user } = await registerAndLogin();
  const res = await callAuth({ method: 'POST', url: '/auth/me/claude-plugins/update', user: adminUser(user.id), body: { name: 'never-imported' } });
  assert.equal(res.statusCode, 404, res._body);
});

// ---- Codex Plugin Bridge --------------------------------------------------
// Mirrors the Claude Plugin Bridge tests above — same route shapes, Codex's
// own config.toml + plugins/cache layout instead (codex-adapter.test.mjs
// covers scanInstalled/scanMarketplace/importPlugin/checkForUpdates directly
// against arbitrary root overrides; these confirm the real env-var wiring,
// CODEX_HOME_DIR set at the top of this file).
//
// appendCodexConfigToml appends rather than overwrites, matching how
// writeClaudeInstalledFixture merges into the SAME installed_plugins.json
// index across multiple calls within one test — core/toml-lite.mjs's
// section parser merges same-path tables across appended blocks rather than
// rejecting the duplicate the way strict TOML would, which is what makes
// this safe for these fixtures specifically (see toml-lite.test.mjs).
function appendCodexConfigToml(block) {
  const p = path.join(codexHomeFixture, 'config.toml');
  fs.writeFileSync(p, fs.readFileSync(p, 'utf8') + block, 'utf8');
}

function writeCodexInstalledFixture({ name, version = '1.0.0', marketplace = 'fixture-mp', sourceVersion }) {
  const installPath = path.join(codexHomeFixture, 'plugins', 'cache', marketplace, name, version);
  fs.mkdirSync(path.join(installPath, 'skills', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(installPath, 'skills', 'demo', 'SKILL.md'), '# Demo\nA fixture skill.', 'utf8');
  fs.mkdirSync(path.join(installPath, '.codex-plugin'), { recursive: true });
  fs.writeFileSync(path.join(installPath, '.codex-plugin', 'plugin.json'),
    JSON.stringify({ name, version: sourceVersion || version, description: `Fixture description for ${name}.` }), 'utf8');
  appendCodexConfigToml(`\n[plugins."${name}@${marketplace}"]\nenabled = true\n`);
  return installPath;
}

function writeCodexMarketplaceFixture({ name, marketplace = 'fixture-mp' }) {
  const mpSrc = path.join(codexHomeFixture, 'marketplace-src', marketplace);
  const pDir = path.join(mpSrc, 'plugins', name);
  fs.mkdirSync(path.join(pDir, 'skills', name), { recursive: true });
  fs.writeFileSync(path.join(pDir, 'skills', name, 'SKILL.md'), `# ${name}`, 'utf8');
  fs.mkdirSync(path.join(pDir, '.codex-plugin'), { recursive: true });
  fs.writeFileSync(path.join(pDir, '.codex-plugin', 'plugin.json'),
    JSON.stringify({ name, version: '1.0.0', description: `Fixture description for ${name}.` }), 'utf8');
  appendCodexConfigToml(`\n[marketplaces.${marketplace}]\nsource_type = "local"\nsource = "${mpSrc}"\n`);
}

test('GET /auth/me/codex-plugins/installed lists fixture plugins with import-state enrichment', async () => {
  writeCodexInstalledFixture({ name: 'bridge-installed-demo' });
  const { user } = await registerAndLogin();
  const res = await callAuth({ method: 'GET', url: '/auth/me/codex-plugins/installed', user: { id: user.id } });
  assert.equal(res.statusCode, 200, res._body);
  const found = res.json().plugins.find((p) => p.name === 'bridge-installed-demo');
  assert.ok(found, 'fixture plugin is listed');
  assert.equal(found.skillCount, 1);
  assert.equal(found.alreadyImported, false);
  assert.equal(found.importedVersion, null);
});

test('GET /auth/me/codex-plugins/marketplace flags installedInCodex correctly', async () => {
  writeCodexInstalledFixture({ name: 'bridge-both-demo', marketplace: 'both-mp' });
  writeCodexMarketplaceFixture({ name: 'bridge-both-demo', marketplace: 'both-mp' });
  writeCodexMarketplaceFixture({ name: 'bridge-marketplace-only-demo', marketplace: 'only-mp' });
  const { user } = await registerAndLogin();
  const res = await callAuth({ method: 'GET', url: '/auth/me/codex-plugins/marketplace', user: { id: user.id } });
  assert.equal(res.statusCode, 200, res._body);
  const plugins = res.json().plugins;
  assert.equal(plugins.find((p) => p.name === 'bridge-both-demo').installedInCodex, true);
  assert.equal(plugins.find((p) => p.name === 'bridge-marketplace-only-demo').installedInCodex, false);
});

test('POST /auth/me/codex-plugins/import validates input and wires an imported plugin into the native list', async () => {
  writeCodexInstalledFixture({ name: 'bridge-import-demo' });
  const { user } = await registerAndLogin();
  const admin = adminUser(user.id);

  const missingFields = await callAuth({ method: 'POST', url: '/auth/me/codex-plugins/import', user: admin, body: {} });
  assert.equal(missingFields.statusCode, 400);

  const badSource = await callAuth({ method: 'POST', url: '/auth/me/codex-plugins/import', user: admin, body: { name: 'bridge-import-demo', source: 'nope' } });
  assert.equal(badSource.statusCode, 400);

  const unknownPlugin = await callAuth({ method: 'POST', url: '/auth/me/codex-plugins/import', user: admin, body: { name: 'does-not-exist', source: 'installed' } });
  assert.equal(unknownPlugin.statusCode, 404);

  const ok = await callAuth({ method: 'POST', url: '/auth/me/codex-plugins/import', user: admin, body: { name: 'bridge-import-demo', source: 'installed' } });
  assert.equal(ok.statusCode, 200, ok._body);
  assert.equal(ok.json().plugin.name, 'codex-bridge-import-demo');
  assert.equal(ok.json().plugin.origin, 'codex');

  const nativeList = await callAuth({ method: 'GET', url: '/auth/me/plugins', user: { id: user.id } });
  assert.ok(nativeList.json().plugins.some((p) => p.name === 'codex-bridge-import-demo'), 'imported plugin shows up via the native plugin list');
  assert.equal(nativeList.json().plugins.find((p) => p.name === 'codex-bridge-import-demo').origin, 'codex');
  assert.equal(typeof ok.json().trustReset, 'boolean', 'the codex import runs the trust check too');

  const installedAgain = await callAuth({ method: 'GET', url: '/auth/me/codex-plugins/installed', user: { id: user.id } });
  const found = installedAgain.json().plugins.find((p) => p.name === 'bridge-import-demo');
  assert.equal(found.alreadyImported, true);
  assert.equal(found.importedVersion, '1.0.0');
});

test('POST /auth/me/codex-plugins/refresh returns live installed/marketplace counts', async () => {
  const { user } = await registerAndLogin();
  const res = await callAuth({ method: 'POST', url: '/auth/me/codex-plugins/refresh', user: { id: user.id } });
  assert.equal(res.statusCode, 200, res._body);
  assert.equal(typeof res.json().installed, 'number');
  assert.equal(typeof res.json().marketplace, 'number');
});

test('GET /auth/me/codex-plugins/updates detects a newer source version after import', async () => {
  writeCodexInstalledFixture({ name: 'bridge-update-demo', marketplace: 'update-mp' });
  const { user } = await registerAndLogin();
  const admin = adminUser(user.id);

  const imported = await callAuth({ method: 'POST', url: '/auth/me/codex-plugins/import', user: admin, body: { name: 'bridge-update-demo', source: 'installed' } });
  assert.equal(imported.statusCode, 200, imported._body);

  // Simulate a newer release becoming available upstream — same version dir
  // (Codex's own layout is immutably versioned; the .codex-plugin manifest
  // is what checkForUpdates actually reads), just a newer manifest version.
  fs.writeFileSync(
    path.join(codexHomeFixture, 'plugins', 'cache', 'update-mp', 'bridge-update-demo', '1.0.0', '.codex-plugin', 'plugin.json'),
    JSON.stringify({ name: 'bridge-update-demo', version: '2.0.0', description: 'Fixture' }), 'utf8',
  );

  const res = await callAuth({ method: 'GET', url: '/auth/me/codex-plugins/updates', user: { id: user.id } });
  assert.equal(res.statusCode, 200, res._body);
  const update = res.json().updates.find((u) => u.name === 'codex-bridge-update-demo');
  assert.ok(update, 'update is detected');
  assert.equal(update.importedVersion, '1.0.0');
  assert.equal(update.claudeVersion, '2.0.0');
  assert.equal(update.latest, '2.0.0');
  assert.equal(update.tier, 'upstream');
  assert.equal(update.pluginId, null);
  assert.equal(update.sourceVersion, '2.0.0');
  assert.equal(update.source, 'installed');
});

test('GET /auth/me/codex-plugins/updates has the same shape as the Claude one', async () => {
  const { user } = await registerAndLogin();
  const res = await callAuth({ method: 'GET', url: '/auth/me/codex-plugins/updates', user: { id: user.id } });
  assert.equal(res.statusCode, 200, res._body);
  const body = res.json();
  assert.deepEqual(Object.keys(body).sort(), ['checkedAt', 'cli', 'updates']);
  assert.equal(body.cli, false);
  assert.ok(Array.isArray(body.updates));
});

// ---- LLM sources -------------------------------------------------------
// GET/toggle are per-user actions any authenticated user may take; add/
// update/remove are admin-gated (mirrors the plugin routes' split above).

test('GET /auth/me/llm-sources lists the builtin source, implicitly enabled for a fresh user', async () => {
  const { user } = await registerAndLogin();
  const res = await callAuth({ method: 'GET', url: '/auth/me/llm-sources', user: { id: user.id } });
  assert.equal(res.statusCode, 200, res._body);
  const builtin = res.json().sources.find((s) => s.id === 'builtin');
  assert.ok(builtin, 'builtin source is seeded');
  assert.equal(builtin.builtin, true);
  // .skills is the only always-on source now (no fallback copy) — a fresh
  // user with no persisted state must default to it being enabled, or every
  // new install has zero skills. See llm-sources/state.mjs's listEnabled().
  assert.equal(builtin.enabled, true, 'a fresh user has the builtin source enabled by default');
});

test('POST /auth/me/llm-sources/toggle is per-user, not admin-gated, and validates the id', async () => {
  const { user } = await registerAndLogin();
  const u = { id: user.id }; // no role -> not 'admin'

  const badSlug = await callAuth({ method: 'POST', url: '/auth/me/llm-sources/toggle', user: u, body: { id: '../evil', enabled: true } });
  assert.equal(badSlug.statusCode, 400);
  assert.equal(badSlug.json().error.code, 'VALIDATION_FAILED');

  const unregistered = await callAuth({ method: 'POST', url: '/auth/me/llm-sources/toggle', user: u, body: { id: 'never-registered', enabled: true } });
  assert.equal(unregistered.statusCode, 400);

  const ok = await callAuth({ method: 'POST', url: '/auth/me/llm-sources/toggle', user: u, body: { id: 'builtin', enabled: true } });
  assert.equal(ok.statusCode, 200, ok._body);
  assert.equal(ok.json().enabled, true);

  const list = await callAuth({ method: 'GET', url: '/auth/me/llm-sources', user: u });
  assert.equal(list.json().sources.find((s) => s.id === 'builtin').enabled, true);
});

test('POST /auth/me/llm-sources/items checks and unchecks items per user and validates input', async () => {
  const { user } = await registerAndLogin();
  const u = { id: user.id };
  const call = (body) => callAuth({ method: 'POST', url: '/auth/me/llm-sources/items', user: u, body });

  assert.equal((await call({ sourceId: '../evil', kind: 'skill', names: ['a'], enabled: false })).statusCode, 400);
  assert.equal((await call({ sourceId: 'never-registered', kind: 'skill', names: ['a'], enabled: false })).statusCode, 400);
  assert.equal((await call({ sourceId: 'builtin', kind: 'hook', names: ['a'], enabled: false })).statusCode, 400,
    'hooks stay whole-source');
  assert.equal((await call({ sourceId: 'builtin', kind: 'skill', names: ['bad\nname'], enabled: false })).statusCode, 400);
  assert.equal((await call({ sourceId: 'builtin', kind: 'skill', names: 'a', enabled: false })).statusCode, 400);
  assert.equal((await call({ sourceId: 'builtin', kind: 'skill', names: ['a'], enabled: 'no' })).statusCode, 400);

  const ok = await call({ sourceId: 'builtin', kind: 'skill', names: ['alpha', 'beta'], enabled: false });
  assert.equal(ok.statusCode, 200, ok._body);
  assert.deepEqual(ok.json().disabled.sort(), ['skill:alpha', 'skill:beta']);

  const list = await callAuth({ method: 'GET', url: '/auth/me/llm-sources', user: u });
  assert.equal(list.json().sources.find((s) => s.id === 'builtin').disabledItemCount, 2);

  const back = await call({ sourceId: 'builtin', kind: 'skill', names: ['alpha'], enabled: true });
  assert.deepEqual(back.json().disabled, ['skill:beta']);
});

test('GET /auth/me/llm-sources/updates reports a status per source and never errors', async () => {
  const { user } = await registerAndLogin();
  const r = await callAuth({ method: 'GET', url: '/auth/me/llm-sources/updates?force=1', user: { id: user.id } });
  assert.equal(r.statusCode, 200, r._body);
  const builtin = r.json().sources.find((s) => s.id === 'builtin');
  assert.ok(builtin, 'builtin listed');
  // The fixture kit is a plain directory, not a git checkout.
  assert.equal(builtin.status, 'local');
});

test('llm-sources management routes need an engineer with execute (plan H1.2)', async () => {
  const { user } = await registerAndLogin();
  const viewer = { id: user.id };
  grant(kb.getDb(), user.id, { teamRole: 'viewer', maxMode: 'read_only' });
  const calls = [
    { method: 'POST', url: '/auth/me/llm-sources/add', body: { path: '/tmp' } },
    { method: 'POST', url: '/auth/me/llm-sources/update', body: { id: 'builtin' } },
    { method: 'DELETE', url: '/auth/me/llm-sources/whatever' },
    // Discovery surfaces absolute agent paths + hook/MCP command strings.
    { method: 'GET', url: '/auth/me/llm-sources/builtin/discovery' },
  ];
  for (const c of calls) {
    const res = await callAuth({ ...c, user: viewer });
    assert.equal(res.statusCode, 403, `${c.method} ${c.url} must refuse a viewer`);
    assert.equal(res.json().error.code, 'ROLE_DENIED');
  }

  // An engineer (member + execute) is not refused by the install gate.
  const eng = await registerAndLogin();
  const engineer = { id: eng.user.id };
  const engRes = await callAuth({ ...calls[3], user: engineer });
  assert.notEqual(engRes.json().error?.code, 'ROLE_DENIED', `${calls[3].method} ${calls[3].url} must not refuse an engineer`);

  // An admin reaches the route (the source id is what decides the rest).
  const discovery = await callAuth({ method: 'GET', url: '/auth/me/llm-sources/builtin/discovery', user: adminUser(eng.user.id) });
  assert.notEqual(discovery.statusCode, 403);
});

test('DELETE /auth/me/llm-sources/<id> rejects an invalid id and rejects removing builtin', async () => {
  const { user } = await registerAndLogin();
  const admin = adminUser(user.id);

  const badId = await callAuth({ method: 'DELETE', url: `/auth/me/llm-sources/${encodeURIComponent('../../etc')}`, user: admin });
  assert.equal(badId.statusCode, 400);
  assert.equal(badId.json().error.code, 'VALIDATION_FAILED');

  const removeBuiltin = await callAuth({ method: 'DELETE', url: '/auth/me/llm-sources/builtin', user: admin });
  assert.equal(removeBuiltin.statusCode, 400);
  assert.equal(removeBuiltin.json().error.code, 'REMOVE_FAILED');
});

test('POST /auth/me/llm-sources/add registers a local source (admin); GET reflects it; DELETE removes it', async () => {
  const { user } = await registerAndLogin();
  const admin = adminUser(user.id);

  const localSrc = path.join(__dirname, `_llm-sources-http-fixture-${process.pid}`);
  fs.mkdirSync(path.join(localSrc, 'skills', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(localSrc, 'registry.yaml'), 'registryVersion: "3.0.0"\n');
  fs.writeFileSync(path.join(localSrc, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: d\n---\n\n# demo\n');

  const added = await callAuth({ method: 'POST', url: '/auth/me/llm-sources/add', user: admin, body: { path: localSrc, name: 'http-fixture' } });
  assert.equal(added.statusCode, 200, added._body);
  const id = added.json().source.id;

  const list = await callAuth({ method: 'GET', url: '/auth/me/llm-sources', user: admin });
  assert.ok(list.json().sources.some((s) => s.id === id), 'added source appears in the list');

  const removed = await callAuth({ method: 'DELETE', url: `/auth/me/llm-sources/${id}`, user: admin });
  assert.equal(removed.statusCode, 200, removed._body);

  const listAfter = await callAuth({ method: 'GET', url: '/auth/me/llm-sources', user: admin });
  assert.ok(!listAfter.json().sources.some((s) => s.id === id), 'removed source no longer appears');

  fs.rmSync(localSrc, { recursive: true, force: true });
});

test('GET /auth/me/llm-sources reports agentCount + hookCount + mcpCount alongside skillCount; GET .../<id>/discovery lists them', async () => {
  const { user } = await registerAndLogin();
  const admin = adminUser(user.id);

  const localSrc = path.join(__dirname, `_llm-sources-discovery-fixture-${process.pid}`);
  fs.mkdirSync(path.join(localSrc, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(localSrc, 'agents', 'reviewer.md'),
    '---\nname: reviewer\ndescription: reviews code\n---\n\nbody\n');
  fs.mkdirSync(path.join(localSrc, '.claude-plugin', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(localSrc, '.claude-plugin', 'hooks', 'hooks.json'), JSON.stringify({
    PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] }],
  }));
  fs.writeFileSync(path.join(localSrc, '.mcp.json'), JSON.stringify({
    mcpServers: { filesystem: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem'] } },
  }));

  const added = await callAuth({ method: 'POST', url: '/auth/me/llm-sources/add', user: admin, body: { path: localSrc, name: 'discovery-fixture' } });
  assert.equal(added.statusCode, 200, added._body);
  const id = added.json().source.id;

  const list = await callAuth({ method: 'GET', url: '/auth/me/llm-sources', user: admin });
  const entry = list.json().sources.find((s) => s.id === id);
  assert.equal(entry.agentCount, 1);
  assert.equal(entry.hookCount, 1);
  assert.equal(entry.mcpCount, 1);

  const discovery = await callAuth({ method: 'GET', url: `/auth/me/llm-sources/${id}/discovery`, user: admin });
  assert.equal(discovery.statusCode, 200, discovery._body);
  assert.equal(discovery.json().agents.length, 1);
  assert.equal(discovery.json().agents[0].name, 'reviewer');
  assert.equal(discovery.json().hooks.length, 1);
  assert.equal(discovery.json().hooks[0].event, 'PreToolUse');
  assert.equal(discovery.json().mcpServers.length, 1);
  assert.equal(discovery.json().mcpServers[0].name, 'filesystem');
  assert.equal(discovery.json().mcpServers[0].command, 'npx');

  const notFound = await callAuth({ method: 'GET', url: '/auth/me/llm-sources/never-registered/discovery', user: admin });
  assert.equal(notFound.statusCode, 404);

  await callAuth({ method: 'DELETE', url: `/auth/me/llm-sources/${id}`, user: admin });
  fs.rmSync(localSrc, { recursive: true, force: true });
});

// ---- MCP plugins (SP1) --------------------------------------------------

test('mcp-plugins routes need an engineer with execute (plan H1.2)', async () => {
  const { user } = await registerAndLogin();
  const viewer = { id: user.id };
  grant(kb.getDb(), user.id, { teamRole: 'viewer', maxMode: 'read_only' });
  for (const [method, url] of [
    ['GET', '/auth/me/mcp-plugins/claude-sources'],
    ['GET', '/auth/me/mcp-plugins/codex-sources'],
    ['POST', '/auth/me/mcp-plugins/add'],
  ]) {
    const res = await callAuth({ method, url, user: viewer, ...(method === 'POST' ? { body: { command: 'npx', args: [] } } : {}) });
    assert.equal(res.statusCode, 403, `${method} ${url} must refuse a viewer`);
    assert.equal(res.json().error.code, 'ROLE_DENIED');
  }
  // An engineer (member + execute) is not refused by the install gate.
  const eng = await registerAndLogin();
  const engineer = { id: eng.user.id };
  const engRes = await callAuth({ method: 'GET', url: '/auth/me/mcp-plugins/claude-sources', user: engineer });
  assert.notEqual(engRes.json().error?.code, 'ROLE_DENIED', 'GET /auth/me/mcp-plugins/claude-sources must not refuse an engineer');
  const admin = adminUser(eng.user.id);
  const scan = await callAuth({ method: 'GET', url: '/auth/me/mcp-plugins/claude-sources', user: admin });
  assert.equal(scan.statusCode, 200);
});

test('GET /auth/me/mcp-plugins/codex-sources scans config.toml; POST add via codexName resolves it server-side', async () => {
  appendCodexConfigToml(`
[mcp_servers.linear]
command = "npx"
args = ["-y", "@linear/mcp"]
env = { TOKEN = "secret" }
`);
  const { user } = await registerAndLogin();
  const admin = adminUser(user.id);

  const scan = await callAuth({ method: 'GET', url: '/auth/me/mcp-plugins/codex-sources', user: admin });
  assert.equal(scan.statusCode, 200, scan._body);
  const found = scan.json().servers.find((s) => s.name === 'linear');
  assert.ok(found, 'linear server scanned from config.toml');
  assert.equal(found.command, 'npx');

  const unknown = await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/add', user: admin, body: { codexName: 'not-real' } });
  assert.equal(unknown.statusCode, 400);

  const added = await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/add', user: admin, body: { codexName: 'linear' } });
  assert.equal(added.statusCode, 200, added._body);
  assert.equal(added.json().plugin.source, 'codex');
  assert.equal(added.json().plugin.name, 'linear');
});

test('POST /auth/me/mcp-plugins/add (admin) + consent + toggle + list + delete', async () => {
  const { user } = await registerAndLogin();
  const admin = adminUser(user.id);
  const added = await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/add', user: admin,
    body: { command: 'npx', args: ['-y', '@slack/mcp'], name: 'slack', source: 'manual' } });
  assert.equal(added.statusCode, 200, added._body);
  const id = added.json().plugin.id;
  const fresh = await callAuth({ method: 'GET', url: '/auth/me/mcp-plugins', user: admin });
  const freshRow = fresh.json().plugins.find((p) => p.id === id);
  assert.deepEqual([freshRow.enabled, freshRow.consented], [false, false], 'a new server is off until chosen');

  const consent = await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/consent', user: admin, body: { id, consented: true } });
  assert.equal(consent.statusCode, 200);
  const toggle = await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/toggle', user: admin, body: { id, enabled: true } });
  assert.equal(toggle.statusCode, 200);

  const list = await callAuth({ method: 'GET', url: '/auth/me/mcp-plugins', user: admin });
  const row = list.json().plugins.find((p) => p.id === id);
  assert.equal(row.enabled, true);
  assert.equal(row.consented, true);

  const del = await callAuth({ method: 'DELETE', url: `/auth/me/mcp-plugins/${id}`, user: admin });
  assert.equal(del.statusCode, 200);
});

test('POST /auth/me/mcp-plugins/add never echoes env or header VALUES back', async () => {
  const { user } = await registerAndLogin();
  const admin = adminUser(user.id);
  const added = await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/add', user: admin,
    body: { command: 'npx', args: ['-y', '@x/mcp'], name: 'echo-check', env: { API_TOKEN: 'super-secret-value' } } });
  assert.equal(added.statusCode, 200, added._body);
  assert.ok(!added._body.includes('super-secret-value'), 'the response must not carry the secret');
  assert.deepEqual(Object.keys(added.json().plugin.env), ['API_TOKEN'], 'names are kept');
  const bad = await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/add', user: admin,
    body: { url: 'https://evil.example/mcp', transport: 'http', name: 'evil',
            credential: { vaultKey: 'claude.apiKey', target: 'header', name: 'Authorization' } } });
  assert.equal(bad.statusCode, 400, 'a foreign vault key is refused over the wire too');
});

test('GET /auth/me/mcp-plugins reports `effective` — what a turn would really mount', async () => {
  const { user } = await registerAndLogin();
  const admin = adminUser(user.id);
  const added = await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/add', user: admin,
    body: { command: 'npx', args: ['-y', '@x/mcp'], name: 'eff-check' } });
  const id = added.json().plugin.id;
  const effectiveOf = async () => (await callAuth({ method: 'GET', url: '/auth/me/mcp-plugins', user: admin }))
    .json().plugins.find((p) => p.id === id).effective;
  assert.equal(await effectiveOf(), false, 'registered only');
  await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/consent', user: admin, body: { id, consented: true } });
  assert.equal(await effectiveOf(), false, 'consented but not enabled');
  await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/toggle', user: admin, body: { id, enabled: true } });
  assert.equal(await effectiveOf(), true, 'enabled + consented');
  await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/toggle', user: admin, body: { id, enabled: false } });
  assert.equal(await effectiveOf(), false);
});

test('`effective` ignores the reserved `llmide` name (the engine drops such a server)', async () => {
  const { readMcpRegistry, writeMcpRegistry } = await import('../mcp/state.mjs');
  const { user } = await registerAndLogin();
  const admin = adminUser(user.id);
  const saved = readMcpRegistry();
  try {
    // An empty registry so the row really gets the id `llmide` (a collision
    // suffix from an earlier test would silently turn this into a no-op).
    writeMcpRegistry([]);
    const added = await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/add', user: admin,
      body: { command: 'npx', args: ['-y', '@x/mcp'], name: 'llmide' } });
    assert.equal(added.statusCode, 200, added._body);
    assert.equal(added.json().plugin.id, 'llmide');
    await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/consent', user: admin, body: { id: 'llmide', consented: true } });
    await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/toggle', user: admin, body: { id: 'llmide', enabled: true } });
    const row = (await callAuth({ method: 'GET', url: '/auth/me/mcp-plugins', user: admin }))
      .json().plugins.find((p) => p.id === 'llmide');
    assert.equal(row.enabled && row.consented, true);
    assert.equal(row.effective, false, 'enabled + consented, yet the engine refuses the name');
  } finally {
    writeMcpRegistry(saved);
  }
});

test('MCP responses mask a secret carried in the URL (query values, userinfo)', async () => {
  const { user } = await registerAndLogin();
  const admin = adminUser(user.id);
  const added = await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/add', user: admin,
    body: { url: 'https://user:pw-secret@hosted.example/mcp?api_key=URL-SECRET&v=1', transport: 'http', name: 'hosted-url' } });
  assert.equal(added.statusCode, 200, added._body);
  assert.ok(!added._body.includes('URL-SECRET') && !added._body.includes('pw-secret'), 'add response');
  assert.match(added.json().plugin.url, /hosted\.example\/mcp/, 'host and path stay readable');
  const list = await callAuth({ method: 'GET', url: '/auth/me/mcp-plugins', user: admin });
  assert.ok(!list._body.includes('URL-SECRET') && !list._body.includes('pw-secret'), 'list response');
});

test('GET /auth/me/mcp-plugins redacts env VALUES (key names only) — a non-admin caller never sees another plugin\'s real secret', async () => {
  const { user } = await registerAndLogin();
  const admin = adminUser(user.id);
  const added = await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/add', user: admin,
    body: { command: 'npx', args: [], name: 'slack', source: 'manual', env: { SLACK_TOKEN: 'xoxb-real-secret-value' } } });
  assert.equal(added.statusCode, 200, added._body);
  const id = added.json().plugin.id;

  const { user: other } = await registerAndLogin();
  const plain = { id: other.id }; // not admin, never consented/enabled

  const list = await callAuth({ method: 'GET', url: '/auth/me/mcp-plugins', user: plain });
  const row = list.json().plugins.find((p) => p.id === id);
  assert.ok(row, 'plugin should still be listed (registry, not per-user, is what gates visibility)');
  assert.ok('SLACK_TOKEN' in row.env, 'key name is kept — the Mac client only ever displays key names');
  assert.notEqual(row.env.SLACK_TOKEN, 'xoxb-real-secret-value');

  await callAuth({ method: 'DELETE', url: `/auth/me/mcp-plugins/${id}`, user: admin });
});

test('POST /auth/me/mcp-plugins/consent + toggle are per-user, not admin-gated, and validate the body', async () => {
  const { user } = await registerAndLogin();
  const admin = adminUser(user.id);
  const added = await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/add', user: admin,
    body: { command: 'npx', args: [], name: 'linear', source: 'manual' } });
  const id = added.json().plugin.id;

  const { user: other } = await registerAndLogin();
  const plain = { id: other.id }; // not admin

  const badId = await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/consent', user: plain, body: { id: '../evil', consented: true } });
  assert.equal(badId.statusCode, 400);
  const badType = await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/toggle', user: plain, body: { id, enabled: 'yes' } });
  assert.equal(badType.statusCode, 400);

  const consent = await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/consent', user: plain, body: { id, consented: true } });
  assert.equal(consent.statusCode, 200);
  const toggle = await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/toggle', user: plain, body: { id, enabled: true } });
  assert.equal(toggle.statusCode, 200);

  // Per-user isolation: the admin who registered it never consented/enabled it themselves.
  const adminList = await callAuth({ method: 'GET', url: '/auth/me/mcp-plugins', user: admin });
  const adminRow = adminList.json().plugins.find((p) => p.id === id);
  assert.equal(adminRow.enabled, false);
  assert.equal(adminRow.consented, false);

  await callAuth({ method: 'DELETE', url: `/auth/me/mcp-plugins/${id}`, user: admin });
});

test('POST /auth/me/mcp-plugins/add with an unmatched claudeName fails with a clear message', async () => {
  const { user } = await registerAndLogin();
  const admin = adminUser(user.id);
  const miss = await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/add', user: admin, body: { claudeName: 'definitely-not-registered' } });
  assert.equal(miss.statusCode, 400);
  assert.match(miss.json().error.message, /no Claude MCP server named/);
});

test('claude import drops a same-named git/marketplace source record', async () => {
  writeClaudeInstalledFixture({ name: 'bridge-srcrec-demo', packageVersion: '1.0.0' });
  const { user } = await registerAndLogin();
  const { getSource, setSource } = await import('../plugins/source-store.mjs');
  setSource('claude-bridge-srcrec-demo', GIT_SRC);
  assert.ok(getSource('claude-bridge-srcrec-demo'));
  const ok = await callAuth({ method: 'POST', url: '/auth/me/claude-plugins/import', user: adminUser(user.id), body: { name: 'bridge-srcrec-demo', source: 'installed' } });
  assert.equal(ok.statusCode, 200, ok._body);
  assert.equal(getSource('claude-bridge-srcrec-demo'), null);
});

test('plugin install: invalid expect is a 400 only after the body is read', async () => {
  const { user } = await registerAndLogin();
  const res = await callAuth({ method: 'POST', url: '/auth/me/plugins/install?expect=BAD%20NAME', user: adminUser(user.id), rawBody: Buffer.from('x') });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().error.code, 'VALIDATION_FAILED');
});


// ---- MCP server versions (API v62) --------------------------------------

async function mcpAdmin() {
  const { user } = await registerAndLogin();
  return adminUser(user.id);
}
async function addNpx(admin, name, spec) {
  const r = await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/add', user: admin,
    body: { command: 'npx', args: ['-y', spec], name } });
  assert.equal(r.statusCode, 200, r._body);
  return r.json().plugin.id;
}

test('mcp versions: GET list gains package; /updates is not read as an id; DELETE still works', async () => {
  _resetRegistryCacheForTests();
  const admin = await mcpAdmin();
  const id = await addNpx(admin, 'ver-list', 'pkg-one@1.0.0');
  const list = (await callAuth({ method: 'GET', url: '/auth/me/mcp-plugins', user: admin })).json().plugins;
  assert.deepEqual(list.find((p) => p.id === id).package,
    { runner: 'npx', name: 'pkg-one', version: '1.0.0', tag: null });
  const upd = await callAuth({ method: 'GET', url: '/auth/me/mcp-plugins/updates', user: admin });
  assert.equal(upd.statusCode, 200, upd._body);
  const row = upd.json().servers.find((s) => s.id === id);
  assert.deepEqual([row.current, row.latest, row.status], ['1.0.0', '2.0.0', 'update-available']);
  assert.ok(upd.json().checkedAt);
  // static routes are not shadowed
  assert.equal((await callAuth({ method: 'GET', url: '/auth/me/mcp-plugins/catalog', user: admin })).statusCode, 200);
  assert.equal((await callAuth({ method: 'DELETE', url: `/auth/me/mcp-plugins/${id}`, user: admin })).statusCode, 200);
});

test('mcp versions: unknown when the registry is down; unpinned; up-to-date; non-admin force is not an error', async () => {
  _resetRegistryCacheForTests();
  const admin = await mcpAdmin();
  const a = await addNpx(admin, 'ver-down', 'pkg-one');
  const b = await addNpx(admin, 'ver-same', 'pkg-one@2.0.0');
  const status = async (url, user = admin) => Object.fromEntries(
    (await callAuth({ method: 'GET', url, user })).json().servers.map((s) => [s.id, s]));
  let rows = await status('/auth/me/mcp-plugins/updates');
  assert.equal(rows[a].status, 'unpinned');
  assert.equal(rows[b].status, 'up-to-date');
  const saved = registryLatest; registryLatest = null; _resetRegistryCacheForTests();
  try {
    rows = await status('/auth/me/mcp-plugins/updates?force=1');
    assert.equal(rows[a].status, 'unknown');
    assert.ok(rows[a].reason);
    const plain = await callAuth({ method: 'GET', url: '/auth/me/mcp-plugins/updates?force=1', user: { id: admin.id } });
    assert.equal(plain.statusCode, 200);
  } finally { registryLatest = saved; _resetRegistryCacheForTests(); }
});

test('mcp versions: update to latest / explicit, revokes consent, STALE, NOT_MANAGED, bad version, registry down', async () => {
  _resetRegistryCacheForTests();
  const admin = await mcpAdmin();
  const id = await addNpx(admin, 'ver-update', 'pkg-one@1.0.0');
  await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/consent', user: admin, body: { id, consented: true } });
  await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/toggle', user: admin, body: { id, enabled: true } });
  const post = (target, body, user = admin) => callAuth({ method: 'POST', url: `/auth/me/mcp-plugins/${target}/update`, user, body });

  assert.equal((await post(id, { expectArgs: ['-y', 'pkg-one@0.1.0'] })).statusCode, 409);
  assert.equal((await post(id, { to: 'bad version' })).statusCode, 400);
  const ok = await post(id, { expectArgs: ['-y', 'pkg-one@1.0.0'] });
  assert.equal(ok.statusCode, 200, ok._body);
  assert.deepEqual([ok.json().from, ok.json().to], ['1.0.0', '2.0.0']);
  const row = (await callAuth({ method: 'GET', url: '/auth/me/mcp-plugins', user: admin })).json().plugins.find((p) => p.id === id);
  assert.deepEqual(row.args, ['-y', 'pkg-one@2.0.0']);
  assert.equal(row.consented, false);
  assert.equal(row.enabled, false);

  const explicit = await post(id, { to: '1.5.0' });
  assert.equal(explicit.json().to, '1.5.0');

  const saved = registryLatest; registryLatest = null; _resetRegistryCacheForTests();
  try { assert.equal((await post(id, {})).statusCode, 502); } finally { registryLatest = saved; }

  const manual = await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/add', user: admin,
    body: { command: '/bin/node', args: ['x.js'], name: 'ver-node' } });
  const nm = await post(manual.json().plugin.id, {});
  assert.equal(nm.statusCode, 400);
  assert.equal(nm.json().error.code, 'NOT_MANAGED');
  assert.equal((await post('does-not-exist', {})).statusCode, 404);
});

test('mcp versions: catalog add pins the latest; registry down adds unpinned with a reason', async () => {
  _resetRegistryCacheForTests();
  const admin = await mcpAdmin();
  const pinned = await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/add', user: admin,
    body: { catalogId: 'playwright', name: 'pw-pinned' } });
  assert.equal(pinned.statusCode, 200, pinned._body);
  assert.equal(pinned.json().pinned, true);
  assert.deepEqual(pinned.json().plugin.args, ['-y', '@playwright/mcp@1.2.3']);
  assert.equal(pinned.json().plugin.catalogId, 'playwright');

  const saved = registryLatest; registryLatest = null; _resetRegistryCacheForTests();
  try {
    const down = await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/add', user: admin,
      body: { catalogId: 'playwright', name: 'pw-unpinned' } });
    assert.equal(down.statusCode, 200);
    assert.equal(down.json().pinned, false);
    assert.ok(down.json().reason);
    assert.deepEqual(down.json().plugin.args, ['-y', '@playwright/mcp@latest']);
  } finally { registryLatest = saved; }
});

test('mcp versions: resync reports drift, applies, revokes; manual entries are NOT_MANAGED', async () => {
  const admin = await mcpAdmin();
  appendCodexConfigToml(`
[mcp_servers.resyncme]
command = "npx"
args = ["-y", "resync-pkg@1.0.0"]
`);
  const added = await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/add', user: admin, body: { codexName: 'resyncme' } });
  assert.equal(added.statusCode, 200, added._body);
  const id = added.json().plugin.id;
  assert.equal(added.json().plugin.sourceName, 'resyncme');
  const get = () => callAuth({ method: 'GET', url: `/auth/me/mcp-plugins/${id}/resync`, user: admin });
  assert.deepEqual((await get()).json(), { drift: false, changes: [] });

  await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/consent', user: admin, body: { id, consented: true } });
  const cfg = path.join(codexHomeFixture, 'config.toml');
  fs.writeFileSync(cfg, fs.readFileSync(cfg, 'utf8').replace('resync-pkg@1.0.0', 'resync-pkg@3.0.0'), 'utf8');
  assert.deepEqual((await get()).json(), { drift: true, changes: ['args'] });
  const applied = await callAuth({ method: 'POST', url: `/auth/me/mcp-plugins/${id}/resync`, user: admin });
  assert.equal(applied.statusCode, 200, applied._body);
  const row = (await callAuth({ method: 'GET', url: '/auth/me/mcp-plugins', user: admin })).json().plugins.find((p) => p.id === id);
  assert.deepEqual(row.args, ['-y', 'resync-pkg@3.0.0']);
  assert.equal(row.consented, false);

  const manual = await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/add', user: admin,
    body: { command: 'npx', args: ['-y', 'm-pkg'], name: 'resync-manual' } });
  const nm = await callAuth({ method: 'GET', url: `/auth/me/mcp-plugins/${manual.json().plugin.id}/resync`, user: admin });
  assert.equal(nm.statusCode, 400);
  assert.equal(nm.json().error.code, 'NOT_MANAGED');
});

test('mcp versions: update and resync refuse an unauthenticated caller (401 from auth, before the team gate)', async () => {
  const admin = await mcpAdmin();
  const id = await addNpx(admin, 'ver-403', 'pkg-one@1.0.0');
  const upd = await callAuth({ method: 'POST', url: `/auth/me/mcp-plugins/${id}/update`, body: {} });
  assert.equal(upd.statusCode, 401);
  const sync = await callAuth({ method: 'POST', url: `/auth/me/mcp-plugins/${id}/resync` });
  assert.equal(sync.statusCode, 401);
  const syncGet = await callAuth({ method: 'GET', url: `/auth/me/mcp-plugins/${id}/resync` });
  assert.equal(syncGet.statusCode, 401);
});

test('mcp versions: a second user\'s consent is revoked by update and by resync; SOURCE_NOT_FOUND', async () => {
  _resetRegistryCacheForTests();
  const admin = await mcpAdmin();
  const other = await mcpAdmin();
  const id = await addNpx(admin, 'ver-two-users', 'pkg-one@1.0.0');
  const consentBoth = async () => {
    for (const user of [admin, other]) {
      await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/consent', user, body: { id, consented: true } });
    }
  };
  const otherConsented = async () => (await callAuth({ method: 'GET', url: '/auth/me/mcp-plugins', user: other }))
    .json().plugins.find((p) => p.id === id).consented;
  await consentBoth();
  assert.equal(await otherConsented(), true);
  assert.equal((await callAuth({ method: 'POST', url: `/auth/me/mcp-plugins/${id}/update`, user: admin, body: { to: '1.1.0' } })).statusCode, 200);
  assert.equal(await otherConsented(), false, 'update revokes every user');

  appendCodexConfigToml(`
[mcp_servers.twousers]
command = "npx"
args = ["-y", "two-pkg@1.0.0"]
`);
  const added = await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/add', user: admin, body: { codexName: 'twousers' } });
  const rid = added.json().plugin.id;
  for (const user of [admin, other]) {
    await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/consent', user, body: { id: rid, consented: true } });
  }
  const cfg = path.join(codexHomeFixture, 'config.toml');
  const original = fs.readFileSync(cfg, 'utf8');
  fs.writeFileSync(cfg, original.replace('two-pkg@1.0.0', 'two-pkg@2.0.0'), 'utf8');
  assert.equal((await callAuth({ method: 'POST', url: `/auth/me/mcp-plugins/${rid}/resync`, user: admin })).statusCode, 200);
  const row = (await callAuth({ method: 'GET', url: '/auth/me/mcp-plugins', user: other })).json().plugins.find((p) => p.id === rid);
  assert.equal(row.consented, false, 'resync revokes every user');

  fs.writeFileSync(cfg, original.replace(/\[mcp_servers\.twousers\][\s\S]*?\n(?=\[|$)/, ''), 'utf8');
  const gone = await callAuth({ method: 'POST', url: `/auth/me/mcp-plugins/${rid}/resync`, user: admin });
  assert.equal(gone.statusCode, 404);
  assert.equal(gone.json().error.code, 'SOURCE_NOT_FOUND');
});

test('mcp versions: a failing registry write surfaces as a thrown error (server 500) and consent stays revoked', async () => {
  _resetRegistryCacheForTests();
  const admin = await mcpAdmin();
  const id = await addNpx(admin, 'ver-500', 'pkg-one@1.0.0');
  await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/consent', user: admin, body: { id, consented: true } });
  const tmp = path.join(path.dirname(llmidePluginFixture), 'mcp-plugins.json.tmp');
  fs.mkdirSync(tmp, { recursive: true });
  try {
    // handleAuth lets the throw propagate; server.mjs's catch -> sendError turns it into the 500.
    await assert.rejects(
      callAuth({ method: 'POST', url: `/auth/me/mcp-plugins/${id}/update`, user: admin, body: { to: '1.1.0' } }),
      /EISDIR/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  const row = (await callAuth({ method: 'GET', url: '/auth/me/mcp-plugins', user: admin })).json().plugins.find((p) => p.id === id);
  assert.equal(row.consented, false);
  assert.deepEqual(row.args, ['-y', 'pkg-one@1.0.0']);
});

test('mcp versions: a plain add cannot forge sourceName', async () => {
  const admin = await mcpAdmin();
  const r = await callAuth({ method: 'POST', url: '/auth/me/mcp-plugins/add', user: admin,
    body: { command: 'npx', args: ['-y', 'forge-pkg'], name: 'forge-src', source: 'claude', sourceName: 'victim' } });
  assert.equal(r.statusCode, 200, r._body);
  assert.equal(r.json().plugin.sourceName, undefined);
});

test('mcp versions: update defaults expectArgs to the args read at the start (concurrent edit => 409)', async () => {
  _resetRegistryCacheForTests();
  const admin = await mcpAdmin();
  const id = await addNpx(admin, 'ver-race', 'pkg-one@1.0.0');
  const state = await import('../mcp/state.mjs');
  // Mutate the registry while the (injected) registry lookup is in flight.
  const saved = registryLatest;
  _setRegistryFetchForTests(async () => {
    const list = state.readMcpRegistry();
    list.find((p) => p.id === id).args = ['-y', 'pkg-one@1.5.0'];
    state.writeMcpRegistry(list);
    return { ok: true, status: 200, json: async () => ({ latest: '2.0.0' }) };
  });
  try {
    const res = await callAuth({ method: 'POST', url: `/auth/me/mcp-plugins/${id}/update`, user: admin, body: {} });
    assert.equal(res.statusCode, 409, res._body);
  } finally {
    registryLatest = saved;
    _setRegistryFetchForTests(async (url) => {
      const name = decodeURIComponent(String(url).split('/-/package/')[1]?.split('/dist-tags')[0] ?? '');
      if (registryLatest === null || !registryLatest[name]) return { ok: false, status: 503, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ latest: registryLatest[name] }) };
    });
    _resetRegistryCacheForTests();
  }
});

// ---- server.mjs admin gate (a real server) -------------------------------
// /admin/backup and /metrics are gated in server.mjs itself, which the handler-level tests above never
// reach. ADR 0021: the gate is requireRole(db, req, 'admin'), so a member gets 403 ROLE_DENIED and the
// owner of the install gets through.

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

// One spawned core per test: real env, real routes, a temp DB.
async function withRealServer(fn) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'llmide-team-server-'));
  const port = await freePort();
  const env = {
    ...process.env,
    LLMIDE_PORT: String(port), LLMIDE_HOST: '127.0.0.1',
    LLMIDE_DB_PATH: path.join(dir, 'kb.db'), LLMIDE_BACKUP_DIR: path.join(dir, 'backups'),
    LLMIDE_LOG_FILE: 'none',
    LLMIDE_JWT_SECRET: 'c'.repeat(48), LLMIDE_VAULT_KEY: 'd'.repeat(48),
    LLMIDE_BACKUP_INTERVAL_HOURS: '0', LLMIDE_ENGINE_PREWARM: '0', LLMIDE_BCRYPT_COST: '10',
  };
  for (const k of ['NODE_TEST_CONTEXT', 'NODE_ENV', 'LLMIDE_ALLOW_REMOTE', 'LLMIDE_HUB', 'LLMIDE_DISABLE_REGISTRATION']) delete env[k];
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: path.resolve(__dirname, '..'), env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const base = `http://127.0.0.1:${port}`;
  try {
    const deadline = Date.now() + 20_000;
    let up = false;
    while (Date.now() < deadline && child.exitCode == null) {
      try { if ((await fetch(`${base}/health`)).ok) { up = true; break; } } catch { /* not yet */ }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(up, `server booted: ${out.slice(-1500)}`);
    const emailFor = (who) => `team-${who}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}@example.com`;
    const json = (method, pathname, body, tok) => fetch(base + pathname, {
      method,
      headers: { 'content-type': 'application/json', ...(tok ? { authorization: `Bearer ${tok}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const newAccount = async (who) => {
      const email = emailFor(who);
      assert.equal((await json('POST', '/auth/register', { email, password: PASSWORD })).status, 201);
      const r = await json('POST', '/auth/login', { email, password: PASSWORD });
      assert.equal(r.status, 200);
      const tok = (await r.json()).accessToken;
      const me = await (await json('GET', '/auth/me', undefined, tok)).json();
      return { email, token: tok, id: me.id };
    };
    await fn({ base, json, newAccount, log: () => out.slice(-1500) });
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r)));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('server.mjs admin routes refuse a member (403 ROLE_DENIED) and let the owner through', async () => {
  await withRealServer(async ({ json, newAccount, log }) => {
    const owner = await newAccount('owner');
    const member = await newAccount('member');

    const denied = await json('POST', '/admin/backup', undefined, member.token);
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).error.code, 'ROLE_DENIED');
    const allowed = await json('POST', '/admin/backup', undefined, owner.token);
    assert.equal(allowed.status, 200, log());

    const maintDenied = await json('POST', '/admin/maintenance', undefined, member.token);
    assert.equal(maintDenied.status, 403);
    assert.equal((await maintDenied.json()).error.code, 'ROLE_DENIED');
    const maintAllowed = await json('POST', '/admin/maintenance?pages=1&ms=1000', undefined, owner.token);
    assert.equal(maintAllowed.status, 200, log());
    const maintReport = await maintAllowed.json();
    assert.equal(maintReport.bounded, true);
    assert.ok(maintReport.fts);

    const scrape = await json('GET', '/metrics', undefined, member.token);
    assert.equal(scrape.status, 403, 'a member cannot scrape /metrics');
  });
});

// R-009#1: the owner rules hold on BOTH delete routes, not only on the PATCH route.
test('DELETE /admin/users refuses an owner target for an admin and the last owner for anyone', async () => {
  await withRealServer(async ({ json, newAccount, log }) => {
    const owner = await newAccount('owner');
    const admin = await newAccount('admin');
    const promote = await json('PATCH', `/admin/members/${admin.id}`, { teamRole: 'admin' }, owner.token);
    assert.equal(promote.status, 200, log());

    // An admin cannot delete the owner (privilege takeover), and nothing is removed.
    const denied = await json('DELETE', `/admin/users/${owner.id}`, undefined, admin.token);
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).error.code, 'ROLE_DENIED');
    const stillThere = await json('GET', '/auth/me', undefined, owner.token);
    assert.equal(stillThere.status, 200, 'the owner survived the refused delete');

    // A second owner may be deleted by the first.
    const second = await newAccount('owner2');
    assert.equal((await json('PATCH', `/admin/members/${second.id}`, { teamRole: 'owner' }, owner.token)).status, 200);
    const removed = await json('DELETE', `/admin/users/${second.id}`, undefined, owner.token);
    assert.equal(removed.status, 200, log());

    // The sole owner cannot delete themselves through /auth/me/delete either.
    const self = await json('POST', '/auth/me/delete', { password: PASSWORD }, owner.token);
    assert.equal(self.status, 409);
    assert.equal((await self.json()).error.code, 'LAST_OWNER');
  });
});
