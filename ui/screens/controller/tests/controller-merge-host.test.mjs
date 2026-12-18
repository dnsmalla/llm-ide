import { test } from "node:test";
import assert from "node:assert/strict";
import { canonicalMrUrl, mrProviderOf } from "../engine/merge-url.ts";
import { createMergeHost } from "../engine/merge-host.ts";
import { runRecordPath } from "#loop-core/history.ts";

const GH = "https://github.com/o/r/pull/5";
const GL = "https://gitlab.com/g/sub/p/-/merge_requests/3";
const HEAD = "a".repeat(40);

test("canonicalMrUrl drops the tail, query and fragment and nothing else, and refuses what is not an MR/PR URL", () => {
  assert.equal(canonicalMrUrl("https://github.com/o/r/pull/5/files?x=1#y"), GH);
  assert.equal(canonicalMrUrl("http://gitlab.com/g/sub/p/-/merge_requests/3/diffs"), GL);
  assert.equal(canonicalMrUrl(GH), GH);
  for (const bad of ["https://github.com/o/r/issues/5", "https://github.com.evil.example/o/r/pull/5", "https://gitlab.internal.example/g/p/-/merge_requests/3", "nope", ""]) assert.equal(canonicalMrUrl(bad), null, bad);
  assert.equal(mrProviderOf(GH), "github");
  assert.equal(mrProviderOf(GL), "gitlab");
  assert.equal(mrProviderOf("https://example.com/x"), null);
});

/** A project folder with a run index and the run records the Factory board would have written. */
function projectFs(runs) {
  const files = new Map();
  const lines = [];
  for (const [id, ship] of runs) {
    const entry = { id, loopId: "l", loopName: "Factory", startedAt: "2026-12-10T10:00:00.000Z", durationSeconds: 1, iterationsUsed: 1, statusCode: "success", statusSummary: "", trigger: "manual" };
    lines.push(JSON.stringify(entry));
    files.set(runRecordPath(id, entry.startedAt), JSON.stringify({ ...entry, ...(ship ? { ship } : {}) }));
  }
  files.set("system/loop-runs/index.jsonl", lines.join("\n"));
  return {
    async list() { return { entries: [{ name: "index.jsonl" }] }; },
    async read(path) { return files.has(path) ? { status: "ok", text: files.get(path), hash: "h" } : { status: "missing", text: null, hash: null }; },
  };
}
const shipOf = (url) => ({ provider: "github", url, commit: "c".repeat(40), reused: false });

test("isFactoryMr: true only for an MR a Factory run of this project recorded, whatever tail the typed URL has", async () => {
  const host = createMergeHost({ fs: projectFs([["r1", null], ["r2", shipOf(GH)]]), requestRaw: async () => { throw new Error("unused"); } });
  assert.equal(await host.isFactoryMr(GH), true);
  assert.equal(await host.isFactoryMr(`${GH}/files#diff`), true);
  assert.equal(await host.isFactoryMr("https://github.com/o/r/pull/6"), false);
  assert.equal(await host.isFactoryMr(GL), false);
  const empty = createMergeHost({ fs: projectFs([]), requestRaw: async () => { throw new Error("unused"); } });
  assert.equal(await empty.isFactoryMr(GH), false);
  const broken = createMergeHost({ fs: { list: async () => { throw new Error("disk"); }, read: async () => { throw new Error("disk"); } }, requestRaw: async () => { throw new Error("unused"); } });
  assert.equal(await broken.isFactoryMr(GH), false, "unreadable history is never a yes");
});

function core(answers) {
  const calls = [];
  return { calls, requestRaw: async (path, init) => { calls.push([path, init.body]); const a = answers[path]; if (a instanceof Error) throw a; return a; } };
}
const PREVIEW = { status: 200, body: { open: true, draft: false, head: HEAD, title: "Add thing", source: "factory/r1", target: "main" } };

test("readMrFacts: the preview's facts plus the CI state from ship-status, and a CI that cannot be read is unknown", async () => {
  const c = core({ "/kb/loop/merge": PREVIEW, "/kb/loop/ship-status": { status: 200, body: { results: [{ url: GH, state: "open", ci: "success", comments: [] }] } } });
  const out = await createMergeHost({ fs: projectFs([]), requestRaw: c.requestRaw }).readMrFacts(GH);
  assert.deepEqual(out, { facts: { url: GH, title: "Add thing", source: "factory/r1", target: "main", head: HEAD, ci: "success" }, open: true, draft: false });
  assert.deepEqual(c.calls[0], ["/kb/loop/merge", { url: GH, preview: true }]);
  const noCi = core({ "/kb/loop/merge": PREVIEW, "/kb/loop/ship-status": new Error("offline") });
  const out2 = await createMergeHost({ fs: projectFs([]), requestRaw: noCi.requestRaw }).readMrFacts(GH);
  assert.equal(out2.facts.ci, "unknown");
});

test("readMrFacts: a refusal from the core is the step's error text, and a malformed answer is an error, not facts", async () => {
  const refused = core({ "/kb/loop/merge": { status: 403, body: { error: { code: "REPO_NOT_ALLOWED", message: "Only repositories on your Issues board can be merged into." } } } });
  assert.deepEqual(await createMergeHost({ fs: projectFs([]), requestRaw: refused.requestRaw }).readMrFacts(GH), { error: "Only repositories on your Issues board can be merged into." });
  const odd = core({ "/kb/loop/merge": { status: 200, body: { open: true } } });
  assert.ok("error" in (await createMergeHost({ fs: projectFs([]), requestRaw: odd.requestRaw }).readMrFacts(GH)));
  const down = core({ "/kb/loop/merge": new Error("socket hang up") });
  assert.match((await createMergeHost({ fs: projectFs([]), requestRaw: down.requestRaw }).readMrFacts(GH)).error, /could not be read/i);
});

test("mergeMr sends exactly the url and the approved head, and reports the core's refusal text", async () => {
  const ok = core({ "/kb/loop/merge": { status: 200, body: { merged: true } } });
  assert.deepEqual(await createMergeHost({ fs: projectFs([]), requestRaw: ok.requestRaw }).mergeMr(GH, HEAD), { ok: true });
  assert.deepEqual(ok.calls[0], ["/kb/loop/merge", { url: GH, sha: HEAD }]);
  const moved = core({ "/kb/loop/merge": { status: 409, body: { error: { code: "HEAD_CHANGED", message: "The MR changed after you approved it; run the merge again." } } } });
  assert.deepEqual(await createMergeHost({ fs: projectFs([]), requestRaw: moved.requestRaw }).mergeMr(GH, HEAD), { ok: false, note: "The MR changed after you approved it; run the merge again." });
  const down = core({ "/kb/loop/merge": new Error("socket hang up") });
  const out = await createMergeHost({ fs: projectFs([]), requestRaw: down.requestRaw }).mergeMr(GH, HEAD);
  assert.equal(out.ok, false);
  assert.match(out.note, /may or may not have gone through/i);
});

test("isFactoryMr: one unreadable run record is skipped, and an older record can still answer yes", async () => {
  const good = projectFs([["new", null], ["old", shipOf(GH)]]);
  const fs = { list: good.list, async read(path) { if (path.includes("new")) throw new Error("disk"); return good.read(path); } };
  const host = createMergeHost({ fs, requestRaw: async () => { throw new Error("unused"); } });
  assert.equal(await host.isFactoryMr(GH), true);
});
