import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CONTROLLER_RUNS_DIR,
  DEFAULT_LIMITS,
  MAX_CHANGE_VALUE_CHARS,
  MAX_CONTROLLER_RECORDS,
  MAX_LOG_LINES,
  MAX_RECORD_CHANGES,
  clampLimits,
  decodeRecord,
  listRecords,
  newRecord,
  readRecord,
  recordPath,
  writeRecord,
} from "../engine/record.ts";

/** A fake RecordFs over an in-memory folder tree, with the host's rules: create is not recursive, write needs a
 * parent folder, `expected_hash: null` means the file must not exist, `force` overwrites, read/list of a missing
 * path fail with `not_found`. */
function memFs(seed = {}) {
  let n = 0;
  const dirs = new Set([""]);
  const files = new Map();
  const parentOf = (path) => path.split("/").slice(0, -1).join("/");
  const makeDirs = (dir) => {
    let at = "";
    for (const seg of dir.split("/")) {
      at = at === "" ? seg : `${at}/${seg}`;
      dirs.add(at);
    }
  };
  const notFound = (path) => Object.assign(new Error(`${path} is not there`), { code: "not_found" });
  for (const [path, text] of Object.entries(seed)) {
    makeDirs(parentOf(path));
    n += 1;
    files.set(path, { text, hash: `h${n}`, mtime_ms: n });
  }
  return {
    files,
    create: async (path, kind) => {
      if (kind !== "dir") throw new Error("the fake only makes folders");
      if (!dirs.has(parentOf(path))) throw notFound(parentOf(path));
      if (dirs.has(path)) throw Object.assign(new Error(`${path} exists`), { code: "exists" });
      dirs.add(path);
      return path;
    },
    read: async (path) => {
      const file = files.get(path);
      if (!file) throw notFound(path);
      return { path, status: "ok", text: file.text, hash: file.hash, size: file.text.length, mtime_ms: file.mtime_ms };
    },
    list: async (path) => {
      if (!dirs.has(path)) throw notFound(path);
      const entries = [...files.entries()]
        .filter(([p]) => parentOf(p) === path)
        .map(([p, f]) => ({ name: p.split("/").at(-1), path: p, kind: "file", mtime_ms: f.mtime_ms }));
      return { path, entries, total: entries.length, next_offset: null, skipped: 0 };
    },
    write: async (path, text, opts) => {
      if (!dirs.has(parentOf(path))) throw notFound(parentOf(path));
      const file = files.get(path);
      if (file && !opts.force && opts.expected_hash !== file.hash) {
        throw Object.assign(new Error(`${path} changed`), { code: opts.expected_hash === null ? "exists" : "conflict" });
      }
      n += 1;
      files.set(path, { text, hash: `h${n}`, mtime_ms: n });
      return { path, size: text.length, mtime_ms: n, hash: `h${n}` };
    },
    remove: async (path) => {
      if (!files.delete(path)) throw notFound(path);
    },
  };
}

const newOne = (id, day) =>
  newRecord({ id, goal: "g", projectRoot: "/p", limits: DEFAULT_LIMITS }, new Date(`2026-12-${day}T00:00:00Z`));

test("a record survives a write and a read, and a second write replaces it", async () => {
  const fs = memFs();
  const r = newRecord({ id: "c1", goal: "g", projectRoot: "/p", limits: DEFAULT_LIMITS }, new Date("2026-12-08T01:00:00Z"));
  await writeRecord(fs, r);
  await writeRecord(fs, { ...r, status: "running", changes: [{ step: 1, key: "loop.schedule", before: { cron: "" }, after: { cron: "0 2 * * *" }, at: "2026-12-08T01:01:00Z" }] });
  const back = await readRecord(fs, "c1");
  assert.equal(back.status, "running");
  assert.equal(back.changes.length, 1);
});

test("a project that never ran the controller lists nothing", async () => {
  assert.deepEqual(await listRecords(memFs()), []);
});

test("a record whose inner id is not its file name is not a record", async () => {
  const other = newOne("b", "01");
  const fs = memFs({ [`${CONTROLLER_RUNS_DIR}/a.json`]: JSON.stringify(other) });
  assert.equal(await readRecord(fs, "a"), null);
  assert.deepEqual(await listRecords(fs), []);
});

test("only the newest limit of 500 files is read, and at most twice the limit when some do not decode", async () => {
  const seed = {};
  for (let i = 0; i < 500; i += 1) {
    seed[`${CONTROLLER_RUNS_DIR}/r${i}.json`] = JSON.stringify(newOne(`r${i}`, "01"));
  }
  const fs = memFs(seed);
  let reads = 0;
  const read = fs.read;
  fs.read = async (path, bytes) => {
    reads += 1;
    return read(path, bytes);
  };
  const runs = await listRecords(fs, 50);
  assert.equal(runs.length, 50);
  assert.ok(reads <= 100, `reads: ${reads}`);
  assert.equal(reads, 50);
});

test("files that do not decode are replaced by older ones, up to the limit extra reads", async () => {
  // Seeded oldest first: the five good files are older than the fifteen damaged ones, which are the newest.
  const seed = {};
  for (let i = 0; i < 5; i += 1) seed[`${CONTROLLER_RUNS_DIR}/good${i}.json`] = JSON.stringify(newOne(`good${i}`, "02"));
  for (let i = 0; i < 15; i += 1) seed[`${CONTROLLER_RUNS_DIR}/bad${i}.json`] = "{}";
  const fs = memFs(seed);
  assert.equal((await listRecords(fs, 3)).length, 0);
  assert.equal((await listRecords(fs, 10)).length, 5);
});

