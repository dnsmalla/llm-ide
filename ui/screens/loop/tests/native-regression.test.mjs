import { test } from "node:test";
import assert from "node:assert/strict";
import { faultPathsFromOutput, parseFault, reopenFault, runRegression } from "../native/regression.ts";

test("fault frontmatter parses fixed reports and ignores other statuses", () => {
  const f = parseFault('---\nprompt: "Why?"\nresponse: "Because."\nstatus: fixed\nverify: "npm test"\n---\nnotes\n');
  assert.deepEqual(f, { prompt: "Why?", response: "Because.", verify: "npm test" });
  assert.equal(parseFault('---\nprompt: "Why?"\nresponse: "Because."\nstatus: open\n---\n'), null);
});

test("regression prefers verify commands and re-asks legacy faults", async () => {
  const files = {
    "system/faults/a.md": '---\nprompt: "P"\nresponse: "R"\nstatus: fixed\nverify: "npm test"\n---\n',
    "system/faults/b.md": '---\nprompt: "P2"\nresponse: "R2"\nstatus: fixed\n---\n',
  };
  const fs = {
    async list(dir) { const prefix = dir === "." ? "" : `${dir}/`; const names = new Map(); for (const p of Object.keys(files)) { if (!p.startsWith(prefix)) continue; const rest = p.slice(prefix.length); const seg = rest.split("/")[0]; names.set(seg, rest.includes("/") ? "dir" : "file"); } return { entries: [...names].map(([name, kind]) => ({ name, kind, path: `${prefix}${name}` })) }; },
    async read(p) { return { status: "ok", text: files[p] }; },
  };
  const r = await runRegression(fs, "system/faults", { async verify() { return { ok: true, output: "" }; }, async ask() { return "R2"; } });
  assert.equal(r.checked, 2);
  assert.equal(r.passed, true);
  const semantic = await runRegression(fs, "system/faults", { async verify() { return { ok: true, output: "" }; }, async ask() { return "different words"; }, async judge() { return true; } });
  assert.equal(semantic.passed, true);
  const bad = await runRegression(fs, "system/faults", { async verify() { return { ok: false, output: "fail" }; }, async ask() { return "different"; }, async judge() { return false; } });
  assert.equal(bad.passed, false);
  assert.equal(bad.failures.length, 2);
});

test("reopenFault changes only the fixed status and preserves notes", async () => {
  const files = { "system/faults/f.md": "---\nprompt: \"P\"\nresponse: \"R\"\nstatus: fixed\n---\nnotes stay\n" };
  const fs = { async read(p) { return { status: "ok", text: files[p] }; }, async write(p, text) { files[p] = text; } };
  assert.equal(await reopenFault(fs, "system/faults/f.md"), true);
  assert.match(files["system/faults/f.md"], /status: open/);
  assert.match(files["system/faults/f.md"], /notes stay/);
  assert.equal(await reopenFault(fs, "system/faults/f.md"), false);
});

test("a failed sweep's fault paths are read from its output, one per fault", () => {
  const output = ["system/faults/a.md: verify failed — boom", "system/faults/a.md: response changed", "system/faults/b.md: could not re-ask (timeout)", "all good"].join("\n");
  assert.deepEqual(faultPathsFromOutput(output), ["system/faults/a.md", "system/faults/b.md"]);
  assert.deepEqual(faultPathsFromOutput(""), []);
});

// The host's hash is the file's text length here; a write whose expected_hash is not the current one is a conflict.
const hashOf = (t) => `h${t.length}`;
const faultFs = (files, { editAfterRead = null } = {}) => ({
  async read(path) {
    if (!(path in files)) throw Object.assign(new Error("not found"), { code: "not_found" });
    const r = { status: "ok", text: files[path], hash: hashOf(files[path]) };
    if (editAfterRead) files[path] += editAfterRead;
    return r;
  },
  async write(path, text, opts) {
    if (opts.expected_hash !== hashOf(files[path])) throw Object.assign(new Error("the file changed on disk since it was opened"), { code: "conflict" });
    files[path] = text;
  },
});

