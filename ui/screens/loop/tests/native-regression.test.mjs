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
  // A re-ask that threw is "could not re-ask": the check could not run, so nothing is reopened for it.
  assert.deepEqual(faultPathsFromOutput(output), ["system/faults/a.md"]);
  assert.deepEqual(faultPathsFromOutput(""), []);
  assert.deepEqual(faultPathsFromOutput("system/faults/a.md: verify passed\nsystem/faults/b.md: unchanged (same meaning)"), []);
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

// Output as the stage reports it: notes then failures, one line each.
const outputOf = (r) => [...r.notes, ...r.failures].join("\n");
const twoFaults = () => ({
  "system/faults/a.md": '---\nprompt: "P"\nresponse: "R"\nstatus: fixed\nverify: "true"\n---\n',
  "system/faults/b.md": '---\nprompt: "P2"\nresponse: "R2"\nstatus: fixed\nverify: "false"\n---\n',
});
const listerOf = (files) => ({
  async list(dir) { const prefix = `${dir}/`; const names = new Map(); for (const p of Object.keys(files)) { if (!p.startsWith(prefix)) continue; names.set(p.slice(prefix.length).split("/")[0], "file"); } return { entries: [...names].map(([name, kind]) => ({ name, kind, path: `${prefix}${name}` })) }; },
  async read(p) { return { status: "ok", text: files[p], hash: "h" }; },
});

test("a sweep with one passing and one failing fault reopens only the failing one", async () => {
  const fs = listerOf(twoFaults());
  const r = await runRegression(fs, "system/faults", { async verify(f) { return { ok: f.rel.endsWith("a.md"), output: "boom" }; }, async ask() { return ""; } });
  assert.equal(r.passed, false);
  assert.deepEqual(faultPathsFromOutput(outputOf(r)), ["system/faults/b.md"]);
});

test("a verify that timed out reopens nothing, is reported as could-not-verify, and still fails the sweep", async () => {
  const fs = listerOf({ "system/faults/a.md": '---\nprompt: "P"\nresponse: "R"\nstatus: fixed\nverify: "sleep 99"\n---\n' });
  const r = await runRegression(fs, "system/faults", { async verify() { return { ok: false, output: "", timedOut: true, timeoutSecs: 30, exitCode: null }; }, async ask() { return ""; } });
  assert.equal(r.passed, false);
  assert.deepEqual(r.failures, ["system/faults/a.md: could not verify (timed out after 30 s)"]);
  assert.deepEqual(faultPathsFromOutput(outputOf(r)), []);
});

test("a thrown verify (host refused, lost connection) reopens nothing and still fails the sweep", async () => {
  const fs = listerOf({ "system/faults/a.md": '---\nprompt: "P"\nresponse: "R"\nstatus: fixed\nverify: "true"\n---\n' });
  const r = await runRegression(fs, "system/faults", { async verify() { throw new Error("needs a native host approval"); }, async ask() { return ""; } });
  assert.equal(r.passed, false);
  assert.equal(r.failures.length, 1);
  assert.match(r.failures[0], /^system\/faults\/a\.md: could not verify \(needs a native host approval\)$/);
  assert.deepEqual(faultPathsFromOutput(outputOf(r)), []);
});

test("a re-ask that throws and an unparseable judge reply reopen nothing", async () => {
  const files = { "system/faults/a.md": '---\nprompt: "P"\nresponse: "R"\nstatus: fixed\n---\n', "system/faults/b.md": '---\nprompt: "P2"\nresponse: "R2"\nstatus: fixed\n---\n' };
  const fs = listerOf(files);
  const thrown = await runRegression(fs, "system/faults", { async verify() { return { ok: true, output: "" }; }, async ask() { throw new Error("timeout"); } });
  assert.equal(thrown.passed, false);
  assert.deepEqual(faultPathsFromOutput(outputOf(thrown)), []);
  const unparsed = await runRegression(fs, "system/faults", { async verify() { return { ok: true, output: "" }; }, async ask() { return "different"; }, async judge() { return null; } });
  assert.equal(unparsed.passed, false);
  assert.match(unparsed.failures.join("\n"), /could not check/);
  assert.deepEqual(faultPathsFromOutput(outputOf(unparsed)), []);
});

