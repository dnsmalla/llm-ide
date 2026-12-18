// POST /kb/loop/merge (routes/loop-merge.mjs): the Controller's one merge call. Desktop only (host proof), a repo already
// on the caller's Issues board, an open non-draft MR/PR, and the exact head commit the person approved. The provider
// is always faked (_setPinnedFetchForTests); no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

process.env.LLMIDE_JWT_SECRET = "a".repeat(48);
process.env.LLMIDE_VAULT_KEY = "b".repeat(48);
process.env.LLMIDE_HOST_APPROVAL_KEY = "c".repeat(64);
process.env.NODE_ENV = "test";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DB = path.join(HERE, "_loop-merge-test.db");
process.env.LLMIDE_DB_PATH = DB;

const db = await import("../kb/db.mjs");
const { handleKB } = await import("../routes/router.mjs");
const { setSecret } = await import("../server/vault.mjs");
const { _setPinnedFetchForTests } = await import("../server/pinned-fetch.mjs");
const users = await import("../server/users.mjs");
const { busHostProof } = await import("../core/host-approval.mjs");
const { indexTicketsJson } = await import("./helpers/seed-tickets.mjs");
const PROOF = busHostProof();

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const GH_URL = "https://github.com/o/r/pull/5";
const GL_URL = "https://gitlab.com/g/sub/p/-/merge_requests/3";

function reset() {
  db.closeDb();
  for (const f of [DB, `${DB}-shm`, `${DB}-wal`]) { try { fs.rmSync(f, { force: true }); } catch { /* ignore */ } }
  db.getDb();
}
const user = (tag) => users.registerUser(db.getDb(), { email: `${tag}-${Date.now()}@example.com`, password: "CorrectHorseBattery", displayName: tag }).id;
function seed(u) {
  indexTicketsJson(u, { provider: "github", tickets: [{ url: "https://github.com/o/r/issues/7", title: "Seven", meta: { repo: "o/r", number: 7, state: "open", isPR: false } }] });
  indexTicketsJson(u, { provider: "gitlab", tickets: [{ url: "https://gitlab.com/g/sub/p/-/issues/3", title: "Three", meta: { repo: "g/sub/p", number: 3, state: "opened" } }] });
  setSecret(db.getDb(), u, "github.token", "ghp_secret_value_123456");
  setSecret(db.getDb(), u, "gitlab.token", "glpat_secret_value_12345");
}
function post(userId, url, body, { proof = PROOF } = {}) {
  const chunks = [Buffer.from(JSON.stringify(body))];
  const headers = { "user-agent": "loop-merge-test", ...(proof ? { "x-llmide-host-nonce": proof } : {}) };
  const r = { method: "POST", url, user: { id: userId }, headers, socket: { remoteAddress: "127.0.0.1" }, on(ev, cb) { if (ev === "data") chunks.forEach(cb); else if (ev === "end") cb(); return r; } };
  return r;
}
function res() {
  return { statusCode: 200, headers: {}, body: "", writeHead(c, h) { this.statusCode = c; Object.assign(this.headers, h || {}); }, setHeader(k, v) { this.headers[k] = v; }, write(c) { this.body += c; }, end(c) { if (c) this.body += c; } };
}
async function call(userId, body, opts) {
  const out = res();
  await handleKB(post(userId, "/kb/loop/merge", body, opts), out);
  return { status: out.statusCode, body: JSON.parse(out.body), raw: out.body };
}
const auditRows = (u) => db.getDb().prepare("SELECT action, resource, outcome, detail FROM audit_log WHERE user_id = ? ORDER BY id").all(u);
const json = (status, data) => new Response(JSON.stringify(data), { status });

/** A fake provider: `state` is what the MR read answers, `merge` what the merge call answers. Records every call. */
function fakeProvider({ provider = "github", state = {}, merge = () => json(200, { merged: true }) } = {}) {
  const seen = [];
  const read = provider === "github"
    ? { state: "open", merged: false, draft: false, title: "Add thing", head: { sha: HEAD, ref: "factory/r1" }, base: { ref: "main" }, ...state }
    : { state: "opened", draft: false, title: "Add thing", sha: HEAD, source_branch: "factory/r1", target_branch: "main", ...state };
  _setPinnedFetchForTests(async (url, init) => {
    seen.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    return init.method === "GET" ? json(200, read) : merge(url, init);
  });
  return seen;
}
const merges = (seen) => seen.filter((c) => c.method === "PUT");

test("without the host proof the merge is 403, the provider is never called, and the refusal is audited", async () => {
  reset();
  const u = user("proof");
  seed(u);
  const seen = fakeProvider();
  try {
    for (const proof of [null, "0".repeat(64)]) {
      const r = await call(u, { url: GH_URL, sha: HEAD }, { proof });
      assert.equal(r.status, 403);
      assert.equal(r.body.error.code, "HOST_PROOF_REQUIRED");
    }
    assert.equal(seen.length, 0);
    assert.deepEqual(auditRows(u).map((a) => [a.action, a.outcome]), [["loop.merge", "denied"], ["loop.merge", "denied"]]);
  } finally { _setPinnedFetchForTests(null); }
});

