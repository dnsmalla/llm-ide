import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CONTROLLER_RUNS_DIR,
  DEFAULT_LIMITS,
  MAX_CONTROLLER_RECORDS,
  MAX_LOG_LINES,
  clampLimits,
  decodeRecord,
  listRecords,
  newRecord,
  readRecord,
  recordPath,
  writeRecord,
} from "../native/controller/record.ts";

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
  assert.equal(back.log.length, MAX_LOG_LINES + 5);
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
