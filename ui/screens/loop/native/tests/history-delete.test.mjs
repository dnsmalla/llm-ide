// deleteRunHistory: Done/Discard removes a closed run's journal line, its record and its archived summary. Tested with an
// in-memory fs that mirrors the host's error codes (not_found, conflict, exists) and a remove that moves to nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { deleteRunHistory, runRecordPath } from "../history.ts";

// Mid-month, so the local month is the same in every time zone.
const ENTRY = { id: "run-b", startedAt: "2026-11-15T12:00:00Z" };
const MONTH_INDEX = "system/loop-runs/index-2026-11.jsonl";
const LEGACY_INDEX = "system/loop-runs/index.jsonl";
const RECORD = runRecordPath(ENTRY.id, ENTRY.startedAt);
const line = (id) => JSON.stringify({ id, startedAt: "2026-11-15T12:00:00Z", loopId: "L", loopName: "Loop" });

function memFs(initial = {}) {
  const files = new Map(Object.entries(initial));
  const hashes = new Map();
  let seq = 0;
  for (const p of files.keys()) hashes.set(p, `h${seq++}`);
  const fail = (code) => Object.assign(new Error(code), { code });
  const fs = {
    files,
    removed: [],
    failRemove: new Set(),
    /** Runs once before the next write (a concurrent writer), then clears itself. */
    beforeWrite: null,
    async read(path) {
      if (!files.has(path)) throw fail("not_found");
      return { path, status: "ok", text: files.get(path), hash: hashes.get(path), size: files.get(path).length };
    },
    async write(path, text, opts) {
      const hook = fs.beforeWrite;
      fs.beforeWrite = null;
      if (hook) hook();
      const current = hashes.get(path) ?? null;
      if (opts.expected_hash === null && current !== null) throw fail("exists");
      if (opts.expected_hash !== null && opts.expected_hash !== current) throw fail("conflict");
      files.set(path, text);
      hashes.set(path, `h${seq++}`);
      return { path, size: text.length, mtime_ms: 0, hash: hashes.get(path) };
    },
    /** Another writer replaces a file (a new hash), as the host would. */
    put(path, text) {
      files.set(path, text);
      hashes.set(path, `h${seq++}`);
    },
    async remove(path) {
      if (fs.failRemove.has(path)) throw fail("denied");
      const hits = [...files.keys()].filter((p) => p === path || p.startsWith(`${path}/`));
      if (hits.length === 0) throw fail("not_found");
      for (const p of hits) files.delete(p);
      fs.removed.push(path);
    },
  };
  return fs;
}

const SUMMARY_FOLDER = "llm-doc/loop/runs/2026/11/run-b";
const SUMMARY = `${SUMMARY_FOLDER}/run.md`;

test("removes only this run's line from the month index, keeps every other line byte for byte", async () => {
  const kept = `${line("run-a")}\n${line("run-c")}\n`;
  const fs = memFs({ [MONTH_INDEX]: `${line("run-a")}\n${line("run-b")}\n${line("run-c")}\n`, [RECORD]: "{}", [`${SUMMARY_FOLDER}/run.md`]: "# run", [`${SUMMARY_FOLDER}/log.txt`]: "x" });
  const out = await deleteRunHistory(fs, ENTRY, { summaryPath: SUMMARY });
  assert.equal(fs.files.get(MONTH_INDEX), kept);
  assert.deepEqual(out.failed, []);
  assert.ok(out.removed.includes(MONTH_INDEX) && out.removed.includes(RECORD) && out.removed.includes(SUMMARY_FOLDER));
  assert.equal(fs.files.has(RECORD), false);
  assert.equal(fs.files.has(`${SUMMARY_FOLDER}/log.txt`), false, "the whole archive folder goes");
});

test("a Regression run's report folder is removable like a normal run archive", async () => {
  const folder = "llm-doc/regression/2026/11/run-b";
  const fs = memFs({ [`${folder}/run.md`]: "# regression", [`${folder}/README.md`]: "x" });
  const out = await deleteRunHistory(fs, ENTRY, { summaryPath: `${folder}/run.md` });
  assert.deepEqual(out.failed, []);
  assert.ok(out.removed.includes(folder));
  assert.equal(fs.files.has(`${folder}/run.md`), false);
});

test("an index left with no lines is written empty, not as a lone newline", async () => {
  const fs = memFs({ [MONTH_INDEX]: `${line("run-b")}\n` });
  await deleteRunHistory(fs, ENTRY, null);
  assert.equal(fs.files.get(MONTH_INDEX), "");
});