test("a body that is not an MR/PR URL on github.com or gitlab.com with a 40-hex commit is a 400 and calls nothing", async () => {
  reset();
  const u = user("shape");
  seed(u);
  const seen = fakeProvider();
  try {
    const code = async (body) => (await call(u, body)).body.error?.code;
    assert.equal(await code({ url: "https://github.com/o/r/issues/5", sha: HEAD }), "VALIDATION_FAILED", "an issue, not a PR");
    assert.equal(await code({ url: "https://github.com.evil.example/o/r/pull/5", sha: HEAD }), "VALIDATION_FAILED", "a look-alike host");
    assert.equal(await code({ url: "https://gitlab.internal.example/g/p/-/merge_requests/3", sha: HEAD }), "VALIDATION_FAILED", "self-hosted GitLab is out of scope");
    assert.equal(await code({ url: GH_URL, sha: "abc" }), "VALIDATION_FAILED");
    assert.equal(await code({ url: GH_URL }), "VALIDATION_FAILED");
    assert.equal(await code({ url: 5, sha: HEAD }), "VALIDATION_FAILED");
    assert.equal(seen.length, 0);
  } finally { _setPinnedFetchForTests(null); }
});

test("a repository that is not on the caller's Issues board is refused before any provider call", async () => {
  reset();
  const u = user("board");
  const other = user("board2");
  seed(u);
  setSecret(db.getDb(), other, "github.token", "ghp_other_value_123456");
  const seen = fakeProvider();
  try {
    assert.equal((await call(u, { url: "https://github.com/x/y/pull/5", sha: HEAD })).body.error.code, "REPO_NOT_ALLOWED");
    assert.equal((await call(other, { url: GH_URL, sha: HEAD })).body.error.code, "REPO_NOT_ALLOWED", "another user's board");
    assert.equal(seen.length, 0);
  } finally { _setPinnedFetchForTests(null); }
});

test("a closed or merged MR, and a draft, are refused with their own codes and are never merged", async () => {
  reset();
  const u = user("state");
  seed(u);
  try {
    let seen = fakeProvider({ state: { state: "closed" } });
    assert.equal((await call(u, { url: GH_URL, sha: HEAD })).body.error.code, "NOT_OPEN");
    seen = fakeProvider({ provider: "gitlab", state: { state: "merged" } });
    assert.equal((await call(u, { url: GL_URL, sha: HEAD })).body.error.code, "NOT_OPEN");
    seen = fakeProvider({ state: { draft: true } });
    const draft = await call(u, { url: GH_URL, sha: HEAD });
    assert.equal(draft.status, 400);
    assert.equal(draft.body.error.code, "DRAFT");
    assert.match(draft.body.error.message, /ready for review/i);
    assert.equal(merges(seen).length, 0, "a draft is never merged");
  } finally { _setPinnedFetchForTests(null); }
});

test("a head commit that is not the one approved is a 409 and no merge call is made", async () => {
  reset();
  const u = user("head");
  seed(u);
  const seen = fakeProvider({ state: { head: { sha: OTHER, ref: "factory/r1" } } });
  try {
    const r = await call(u, { url: GH_URL, sha: HEAD });
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, "HEAD_CHANGED");
    assert.equal(merges(seen).length, 0);
  } finally { _setPinnedFetchForTests(null); }
});

test("a GitHub merge reads the PR, then PUTs exactly { sha } with the vault token, and audits no token", async () => {
  reset();
  const u = user("gh");
  seed(u);
  const seen = fakeProvider({ merge: () => json(200, { merged: true, sha: "c".repeat(40), message: "Pull Request successfully merged" }) });
  try {
    const r = await call(u, { url: GH_URL, sha: HEAD });
    assert.equal(r.status, 200, r.raw);
    assert.deepEqual(r.body, { merged: true });
    assert.deepEqual(seen.map((c) => [c.method, c.url]), [["GET", "https://api.github.com/repos/o/r/pulls/5"], ["PUT", "https://api.github.com/repos/o/r/pulls/5/merge"]]);
    assert.deepEqual(seen[1].body, { sha: HEAD }, "no merge method, no branch deletion, nothing but the approved commit");
    assert.equal(seen[1].headers.Authorization, "Bearer ghp_secret_value_123456");
    assert.equal(r.raw.includes("ghp_secret"), false);
    const [row] = auditRows(u);
    assert.deepEqual([row.action, row.resource, row.outcome], ["loop.merge", "github:o/r#5", "success"]);
    assert.equal(row.detail.includes("ghp_"), false);
  } finally { _setPinnedFetchForTests(null); }
});

