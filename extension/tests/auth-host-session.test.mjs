// POST /auth/host-session, /auth/pair-code, /auth/pair (local owner sign-in + extension pairing code).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const KEY = "ab".repeat(32);
process.env.LLMIDE_JWT_SECRET = "a".repeat(48);
process.env.LLMIDE_VAULT_KEY = "b".repeat(48);
process.env.LLMIDE_HOST_APPROVAL_KEY = KEY;
process.env.NODE_ENV = "test";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DB = path.join(HERE, "_auth-host-session-test.db");
const DATA = path.join(HERE, "_auth-host-session-data");
process.env.LLMIDE_DB_PATH = DB;

const kb = await import("../kb/db.mjs");
const { handleAuth } = await import("../server/auth-routes.mjs");
const users = await import("../server/users.mjs");
const pair = await import("../server/pair-codes.mjs");
const redeemKey = await import("../server/clone-redeem-key.mjs");
const { busHostProof } = await import("../core/host-approval.mjs");
const { _resetForTests, resetRateLimit } = await import("../server/rate-limit.mjs");
const PROOF = busHostProof();

function wipe() {
  kb.closeDb();
  for (const f of [DB, `${DB}-shm`, `${DB}-wal`]) fs.rmSync(f, { force: true });
  fs.rmSync(DATA, { recursive: true, force: true });
}
after(() => { wipe(); });
function reset() {
  wipe(); kb.getDb(); _resetForTests(); pair._resetPairCodesForTests(); pair._setPairCodeClockForTests(null);
  redeemKey.initCloneRedeemKey({ dataDir: DATA, serverMode: false });
}
function res() {
  return { statusCode: 200, headers: {}, body: "", headersSent: false, writeHead(c) { this.statusCode = c; }, setHeader(k, v) { this.headers[k] = v; }, end(c) { if (c) this.body += c; } };
}
function req(method, url, { headers = {}, body = {}, user, remoteAddress = "127.0.0.1" } = {}) {
  const chunks = [Buffer.from(JSON.stringify(body))];
  const r = { method, url, user, headers, socket: { remoteAddress }, on(ev, cb) { if (ev === "data") chunks.forEach(cb); else if (ev === "end") cb(); return r; } };
  return r;
}
async function call(r) {
  const out = res();
  await handleAuth(r, out, { db: kb.getDb(), logger: null, requestId: "t" });
  return { status: out.statusCode, json: out.body ? JSON.parse(out.body) : null, raw: out.body };
}
const hs = (o = {}) => call(req("POST", "/auth/host-session", { headers: { "x-llmide-host-nonce": PROOF }, ...o }));
const count = (sql) => kb.getDb().prepare(sql).get().n;
const mk = (email, grant) => users.registerUser(kb.getDb(), { email, password: "CorrectHorseBattery", grant });

test("proof accepted, wrong and missing refused with one message", async () => {
  reset();
  const ok = await hs();
  assert.equal(ok.status, 200);
  assert.ok(ok.json.accessToken && ok.json.refreshToken);
  assert.equal(ok.json.user.email, "owner@llm-ide.local");
  const wrong = await call(req("POST", "/auth/host-session", { headers: { "x-llmide-host-nonce": "0".repeat(64) } }));
  const none = await call(req("POST", "/auth/host-session"));
  const redeem = await call(req("POST", "/auth/host-session", { headers: { "x-llmide-redeem-key": "f".repeat(64) } }));
  for (const r of [wrong, none, redeem]) assert.equal(r.status, 401);
  assert.equal(wrong.raw, none.raw);
  assert.equal(none.raw, redeem.raw);
});

