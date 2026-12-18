// delete-file / move-file for the Factory's Implement step: what they do, and everything they must refuse. The same
// cases run through both Loop engines' own confinement rule (loopToolRefusal) and the shared runner.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY = 'b'.repeat(48);
process.env.NODE_ENV = 'test';
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'loop-file-ops-')));
process.env.LLMIDE_DB_PATH = path.join(tmp, 'test.db');
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { LOOP_DELETE_TOOL: DEL, LOOP_MOVE_TOOL: MOVE, fileOpsAllowed, runFileOp } = await import('../llm_agent/turn/loop-file-ops.mjs');
const { loopToolRefusal, headlessSystemAppend } = await import('../llm_agent/turn/loop-tools.mjs');
const { runLoopAgent } = await import('../llm_agent/sdk/loop-agent.mjs');

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();
const repo = path.join(tmp, 'repo');
const FILES = { 'old.sh': '#!/bin/sh\n', 'keep.txt': 'k\n', 'docs/a.md': 'a\n', '.github/workflows/ci.yml': 'on: push\n', '.gitlab-ci.yml': 'x: 1\n', '.env': 'S=1\n', 'system/loop.json': '{}\n', '.factory/PLAN.md': '# P\n' };
for (const [rel, text] of Object.entries(FILES)) {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  fs.writeFileSync(path.join(repo, rel), text);
}
fs.chmodSync(path.join(repo, 'old.sh'), 0o755);
fs.symlinkSync('keep.txt', path.join(repo, 'link.txt'));
git(repo, 'init', '-q');
git(repo, 'add', '-A', '-f');
git(repo, 'commit', '-qm', 'init');
let n = 0;
function worktree() {
  const dir = path.join(tmp, 'project/system/loop-worktrees', `r${++n}`);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  git(repo, 'worktree', 'add', '-q', '--detach', dir);
  return dir;
}
const STEP = { skills: ['skills/test-driven-development'], denyWrite: '.factory' };
const refusal = (root, tool, input, over = {}) => loopToolRefusal(tool, input, [root, repo], { denyWrite: '.factory', allowFileOps: true, ...over });
/** The rule first, then the runner, as both engines do; returns the error text or the sets. */
function attempt(root, tool, input, sets = { changed: new Set(), created: new Set() }) {
  const reason = refusal(root, tool, input);
  if (reason) return reason;
  try { runFileOp(tool, input, root, sets); return sets; } catch (e) { return e.message; }
}

test('only an Implement step in a run worktree gets the tools', () => {
  const root = worktree();
  assert.equal(fileOpsAllowed({ root, ...STEP }), true);
  for (const over of [{ readOnly: true }, { planOnly: true }, { writeScope: '.factory' }, { denyWrite: null }, { skills: ['skills/factory-review'] }, { skills: undefined }, { root: repo }, { root: path.join(root, 'docs') }]) {
    assert.equal(fileOpsAllowed({ root, ...STEP, ...over }), false, JSON.stringify(over));
  }
  // The user's own checkout, even when it sits under such a path: its .git is a folder.
  const own = path.join(tmp, 'x/system/loop-worktrees/own');
  fs.mkdirSync(path.join(own, '.git'), { recursive: true });
  assert.equal(fileOpsAllowed({ root: own, ...STEP }), false);
  assert.match(refusal(root, DEL, { file_path: 'keep.txt' }, { allowFileOps: false }), /not available in this step/);
});

test('a delete and a move are done, keep the executable bit and are reported as changes', () => {
  const root = worktree();
  const sets = { changed: new Set(), created: new Set() };
  attempt(root, DEL, { file_path: 'keep.txt' }, sets);
  attempt(root, MOVE, { from: path.join(root, 'old.sh'), to: 'scripts/new.sh' }, sets);
  assert.equal(fs.existsSync(path.join(root, 'keep.txt')), false);
  assert.equal(fs.existsSync(path.join(root, 'old.sh')), false);
  assert.ok(fs.statSync(path.join(root, 'scripts/new.sh')).mode & 0o100);
  assert.deepEqual([...sets.changed].sort(), ['keep.txt', 'old.sh', 'scripts/new.sh']);
  assert.deepEqual([...sets.created], ['scripts/new.sh']);
  attempt(root, DEL, { file_path: 'scripts/new.sh' }, sets);
  assert.deepEqual([...sets.changed].sort(), ['keep.txt', 'old.sh'], 'its own file, written and removed, is no change');
  git(root, 'checkout', '--', '.');
  assert.equal(fs.readFileSync(path.join(root, 'old.sh'), 'utf8'), FILES['old.sh'], 'git restores it');
});