test("a GitLab merge uses the encoded project path and PUTs exactly { sha }, never merge-when-pipeline-succeeds", async () => {
  reset();
  const u = user("gl");
  seed(u);
  const seen = fakeProvider({ provider: "gitlab", merge: () => json(200, { state: "merged" }) });
  try {
    const r = await call(u, { url: GL_URL, sha: HEAD });
    assert.equal(r.status, 200, r.raw);
    assert.deepEqual(seen.map((c) => [c.method, c.url]), [
      ["GET", "https://gitlab.com/api/v4/projects/g%2Fsub%2Fp/merge_requests/3"],
      ["PUT", "https://gitlab.com/api/v4/projects/g%2Fsub%2Fp/merge_requests/3/merge"],
    ]);
    assert.deepEqual(seen[1].body, { sha: HEAD });
    assert.equal(seen[1].headers["PRIVATE-TOKEN"], "glpat_secret_value_12345");
  } finally { _setPinnedFetchForTests(null); }
});

test("a provider that says the head moved is HEAD_CHANGED; one that says it is not mergeable yet is NOT_MERGEABLE; both with fixed text", async () => {
  reset();
  const u = user("refuse");
  seed(u);
  try {
    fakeProvider({ merge: () => json(409, { message: "Head branch was modified. Review and try the merge again." }) });
    const moved = await call(u, { url: GH_URL, sha: HEAD });
    assert.equal(moved.status, 409);
    assert.equal(moved.body.error.code, "HEAD_CHANGED");
    assert.match(moved.body.error.message, /changed after you approved/i);
    fakeProvider({ merge: () => json(405, { message: "Required status check \"ci\" is expected." }) });
    const blocked = await call(u, { url: GH_URL, sha: HEAD });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error.code, "NOT_MERGEABLE");
    assert.equal(blocked.raw.includes("Required status check"), false, "the provider's own text is never passed through");
    fakeProvider({ provider: "gitlab", merge: () => json(406, { message: "Branch cannot be merged" }) });
    assert.equal((await call(u, { url: GL_URL, sha: HEAD })).body.error.code, "NOT_MERGEABLE");
    fakeProvider({ provider: "gitlab", merge: () => json(422, { message: "Branch cannot be merged" }) });
    assert.equal((await call(u, { url: GL_URL, sha: HEAD })).body.error.code, "NOT_MERGEABLE", "GitLab 422 is a merge that failed, e.g. on a conflict");
    fakeProvider({ merge: () => json(500, {}) });
    const down = await call(u, { url: GH_URL, sha: HEAD });
    assert.equal(down.status, 502);
    assert.deepEqual(auditRows(u).map((a) => a.outcome), ["failure", "failure", "failure", "failure", "failure"]);
  } finally { _setPinnedFetchForTests(null); }
});

test("preview reads the MR and merges nothing: the approval's facts, no sha needed, a draft or closed MR is reported not refused", async () => {
  reset();
  const u = user("preview");
  seed(u);
  try {
    const seen = fakeProvider({ state: { draft: true, title: "Add thing" } });
    const r = await call(u, { url: GH_URL, preview: true });
    assert.equal(r.status, 200, r.raw);
    assert.deepEqual(r.body, { open: true, draft: true, head: HEAD, title: "Add thing", source: "factory/r1", target: "main" });
    assert.deepEqual(seen.map((c) => c.method), ["GET"], "a preview never merges");
    const closed = fakeProvider({ provider: "gitlab", state: { state: "merged" } });
    const g = await call(u, { url: GL_URL, preview: true });
    assert.equal(g.body.open, false);
    assert.deepEqual(closed.map((c) => c.method), ["GET"]);
    assert.deepEqual(auditRows(u).map((a) => [a.action, a.outcome]), [["loop.merge", "success"], ["loop.merge", "success"]]);
  } finally { _setPinnedFetchForTests(null); }
});

test("preview keeps every gate: host proof, a valid URL, and a repository on the board", async () => {
  reset();
  const u = user("previewgates");
  seed(u);
  const seen = fakeProvider();
  try {
    assert.equal((await call(u, { url: GH_URL, preview: true }, { proof: null })).body.error.code, "HOST_PROOF_REQUIRED");
    assert.equal((await call(u, { url: "https://github.com/o/r/issues/5", preview: true })).body.error.code, "VALIDATION_FAILED");
    assert.equal((await call(u, { url: "https://github.com/x/y/pull/5", preview: true })).body.error.code, "REPO_NOT_ALLOWED");
    assert.equal(seen.length, 0);
  } finally { _setPinnedFetchForTests(null); }
});

test("a SHA-256 commit (64 hex) is a valid sha; any other length is refused", async () => {
  reset();
  const u = user("sha256");
  seed(u);
  const seen = fakeProvider({ state: { head: { sha: "e".repeat(64), ref: "factory/r1" } } });
  try {
    assert.equal((await call(u, { url: GH_URL, sha: "e".repeat(64) })).status, 200);
    assert.equal((await call(u, { url: GH_URL, sha: "e".repeat(63) })).body.error.code, "VALIDATION_FAILED");
    assert.equal((await call(u, { url: GH_URL, sha: "E".repeat(40) })).body.error.code, "VALIDATION_FAILED", "lower-case hex only");
    assert.deepEqual(merges(seen).map((c) => c.body), [{ sha: "e".repeat(64) }]);
  } finally { _setPinnedFetchForTests(null); }
});
