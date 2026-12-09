// Central Skills resolution order: a source checkout's .skills, else the user's live clones, and the copy a bundled
// core ships only as the last fallback (it has no .git, so it can never be updated).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveCentralSkillsRepoFrom } from '../core/skills-repo.mjs';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kit-resolve-')));
const kit = (dir, { git = false } = {}) => {
  fs.mkdirSync(path.join(dir, 'agent-tools'), { recursive: true });
  if (git) fs.writeFileSync(path.join(dir, '.git'), 'gitdir: x\n');
  return dir;
};

test('a bundled core with no clone anywhere uses its bundled kit (fresh machine, SSH server)', () => {
  const root = path.join(tmp, 'a', 'root');
  kit(path.join(root, '.skills'));
  assert.equal(resolveCentralSkillsRepoFrom({ repoRoot: root, home: path.join(tmp, 'a', 'home') }), path.join(root, '.skills'));
});

test("a bundled core prefers the user's live ~/skills clone over its frozen bundled copy", () => {
  const root = path.join(tmp, 'b', 'root');
  const home = path.join(tmp, 'b', 'home');
  kit(path.join(root, '.skills'));
  kit(path.join(home, 'skills'), { git: true });
  assert.equal(resolveCentralSkillsRepoFrom({ repoRoot: root, home }), path.join(home, 'skills'));
});

test("a source checkout's .skills submodule still wins over ~/skills, and SKILLS_REPO over both", () => {
  const root = path.join(tmp, 'c', 'root');
  const home = path.join(tmp, 'c', 'home');
  kit(path.join(root, '.skills'), { git: true });
  kit(path.join(home, 'skills'));
  assert.equal(resolveCentralSkillsRepoFrom({ repoRoot: root, home }), path.join(root, '.skills'));
  const env = kit(path.join(tmp, 'c', 'env-kit'));
  assert.equal(resolveCentralSkillsRepoFrom({ repoRoot: root, home, skillsRepo: env }), env);
});

test('nothing anywhere resolves to null', () => {
  assert.equal(resolveCentralSkillsRepoFrom({ repoRoot: path.join(tmp, 'd'), home: path.join(tmp, 'd', 'home') }), null);
});

test('cleanup', () => { fs.rmSync(tmp, { recursive: true, force: true }); });