test('everything else is refused and stays in place', () => {
  const root = worktree();
  fs.writeFileSync(path.join(root, 'untracked.txt'), 'mine\n');
  fs.symlinkSync(path.join(root, 'docs'), path.join(root, 'linkdir'));
  fs.symlinkSync('.github', path.join(root, 'gh'));
  fs.mkdirSync(path.join(root, '.husky'));
  const before = git(root, 'status', '--porcelain');
  const cases = [
    ['a CI file', DEL, { file_path: '.github/workflows/ci.yml' }, /CI or hook/],
    ['a CI file by dots', DEL, { file_path: 'docs/../.gitlab-ci.yml' }, /CI or hook/],
    ['a move into CI', MOVE, { from: 'keep.txt', to: '.GitHub/workflows/x.yml' }, /CI or hook/],
    ['a move into CI through a link', MOVE, { from: 'keep.txt', to: 'gh/workflows/evil.yml' }, /link/],
    ['a move to a lookalike hook folder', MOVE, { from: 'old.sh', to: '.hus\u212Ay/pre-commit' }, /CI or hook/],
    ['another lookalike', MOVE, { from: 'old.sh', to: '.hu\u017Fky/pre-commit' }, /CI or hook/],
    ['a move through a linked folder', MOVE, { from: 'keep.txt', to: 'linkdir/new/k.txt' }, /link/],
    ['submodule settings', MOVE, { from: 'keep.txt', to: '.gitmodules' }, /CI or hook/],
    ['a secret', DEL, { file_path: '.env' }, /refused/],
    ['git itself', DEL, { file_path: '.git' }, /refused/],
    ['the plan', DEL, { file_path: '.factory/PLAN.md' }, /may not write under \.factory/],
    ['the loop settings', DEL, { file_path: 'system/loop.json' }, /only by the app/],
    ['outside', DEL, { file_path: '../../../../repo/keep.txt' }, /outside/],
    ['an extra root', DEL, { file_path: path.join(repo, 'keep.txt') }, /outside/],
    ['a move out', MOVE, { from: 'keep.txt', to: path.join(tmp, 'out.txt') }, /outside/],
    ['a folder', DEL, { file_path: 'docs' }, /single files/],
    ['the root', DEL, { file_path: '.' }, /single files|refused/],
    ['a link', DEL, { file_path: 'link.txt' }, /single files/],
    ['through a linked folder', DEL, { file_path: 'linkdir/a.md' }, /link/],
    ['an untracked file', DEL, { file_path: 'untracked.txt' }, /not in git/],
    ['a missing file', DEL, { file_path: 'nope.txt' }, /does not exist/],
    ['an existing target', MOVE, { from: 'keep.txt', to: 'docs/a.md' }, /already exists/],
    ['a link as target', MOVE, { from: 'keep.txt', to: 'link.txt' }, /already exists/],
    ['no path', DEL, {}, /needs "file_path"/],
    ['no target', MOVE, { from: 'keep.txt' }, /needs "from" and "to"/],
  ];
  for (const [what, tool, input, re] of cases) assert.match(String(attempt(root, tool, input)), re, what);
  assert.equal(git(root, 'status', '--porcelain'), before);
});

test('a root given through a link works with either spelling of an absolute path', () => {
  const root = worktree();
  const alias = path.join(tmp, 'alias');
  fs.symlinkSync(path.join(tmp, 'project'), alias);
  const given = path.join(alias, 'system/loop-worktrees', path.basename(root));
  assert.ok(attempt(given, DEL, { file_path: path.join(root, 'keep.txt') }).changed.has('keep.txt'));
  assert.ok(attempt(given, MOVE, { from: path.join(given, 'old.sh'), to: path.join(root, 'n/old.sh') }).changed.has('n/old.sh'));
});

test('the agent is told about the tools only when it has them', () => {
  assert.match(headlessSystemAppend('/r', [], '', '', false, true), /delete-file[\s\S]*never to make a check pass/);
  assert.doesNotMatch(headlessSystemAppend('/r', [], '', '', false, false), /delete-file/);
});

test('the SDK engine mounts them for Implement only, and reports the changes', async () => {
  const root = worktree();
  const mountedIn = async (over) => {
    let server;
    const out = await runLoopAgent({
      message: 'x', root, userId: null, allowAmbientAuth: true, ...STEP, ...over,
      queryFactory: (_p, options) => {
        server = options.mcpServers.llmide.instance;
        return (async function* () {
          const call = server._registeredTools?.['delete-file'];
          if (call) {
            const input = { file_path: 'keep.txt' };
            assert.equal((await options.canUseTool(DEL, input)).behavior, 'allow');
            assert.equal((await options.canUseTool(DEL, { file_path: '.env' })).behavior, 'deny');
            await (call.handler ?? call.callback)(input, {});
          }
          yield { type: 'result', subtype: 'success', result: 'ok' };
        })();
      },
    }, { readSkill: (id) => ({ id, name: id, content: 'x', truncated: false }) });
    return { out, names: Object.keys(server._registeredTools ?? {}) };
  };
  const implement = await mountedIn({});
  assert.ok(implement.names.includes('delete-file') && implement.names.includes('move-file'), implement.names.join());
  assert.deepEqual(implement.out.changedPaths, ['keep.txt']);
  assert.equal(fs.existsSync(path.join(root, 'keep.txt')), false);
  const review = await mountedIn({ skills: ['skills/factory-review'], denyWrite: null, writeScope: '.factory' });
  assert.ok(!review.names.includes('delete-file'), review.names.join());
});

test('a tracked file written again by this step stays a change when it is removed again or moved', () => {
  const root = worktree();
  const sets = { changed: new Set(), created: new Set() };
  runFileOp(DEL, { file_path: 'keep.txt' }, root, sets);
  // The Write step: the caller adds the path to both sets because it was absent.
  fs.writeFileSync(path.join(root, 'keep.txt'), 'again\n');
  sets.changed.add('keep.txt');
  sets.created.add('keep.txt');
  runFileOp(DEL, { file_path: 'keep.txt' }, root, sets);
  assert.ok(sets.changed.has('keep.txt'), 'git holds keep.txt, so its removal is a change');
  fs.writeFileSync(path.join(root, 'keep.txt'), 'again\n');
  sets.changed.add('keep.txt');
  sets.created.add('keep.txt');
  runFileOp(MOVE, { from: 'keep.txt', to: 'moved/k.txt' }, root, sets);
  assert.ok(sets.changed.has('keep.txt'), 'the old path is still a change');
  assert.ok(sets.changed.has('moved/k.txt'));
  git(root, 'checkout', '--', '.');
  git(root, 'clean', '-fdq');
  assert.equal(fs.readFileSync(path.join(root, 'keep.txt'), 'utf8'), FILES['keep.txt'], 'git restores it');
});