test("falls back to the legacy index.jsonl when the month's index has no line for the run", async () => {
  const fs = memFs({ [MONTH_INDEX]: `${line("run-a")}\n`, [LEGACY_INDEX]: `${line("run-old")}\n${line("run-b")}\n` });
  const out = await deleteRunHistory(fs, ENTRY, null);
  assert.equal(fs.files.get(LEGACY_INDEX), `${line("run-old")}\n`);
  assert.equal(fs.files.get(MONTH_INDEX), `${line("run-a")}\n`, "the month's index is untouched");
  assert.ok(out.removed.includes(LEGACY_INDEX));
});

test("re-reads and retries when another writer changed the index in between (conflict)", async () => {
  const fs = memFs({ [MONTH_INDEX]: `${line("run-b")}\n` });
  fs.beforeWrite = () => fs.put(MONTH_INDEX, `${line("run-b")}\n${line("run-new")}\n`);
  const out = await deleteRunHistory(fs, ENTRY, null);
  assert.equal(fs.files.get(MONTH_INDEX), `${line("run-new")}\n`);
  assert.deepEqual(out.failed, []);
});

test("refuses a summaryPath outside the allowed patterns; the folders stay", async () => {
  const bad = ["../x/run.md", "/abs/run.md", "llm-doc/other/run.md", "llm-doc/loop/runs/2026/11/../run.md", "llm-doc/loop/runs/2026/11/./run.md", "llm-doc/loop/runs/2026/11/run-b/extra/run.md"];
  for (const summaryPath of bad) {
    const fs = memFs({ "llm-doc/other/run.md": "keep", "llm-doc/loop/runs/2026/11/run-b/run.md": "keep" });
    const out = await deleteRunHistory(fs, ENTRY, { summaryPath });
    assert.deepEqual(fs.removed.filter((p) => p.startsWith("llm-doc")), [], summaryPath);
    assert.equal(out.removed.some((p) => p.startsWith("llm-doc")), false, summaryPath);
  }
});

test("an old single-note summary is removed as one file", async () => {
  const note = "llm-doc/loop/2026/11/run-b-note.md";
  const fs = memFs({ [note]: "# note" });
  const out = await deleteRunHistory(fs, ENTRY, { summaryPath: note });
  assert.equal(fs.files.has(note), false);
  assert.deepEqual(out.removed, [note]);
});

test("a missing index, record or archive is not a failure", async () => {
  const out = await deleteRunHistory(memFs({}), ENTRY, { summaryPath: SUMMARY });
  assert.deepEqual(out, { removed: [], failed: [] });
});

test("one failing remove is reported in failed (paths only) and the rest still run", async () => {
  const fs = memFs({ [MONTH_INDEX]: `${line("run-b")}\n`, [RECORD]: "secret body", [`${SUMMARY_FOLDER}/run.md`]: "# run" });
  fs.failRemove.add(RECORD);
  const out = await deleteRunHistory(fs, ENTRY, { summaryPath: SUMMARY });
  assert.deepEqual(out.failed, [RECORD]);
  assert.equal(fs.files.has(SUMMARY), false, "the archive is still removed");
  assert.equal(JSON.stringify(out).includes("secret body"), false, "no file content in the report");
});

test("an id that is not a plain name, or a start time that is not a date, touches nothing and reports the id", async () => {
  const kept = `${line("run-b")}\n`;
  for (const id of ["../../src/foo", "a/b", ".", "..", "", "run b"]) {
    const fs = memFs({ [MONTH_INDEX]: kept, [RECORD]: "{}" });
    const out = await deleteRunHistory(fs, { id, startedAt: ENTRY.startedAt }, { summaryPath: SUMMARY });
    assert.deepEqual(out, { removed: [], failed: [id] }, JSON.stringify(id));
    assert.deepEqual(fs.removed, [], JSON.stringify(id));
    assert.equal(fs.files.get(MONTH_INDEX), kept, JSON.stringify(id));
  }
  const fs = memFs({ [MONTH_INDEX]: kept, [RECORD]: "{}" });
  const out = await deleteRunHistory(fs, { id: "run-b", startedAt: "not a date" }, null);
  assert.deepEqual(out, { removed: [], failed: ["run-b"] });
  assert.equal(fs.files.get(MONTH_INDEX), kept);
  assert.deepEqual(fs.removed, []);
});