test("redeem key works only on an SSH server core", async () => {
  reset();
  const key = redeemKey.initCloneRedeemKey({ dataDir: DATA, serverMode: true });
  const asKey = () => call(req("POST", "/auth/host-session", { headers: { "x-llmide-redeem-key": key } }));
  // key held in memory but LLMIDE_SSH_SERVER unset -> not server mode -> refused
  assert.equal((await asKey()).status, 401);
  process.env.LLMIDE_SSH_SERVER = "1";
  try {
    assert.equal((await asKey()).status, 200);
    const bad = await call(req("POST", "/auth/host-session", { headers: { "x-llmide-redeem-key": "e".repeat(64) } }));
    assert.equal(bad.status, 401);
  } finally { delete process.env.LLMIDE_SSH_SERVER; }
});

test("non-loopback peer answers 404", async () => {
  reset();
  assert.equal((await hs({ remoteAddress: "10.0.0.5" })).status, 404);
  assert.equal(count("SELECT COUNT(*) AS n FROM users WHERE id != 'legacy'"), 0);
});

for (const [name, env, want] of [["hub", { LLMIDE_HUB: "1" }, "404,404,404"], ["remote bind", { LLMIDE_ALLOW_REMOTE: "1", LLMIDE_HOST: "0.0.0.0" }, "404,404,404"]]) {
  test(`${name}: host-session, pair-code and pair answer 404 (ADR 0023 §4: local core only)`, () => {
    const script = `
      const { handleAuth } = await import("./server/auth-routes.mjs");
      const { busHostProof } = await import("./core/host-approval.mjs");
      const kb = await import("./kb/db.mjs");
      const out = [];
      for (const [u, h] of [["/auth/host-session", { "x-llmide-host-nonce": busHostProof() }], ["/auth/pair-code", {}], ["/auth/pair", {}]]) {
        const body = Buffer.from("{}");
        const r = { method: "POST", url: u, headers: h, user: { id: "x" }, socket: { remoteAddress: "127.0.0.1" }, on(e, cb) { if (e === "data") cb(body); else if (e === "end") cb(); return r; } };
        let status = 0;
        await handleAuth(r, { headersSent: false, writeHead(c) { status = c; }, setHeader() {}, end() {} }, { db: kb.getDb(), logger: null, requestId: "t" });
        out.push(status);
      }
      console.log("RESULT " + out.join(","));
      kb.closeDb();`;
    const dbFile = path.join(HERE, `_auth-hs-child-${process.pid}.db`);
    try {
      const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
        cwd: path.join(HERE, ".."), encoding: "utf8",
        env: { ...process.env, ...env, LLMIDE_DB_PATH: dbFile, LLMIDE_ALLOW_REMOTE_REGISTRATION: "1" },
      });
      assert.match(out, new RegExp(`RESULT ${want}`));
    } finally { for (const f of [dbFile, `${dbFile}-shm`, `${dbFile}-wal`]) fs.rmSync(f, { force: true }); }
  });
}

test("owner is the oldest active owner, never legacy", async () => {
  reset();
  const d = kb.getDb();
  const a = mk("a@example.com");                         // first account -> owner
  const b = mk("b@example.com", { teamRole: "owner", maxMode: "execute", usdCapMonth: 0 });
  d.prepare("UPDATE users SET created_at = '2020-01-01 00:00:00' WHERE id = ?").run(b.id);
  d.prepare("UPDATE users SET created_at = '2021-01-01 00:00:00' WHERE id = ?").run(a.id);
  assert.equal((await hs()).json.user.id, b.id);
  d.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(b.id);
  assert.equal((await hs()).json.user.id, a.id);
  d.prepare("INSERT OR IGNORE INTO members (user_id, team_role, max_mode, usd_cap_month) VALUES ('legacy','owner','execute',0)").run();
  d.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(a.id);
  assert.equal((await hs()).status, 409, "legacy is never the owner");
});