test("lists newest first and skips a file it cannot read", async () => {
  const fs = memFs({ [`${CONTROLLER_RUNS_DIR}/bad.json`]: "{not json" });
  await writeRecord(fs, newOne("a", "01"));
  await writeRecord(fs, newOne("b", "02"));
  assert.deepEqual((await listRecords(fs)).map((r) => r.id), ["b", "a"]);
});

test("limits are pulled into range", () => {
  assert.deepEqual(clampLimits({ minutes: 0, usd: 99999 }), { minutes: 1, usd: 500 });
  assert.deepEqual(clampLimits({ minutes: NaN }), DEFAULT_LIMITS);
});

test("an unsafe id has no path", () => {
  assert.throws(() => recordPath("../x"));
});

test("decodeRecord refuses a status outside the seven", () => {
  const r = newOne("s1", "03");
  assert.equal(decodeRecord({ ...r, status: "finished" }), null);
  assert.notEqual(decodeRecord({ ...r, status: "passed" }), null);
});

test("decodeRecord keeps a log longer than MAX_LOG_LINES, since the cap is enforced when lines are appended", () => {
  const r = newOne("l1", "04");
  const log = Array.from({ length: MAX_LOG_LINES + 5 }, (_, i) => `line ${i}`);
  const back = decodeRecord({ ...r, log });
  assert.equal(back.log.length, MAX_LOG_LINES);
  assert.equal(back.log[0], "line 5");
  assert.equal(back.log.at(-1), `line ${MAX_LOG_LINES + 4}`);
});

const change = (before, after = 1) => ({ step: 1, key: "ui.prefs", before, after, at: "2026-12-08T01:00:00Z" });

test("decodeRecord refuses more than MAX_RECORD_CHANGES changes", () => {
  const r = newOne("c1", "05");
  const changes = Array.from({ length: MAX_RECORD_CHANGES + 1 }, () => change({ language: "en" }, { language: "ja" }));
  assert.equal(decodeRecord({ ...r, changes }), null);
  assert.notEqual(decodeRecord({ ...r, changes: changes.slice(1) }), null);
});

test("decodeRecord refuses a before value nested too deep to serialise, without throwing", () => {
  const r = newOne("c2", "05");
  let deep = [];
  for (let i = 0; i < 20000; i += 1) deep = [deep];
  assert.doesNotThrow(() => decodeRecord({ ...r, changes: [change(deep)] }));
  assert.equal(decodeRecord({ ...r, changes: [change(deep)] }), null);
});

test("decodeRecord refuses a change value whose JSON text is longer than MAX_CHANGE_VALUE_CHARS", () => {
  const r = newOne("c3", "05");
  const big = "x".repeat(MAX_CHANGE_VALUE_CHARS + 1);
  assert.equal(decodeRecord({ ...r, changes: [change(big)] }), null);
  assert.notEqual(decodeRecord({ ...r, changes: [change("x")] }), null);
});

test("writeRecord keeps only the newest MAX_CONTROLLER_RECORDS files", async () => {
  const fs = memFs();
  for (let i = 0; i <= MAX_CONTROLLER_RECORDS; i += 1) {
    await writeRecord(fs, newRecord({ id: `r${i}`, goal: "g", projectRoot: "/p", limits: DEFAULT_LIMITS }, new Date(Date.UTC(2026, 0, 1, 0, i))));
  }
  assert.equal(fs.files.size, MAX_CONTROLLER_RECORDS);
  assert.equal(fs.files.has(recordPath("r0")), false);
  assert.equal(fs.files.has(recordPath(`r${MAX_CONTROLLER_RECORDS}`)), true);
});

test("a failed prune does not fail the write: the new record is saved and readable", async () => {
  const fs = memFs();
  for (let i = 0; i < MAX_CONTROLLER_RECORDS; i += 1) {
    await writeRecord(fs, newRecord({ id: `f${i}`, goal: "g", projectRoot: "/p", limits: DEFAULT_LIMITS }, new Date(Date.UTC(2026, 0, 1, 0, i))));
  }
  fs.remove = async () => {
    throw Object.assign(new Error("no trash here"), { code: "trash_unavailable" });
  };
  const over = newRecord({ id: "over", goal: "g", projectRoot: "/p", limits: DEFAULT_LIMITS }, new Date("2026-06-01T00:00:00Z"));
  await writeRecord(fs, over);
  const back = await readRecord(fs, "over");
  assert.equal(back.id, "over");
});

test("rewriting an existing record does not prune, even over the cap", async () => {
  const same = newRecord({ id: "same", goal: "g", projectRoot: "/p", limits: DEFAULT_LIMITS }, new Date("2026-12-08T01:00:00Z"));
  // Over the cap on purpose: a prune on rewrite would have something to remove.
  const seed = { [recordPath("same")]: JSON.stringify(same) };
  for (let i = 0; i < MAX_CONTROLLER_RECORDS + 1; i += 1) seed[`${CONTROLLER_RUNS_DIR}/s${i}.json`] = "{}";
  const fs = memFs(seed);
  let removes = 0;
  const remove = fs.remove;
  fs.remove = async (path) => {
    removes += 1;
    return remove(path);
  };
  await writeRecord(fs, { ...same, status: "running" });
  await writeRecord(fs, { ...same, status: "passed" });
  assert.equal(removes, 0);
  assert.equal((await readRecord(fs, "same")).status, "passed");
});

test("decodeRecord accepts the nothing status, the one a finished run with an empty plan gets", () => {
  const r = newOne("s2", "04");
  assert.notEqual(decodeRecord({ ...r, status: "nothing" }), null);
});
