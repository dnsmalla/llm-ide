import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyCodegen, safeTaskDirName } from '../agents/codegen-apply.mjs';

function setup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cga-')));
  const repo = path.join(root, 'repo');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(repo);
  fs.mkdirSync(outside);
  return { repo, outside };
}

test('symlinked component in target path: no directories created outside', () => {
  const { repo, outside } = setup();
  fs.mkdirSync(path.join(repo, '.llmide-auto', 't1'), { recursive: true });
  fs.symlinkSync(outside, path.join(repo, '.llmide-auto', 't1', 'foo'));
  assert.throws(() => applyCodegen({
    repoPath: repo, taskId: 't1', allowedRepos: [repo],
    files: [{ path: 'foo/newdir/x.txt', content: 'x' }],
  }), /symlink/i);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('symlinked task dir: refused before mkdir', () => {
  const { repo, outside } = setup();
  fs.mkdirSync(path.join(repo, '.llmide-auto'));
  fs.symlinkSync(outside, path.join(repo, '.llmide-auto', 't1'));
  assert.throws(() => applyCodegen({
    repoPath: repo, taskId: 't1', allowedRepos: [repo],
    files: [{ path: 'a/b.txt', content: 'x' }],
  }), /symlink/i);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('normal write still works', () => {
  const { repo } = setup();
  const r = applyCodegen({ repoPath: repo, taskId: 't1', allowedRepos: [repo], files: [{ path: 'a/b.txt', content: 'hi' }] });
  assert.equal(r.count, 1);
  assert.equal(fs.readFileSync(path.join(repo, '.llmide-auto/t1/a/b.txt'), 'utf8'), 'hi');
});

test('a task id of two dots is refused and nothing is written', () => {
  const { repo } = setup();
  assert.throws(() => applyCodegen({
    repoPath: repo, taskId: '..', allowedRepos: [repo],
    files: [{ path: '.git/hooks/pre-commit', content: 'x' }],
  }), /Invalid task id/);
  assert.equal(fs.existsSync(path.join(repo, '.git', 'hooks', 'pre-commit')), false);
});

test('a path inside .git is refused', () => {
  const { repo } = setup();
  assert.throws(() => applyCodegen({
    repoPath: repo, taskId: 't1', allowedRepos: [repo],
    files: [{ path: '.git/config', content: 'x' }],
  }), /inside \.git/);
  assert.equal(fs.existsSync(path.join(repo, '.llmide-auto')), false, 'no folder created');
});

test('a repoPath through a symlink inside an allowed repo is refused when it points outside', () => {
  const { repo, outside } = setup();
  fs.symlinkSync(outside, path.join(repo, 'vendor-link'));
  assert.throws(() => applyCodegen({
    repoPath: path.join(repo, 'vendor-link'), taskId: 't1', allowedRepos: [repo],
    files: [{ path: 'a.txt', content: 'x' }],
  }), /allow-list/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('a task id with two dots inside a name is a plain folder; a dot segment is refused', () => {
  assert.equal(safeTaskDirName('v1..2'), 'v1..2');
  for (const bad of ['..', '../x', 'a/../b', 'a\\..\\b', '\0x']) {
    assert.throws(() => safeTaskDirName(bad), /Invalid task id/, JSON.stringify(bad));
  }
  const { repo } = setup();
  applyCodegen({ repoPath: repo, taskId: 'v1..2', allowedRepos: [repo], files: [{ path: 'a.txt', content: 'x' }] });
  assert.equal(fs.readFileSync(path.join(repo, '.llmide-auto/v1..2/a.txt'), 'utf8'), 'x');
});