test("fresh install creates exactly one owner, twice in a row still one", async () => {
  reset();
  const [r1, r2] = await Promise.all([hs(), hs()]);
  assert.equal(r1.status, 200);
  assert.equal(r2.json.user.id, r1.json.user.id);
  assert.equal(count("SELECT COUNT(*) AS n FROM users WHERE id != 'legacy'"), 1);
  const m = kb.getDb().prepare("SELECT team_role, max_mode, usd_cap_month FROM members WHERE user_id = ?").get(r1.json.user.id);
  assert.deepEqual({ ...m }, { team_role: "owner", max_mode: "execute", usd_cap_month: 0 });
  assert.equal(r1.json.user.displayName, "Owner");
});

test("real users without an owner answer 409 NO_OWNER and create nothing", async () => {
  reset();
  mk("first@example.com");
  kb.getDb().prepare("UPDATE members SET team_role = 'member'").run();
  const r = await hs();
  assert.equal(r.status, 409);
  assert.equal(r.json.error.code, "NO_OWNER");
  assert.equal(count("SELECT COUNT(*) AS n FROM users WHERE id != 'legacy'"), 1);
});

test("pair-code: owner only, single use, replace, expiry", async () => {
  reset();
  const owner = mk("o@example.com");
  const member = mk("m@example.com");
  assert.equal((await call(req("POST", "/auth/pair-code", { user: { id: member.id } }))).status, 403);
  const first = (await call(req("POST", "/auth/pair-code", { user: { id: owner.id } }))).json;
  assert.match(first.code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
  assert.ok(Date.parse(first.expiresAt) > Date.now());
  const second = (await call(req("POST", "/auth/pair-code", { user: { id: owner.id } }))).json;
  assert.equal((await call(req("POST", "/auth/pair", { body: { code: first.code } }))).status, 401, "replaced");
  // lower case, spaces and no dash normalise
  const sloppy = second.code.toLowerCase().replace("-", " ");
  const ok = await call(req("POST", "/auth/pair", { body: { code: sloppy } }));
  assert.equal(ok.status, 200);
  assert.equal(ok.json.user.id, owner.id);
  const again = await call(req("POST", "/auth/pair", { body: { code: second.code } }));
  assert.equal(again.status, 401);
  assert.equal(again.json.error.code, "PAIR_CODE_INVALID");
  let now = 1_000_000;
  pair._setPairCodeClockForTests(() => now);
  const c = pair.issuePairCode(owner.id).code;
  now += pair.PAIR_CODE_TTL_MS + 1;
  assert.equal((await call(req("POST", "/auth/pair", { body: { code: c } }))).status, 401, "expired");
});

test("pair: repeated wrong codes hit the failure bucket (429)", async () => {
  reset();
  let last;
  for (let i = 0; i < 12; i += 1) last = await call(req("POST", "/auth/pair", { body: { code: "AAAA-AAAA" } }));
  assert.equal(last.status, 429);
});

test("pair: the failure bucket caps guesses, and the owner issuing a new code clears the lockout", async () => {
  reset();
  const owner = mk("lock@example.com");
  const statuses = [];
  for (let i = 0; i < 101; i += 1) {
    // The per-IP authPublic bucket (10 burst) would answer first; clear it so only the failure bucket is measured.
    resetRateLimit("authPublic", "pair:127.0.0.1");
    statuses.push((await call(req("POST", "/auth/pair", { body: { code: "AAAA-AAAA" } }))).status);
  }
  assert.ok(statuses.slice(0, 100).every((s) => s === 401), "the first 100 wrong codes answer 401");
  assert.equal(statuses[100], 429, "the 101st is refused by the failure bucket");
  const fresh = (await call(req("POST", "/auth/pair-code", { user: { id: owner.id } }))).json.code;
  const ok = await call(req("POST", "/auth/pair", { body: { code: fresh } }));
  assert.equal(ok.status, 200, "a new owner code clears the lockout");
  assert.equal(ok.json.user.id, owner.id);
});

test("pair-code: a non-owner or non-local caller never clears the failure bucket", async () => {
  reset();
  const owner = mk("keep@example.com");
  for (let i = 0; i < 100; i += 1) {
    resetRateLimit("authPublic", "pair:127.0.0.1");
    await call(req("POST", "/auth/pair", { body: { code: "AAAA-AAAA" } }));
  }
  const member = mk("mem@example.com");
  assert.equal((await call(req("POST", "/auth/pair-code", { user: { id: member.id } }))).status, 403);
  assert.equal((await call(req("POST", "/auth/pair-code", { user: { id: owner.id }, remoteAddress: "10.0.0.5" }))).status, 404);
  resetRateLimit("authPublic", "pair:127.0.0.1");
  assert.equal((await call(req("POST", "/auth/pair", { body: { code: "AAAA-AAAA" } }))).status, 429, "still locked");
});

test("boot: an app-started fresh core creates its owner before any request, and host-session signs that owner in", async () => {
  reset();
  const env = { LLMIDE_HOST_APPROVAL_KEY: KEY };
  const made = users.ensureLocalOwnerAtBoot(kb.getDb(), { hub: false, host: "127.0.0.1", dataDir: DATA, env });
  assert.deepEqual(made, { created: true, reason: "created" });
  assert.equal(count("SELECT COUNT(*) AS n FROM users WHERE id != 'legacy'"), 1);
  const session = await hs();
  assert.equal(session.status, 200);
  assert.equal(session.json.user.email, "owner@llm-ide.local");
  assert.deepEqual(users.ensureLocalOwnerAtBoot(kb.getDb(), { hub: false, host: "127.0.0.1", dataDir: DATA, env }),
    { created: false, reason: "users_exist" }, "a second boot creates nothing");
});

test("boot: a plain core (no host proof, not SSH) creates no owner", () => {
  reset();
  const made = users.ensureLocalOwnerAtBoot(kb.getDb(), { hub: false, host: "127.0.0.1", dataDir: DATA, env: {} });
  assert.deepEqual(made, { created: false, reason: "not_app_started" });
  assert.equal(count("SELECT COUNT(*) AS n FROM users WHERE id != 'legacy'"), 0);
});

test("boot: an SSH server core creates its owner (redeem-key mode, loopback, not a hub)", () => {
  reset();
  const made = users.ensureLocalOwnerAtBoot(kb.getDb(), { hub: false, host: "127.0.0.1", dataDir: DATA, env: { LLMIDE_SSH_SERVER: "1" } });
  assert.deepEqual(made, { created: true, reason: "created" });
  reset();
  const remote = users.ensureLocalOwnerAtBoot(kb.getDb(), { hub: false, host: "0.0.0.0", dataDir: DATA, env: { LLMIDE_SSH_SERVER: "1" } });
  assert.equal(remote.created, false, "a non-loopback bind is never SSH server mode");
});

test("boot: hub mode never creates an owner, even with the app's proof", () => {
  reset();
  const made = users.ensureLocalOwnerAtBoot(kb.getDb(), { hub: true, host: "127.0.0.1", dataDir: DATA, env: { LLMIDE_HOST_APPROVAL_KEY: KEY } });
  assert.deepEqual(made, { created: false, reason: "hub" });
  assert.equal(count("SELECT COUNT(*) AS n FROM users WHERE id != 'legacy'"), 0);
});

test("boot: an existing team.yaml or real users block the boot-time owner", () => {
  reset();
  const env = { LLMIDE_HOST_APPROVAL_KEY: KEY };
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(path.join(DATA, "team.yaml"), "members:\n");
  assert.deepEqual(users.ensureLocalOwnerAtBoot(kb.getDb(), { hub: false, host: "127.0.0.1", dataDir: DATA, env }),
    { created: false, reason: "team_file_present" });
  fs.rmSync(path.join(DATA, "team.yaml"));
  mk("exists@example.com");
  assert.deepEqual(users.ensureLocalOwnerAtBoot(kb.getDb(), { hub: false, host: "127.0.0.1", dataDir: DATA, env }),
    { created: false, reason: "users_exist" });
});

test("boot: with single-owner registration the owner closes sign-up before any request", () => {
  reset();
  const dbFile = path.join(HERE, `_auth-hs-owner-${process.pid}.db`);
  const script = `
    const users = await import("./server/users.mjs");
    const kb = await import("./kb/db.mjs");
    const db = kb.getDb();
    const made = users.ensureLocalOwnerAtBoot(db, { hub: false, host: "127.0.0.1", dataDir: ${JSON.stringify(path.join(HERE, "_nonexistent-team-dir"))}, env: process.env });
    console.log("RESULT " + made.created + " " + users.selfRegistrationOpen(db));
    kb.closeDb();`;
  try {
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: path.join(HERE, ".."), encoding: "utf8",
      env: { ...process.env, LLMIDE_HOST_APPROVAL_KEY: KEY, LLMIDE_REGISTRATION_SINGLE_OWNER: "1", LLMIDE_ALLOW_REMOTE_REGISTRATION: "1", LLMIDE_DB_PATH: dbFile },
    });
    assert.match(out, /RESULT true false/, "owner created and sign-up closed");
  } finally { for (const f of [dbFile, `${dbFile}-shm`, `${dbFile}-wal`]) fs.rmSync(f, { force: true }); }
});

