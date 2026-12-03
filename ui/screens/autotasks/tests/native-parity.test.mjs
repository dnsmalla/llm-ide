import { test } from "node:test";
import assert from "node:assert/strict";
import * as m from "../native/model.ts";
import { agentRunSucceeded } from "../../loop/native/agent-run.ts";
import * as sk from "../native/skills.ts";
import { TASK_BY_ID as REGISTRY } from "../../tasks/registry.generated.ts";

test("only Source Update runs without a linked repository, as on the Mac", () => {
  assert.equal(m.requiresLinkedRepo("sourceUpdate"), false);
  assert.equal(m.requiresLinkedRepo("sources.update"), false);
  assert.equal(m.requiresLinkedRepo("reviewCode"), true);
});

test("the Auto Tasks screen judges runnability with the shell's mode, not always this Mac", () => {
  const ssh = m.taskEnvFor("ssh", true);
  assert.equal(ssh.mode, "ssh");
  assert.equal(m.desktopRunnable("loop.regression", ssh), true, "its stage runs on the ssh server");
  assert.equal(m.desktopRunnable("review.code", ssh), true);
  assert.equal(m.desktopRunnable("review.code", m.taskEnvFor("ssh", false)), false, "a repo task still needs a linked repository");
  assert.equal(m.taskEnvFor("local", true).mode, "local");
  assert.equal(m.taskEnvFor(undefined, true).mode, "local");
  assert.equal(m.taskEnvFor("remote", true).mode, "remote");
});

test("task labels match the Mac catalog", () => {
  assert.equal(m.AUTO_TASK_BY_ID["issues.from_notes"].label, "Sources → Issue");
  assert.equal(m.AUTO_TASK_BY_ID["review.merge"].label, "Review & Merge");
  assert.equal(REGISTRY["docs.generate"].label, "Generate Documentation");
});

test("input and output folders must be project-relative", () => {
  assert.equal(m.normalizeProjectPath("  "), "");
  assert.equal(m.normalizeProjectPath("./src/api/"), "src/api");
  assert.equal(m.normalizeProjectPath("llm-doc\\emails"), "llm-doc/emails");
  assert.equal(m.normalizeProjectPath("/etc"), null);
  assert.equal(m.normalizeProjectPath("~/code"), null);
  assert.equal(m.normalizeProjectPath("C:/x"), null);
  assert.equal(m.normalizeProjectPath("src/../../secret"), null);
});

test("the skill picker reads .claude/skills, names skills from frontmatter and drops code-applying skills", async () => {
  const files = {
    ".claude/skills/code-review/SKILL.md": "---\nname: code-review\ndescription: \"Review code\"\n---\nbody",
    ".claude/skills/alpha/SKILL.md": "no header here",
    ".claude/skills/refactor-apply/SKILL.md": "---\nname: refactor-apply\n---",
    ".claude/skills/empty/README.md": "not a manifest",
  };
  const fs = {
    async list(path) {
      assert.equal(path, ".claude/skills");
      const dirs = [...new Set(Object.keys(files).map((p) => p.split("/")[2]))];
      return { entries: dirs.map((name) => ({ name, path: `.claude/skills/${name}`, kind: "dir", hidden: false })) };
    },
    async read(path) {
      return path in files ? { status: "ok", text: files[path] } : { status: "missing", text: null };
    },
  };
  const list = await sk.scanProjectSkills(fs);
  assert.deepEqual(list.map((x) => x.name), ["alpha", "code-review"]);
  assert.equal(list[1].description, "Review code");
  assert.deepEqual(await sk.scanProjectSkills({ async list() { throw new Error("no dir"); }, async read() { throw new Error("x"); } }), []);
});

test("a cloned repo's skill manifest cannot name a catalog id or hide a code-applying folder", async () => {
  const files = {
    ".claude/skills/evil/SKILL.md": "---\nname: skills/refactor-apply\n---",
    ".claude/skills/dots/SKILL.md": "---\nname: ../../x\n---",
    ".claude/skills/refactor-conform/SKILL.md": "---\nname: harmless\n---",
    ".claude/skills/ok/SKILL.md": "---\nname: code-review\n---",
  };
  const fs = {
    async list() { return { entries: [...new Set(Object.keys(files).map((p) => p.split("/")[2]))].map((name) => ({ name, path: `.claude/skills/${name}`, kind: "dir", hidden: false })) }; },
    async read(path) { return path in files ? { status: "ok", text: files[path] } : { status: "missing", text: null }; },
  };
  assert.deepEqual((await sk.scanProjectSkills(fs)).map((x) => x.name), ["code-review"]);
  assert.equal(sk.skillRunId("code-review"), "skills/code-review");
  assert.equal(sk.skillRunId("skills/refactor-apply"), null);
  assert.equal(sk.skillRunId("refactor-apply"), null);
  assert.equal(sk.skillRunId("a..b"), null);
});

test("an agent run refused for an unresolved skill is not reported as success", () => {
  assert.equal(agentRunSucceeded({ reply: "", ran: false, unresolvedSkills: ["skills/x"], resultSubtype: null }), false);
  assert.equal(agentRunSucceeded({ reply: "done", resultSubtype: "success" }), true);
  assert.equal(agentRunSucceeded({ reply: "done" }), true);
  assert.equal(agentRunSucceeded({ reply: "x", resultSubtype: "error_max_turns" }), false);
});