test("F1: reopening a fixed fault writes over the version it read, with that read's hash", async () => {
  const original = '---\nprompt: "Why?"\nresponse: "Because."\nstatus: fixed\n---\nnotes\n';
  const files = { "system/faults/a.md": original };
  assert.equal(await reopenFault(faultFs(files), "system/faults/a.md"), true);
  assert.match(files["system/faults/a.md"], /^status: open$/m);
  assert.match(files["system/faults/a.md"], /notes/);
  assert.equal(await reopenFault(faultFs(files), "system/faults/a.md"), false, "an open fault is not reopened again");
});

test("F1: a fault edited between the read and the write is not clobbered", async () => {
  const files = { "system/faults/a.md": '---\nprompt: "Why?"\nresponse: "Because."\nstatus: fixed\n---\nnotes\n' };
  assert.equal(await reopenFault(faultFs(files, { editAfterRead: "a colleague's note\n" }), "system/faults/a.md"), false);
  assert.match(files["system/faults/a.md"], /status: fixed/);
  assert.match(files["system/faults/a.md"], /a colleague's note/);
});

test("regression checks from the self-improvement folder run every sweep and are never reopened", async () => {
  const { REGRESSIONS_DIR, parseCheck } = await import("../native/regression.ts");
  assert.deepEqual(parseCheck('---\ntitle: "Login works"\nverify: "npm test -- login"\n---\nwhy\n'), { prompt: "Login works", response: "", verify: "npm test -- login" });
  assert.equal(parseCheck('---\ntitle: "No command"\n---\n'), null);
  const files = {
    "system/faults/a.md": '---\nprompt: "P"\nresponse: "R"\nstatus: fixed\nverify: "npm test"\n---\n',
    [`${REGRESSIONS_DIR}/login.md`]: '---\ntitle: "Login works"\nverify: "npm test -- login"\n---\n',
  };
  const fs = {
    async list(dir) { const prefix = `${dir}/`; const names = new Map(); for (const p of Object.keys(files)) { if (!p.startsWith(prefix)) continue; const rest = p.slice(prefix.length); names.set(rest.split("/")[0], rest.includes("/") ? "dir" : "file"); } if (names.size === 0) throw new Error("not_found"); return { entries: [...names].map(([name, kind]) => ({ name, kind, path: `${prefix}${name}` })) }; },
    async read(p) { return { status: "ok", text: files[p], hash: "h" }; },
    async write() { throw new Error("must not write"); },
  };
  const seen = [];
  const r = await runRegression(fs, "system/faults", { async verify(f) { seen.push(f.rel); return { ok: !f.rel.includes("login"), output: "boom" }; }, async ask() { return ""; } }, REGRESSIONS_DIR);
  assert.deepEqual(seen, ["system/faults/a.md", `${REGRESSIONS_DIR}/login.md`]);
  assert.equal(r.passed, false);
  const failed = faultPathsFromOutput(r.failures.join("\n"));
  assert.deepEqual(failed, [`${REGRESSIONS_DIR}/login.md`]);
  assert.equal(await reopenFault(fs, failed[0]), false, "a check has no status, so it stays active");
  files[`${REGRESSIONS_DIR}/odd.md`] = '---\nstatus: fixed\nverify: "x"\n---\n';
  assert.equal(await reopenFault(fs, `${REGRESSIONS_DIR}/odd.md`), false, "even one that says status: fixed");
  const refused = await runRegression(fs, "system/faults", { async verify() { throw new Error("needs a native host approval"); }, async ask() { return ""; } }, REGRESSIONS_DIR);
  assert.equal(refused.passed, false);
  assert.ok(refused.failures.every((f) => /needs a native host approval/.test(f)), "a refused check is one failure, not a crashed step");
});