test("audit rows carry no secret", async () => {
  reset();
  const owner = mk("aud@example.com");
  await hs();
  await call(req("POST", "/auth/host-session", { headers: { "x-llmide-host-nonce": "1".repeat(64) } }));
  const code = (await call(req("POST", "/auth/pair-code", { user: { id: owner.id } }))).json.code;
  await call(req("POST", "/auth/pair", { body: { code } }));
  await call(req("POST", "/auth/pair", { body: { code: "ZZZZ-ZZZZ" } }));
  const rows = kb.getDb().prepare("SELECT action, outcome, detail FROM audit_log WHERE action IN ('auth.host_session','auth.pair')").all();
  assert.ok(rows.length >= 4);
  assert.ok(rows.some((r) => r.action === "auth.host_session" && r.detail?.includes("proof")));
  const dump = JSON.stringify(rows);
  for (const secret of [PROOF, KEY, code, code.replace("-", ""), "1".repeat(64)]) assert.ok(!dump.includes(secret));
});

test("review fixes: valid proof never spends the bucket, junk cannot lock the app out", async () => {
  reset();
  for (let i = 0; i < 15; i++) await call(req("POST", "/auth/host-session", { headers: { "x-llmide-host-nonce": "0".repeat(64) } }));
  assert.equal((await call(req("POST", "/auth/host-session", { headers: { "x-llmide-host-nonce": "0".repeat(64) } }))).status, 429, "junk is limited");
  assert.equal((await hs()).status, 200, "the app still signs in");
});

test("review fixes: a multibyte redeem-key header is refused, not thrown", async () => {
  reset();
  redeemKey.initCloneRedeemKey({ dataDir: DATA, serverMode: true });
  process.env.LLMIDE_SSH_SERVER = "1";
  try {
    const r = await call(req("POST", "/auth/host-session", { headers: { "x-llmide-redeem-key": "é".repeat(64) } }));
    assert.equal(r.status, 401);
  } finally { delete process.env.LLMIDE_SSH_SERVER; }
});

test("review fixes: a proxied request is never a local-core request", async () => {
  reset();
  const r = await call(req("POST", "/auth/host-session", { headers: { "x-llmide-host-nonce": PROOF, "x-forwarded-for": "203.0.113.9" } }));
  assert.equal(r.status, 404);
  const p = await call(req("POST", "/auth/pair", { headers: { "x-forwarded-for": "203.0.113.9" }, body: { code: "ABCD-EFGH" } }));
  assert.equal(p.status, 404);
});