test("a verify that ran with a non-zero exit code is a real regression and reopens", async () => {
  const fs = listerOf({ "system/faults/a.md": '---\nprompt: "P"\nresponse: "R"\nstatus: fixed\nverify: "false"\n---\n' });
  const r = await runRegression(fs, "system/faults", { async verify() { return { ok: false, output: "", timedOut: false, exitCode: 1 }; }, async ask() { return ""; } });
  assert.deepEqual(faultPathsFromOutput(outputOf(r)), ["system/faults/a.md"]);
});

test("verify output with an embedded `x.md:` line does not leak into the reopen list, and failure lines stay single-line", async () => {
  const fs = listerOf(twoFaults());
  const noisy = "compiling\ndocs/x.md:12: broken link\nsystem/faults/a.md: response changed\nexit 1";
  const r = await runRegression(fs, "system/faults", { async verify(f) { return { ok: f.rel.endsWith("a.md"), output: f.rel.endsWith("b.md") ? noisy : "ok" }; }, async ask() { return ""; } });
  assert.deepEqual(faultPathsFromOutput(outputOf(r)), ["system/faults/b.md"]);
  assert.ok(r.failures.every((line) => !line.includes("\n")), "each failure is one line");
  assert.match(r.failures[0], /broken link/, "the excerpt is kept, human-readable");
});

test("faultPathsFromOutput ignores passing lines and unrelated .md mentions", () => {
  const out = ["system/faults/a.md: verify passed", "system/faults/b.md: unchanged", "system/faults/c.md: verify failed — x", "docs/y.md:3: note"].join("\n");
  assert.deepEqual(faultPathsFromOutput(out), ["system/faults/c.md"]);
});

test("a cancelled verify stops the sweep at once and is reported as cancelled, not failed", async () => {
  const fs = listerOf(twoFaults());
  const asked = [];
  const r = await runRegression(fs, "system/faults", { async verify(f) { asked.push(f.rel); return { ok: false, output: "", cancelled: true }; }, async ask() { return ""; } });
  assert.equal(r.cancelled, true);
  assert.equal(r.passed, false);
  assert.deepEqual(asked, ["system/faults/a.md"], "no further fault is checked after a cancel");
  assert.deepEqual(faultPathsFromOutput(outputOf(r)), [], "a cancel reopens nothing");
});

test("a cancel flag raised between faults stops the sweep", async () => {
  const fs = listerOf(twoFaults());
  const asked = [];
  let cancelled = false;
  const r = await runRegression(fs, "system/faults", { cancelled: () => cancelled, async verify(f) { asked.push(f.rel); cancelled = true; return { ok: true, output: "" }; }, async ask() { return ""; } });
  assert.equal(r.cancelled, true);
  assert.deepEqual(asked, ["system/faults/a.md"]);
});

test("faultsRootsFor adds the work tree's faults folder only for a code/<repo> work tree, deduped", async () => {
  const { faultsRootsFor } = await import("../native/regression.ts");
  assert.deepEqual(faultsRootsFor(""), ["system/faults"]);
  assert.deepEqual(faultsRootsFor("code/app"), ["system/faults", "code/app/system/faults"]);
});

test("runRegression reads every fault root, keeps project-relative rels, and dedupes by rel", async () => {
  const files = {
    "system/faults/a.md": '---\nprompt: "P"\nresponse: "R"\nstatus: fixed\nverify: "true"\n---\n',
    "code/app/system/faults/b.md": '---\nprompt: "P"\nresponse: "R"\nstatus: fixed\nverify: "true"\n---\n',
  };
  const fs = {
    async list(dir) {
      const prefix = `${dir}/`;
      const names = new Map();
      for (const p of Object.keys(files)) { if (p.startsWith(prefix)) names.set(p.slice(prefix.length), "file"); }
      if (names.size === 0) throw new Error("not found");
      return { entries: [...names].map(([name, kind]) => ({ name, kind, path: `${prefix}${name}` })) };
    },
    async read(p) { return { status: "ok", text: files[p] }; },
  };
  const seen = [];
  const deps = { async verify(f) { seen.push(f.rel); return { ok: true, output: "" }; }, async ask() { return ""; } };
  const r = await runRegression(fs, ["system/faults", "code/app/system/faults", "system/faults"], deps);
  assert.equal(r.passed, true);
  assert.equal(r.checked, 2);
  assert.deepEqual(seen.sort(), ["code/app/system/faults/b.md", "system/faults/a.md"]);
});
