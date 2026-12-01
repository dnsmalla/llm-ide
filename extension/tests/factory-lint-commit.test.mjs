// The Factory baseline's lint auto-fix commit: the body check and the commit itself, against a real temporary git repo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { commitLintFix, lintStyleNote, parseLintCommitBody } from '../agents/factory-ship.mjs';

const IDENTITY = { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
const SUBJECT = 'style: auto-fix lint (ruff check)';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, env: { ...process.env, ...IDENTITY }, encoding: 'utf8' }).trim();
}

function makeRepo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lint-commit-')));
  git(dir, ['init', '-q', '-b', 'main']);
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'app.py'), 'x = 1\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '--no-verify', '-m', 'init']);
  return dir;
}

test('parseLintCommitBody accepts only a lint-fix subject', () => {
  assert.deepEqual(parseLintCommitBody({ worktree: '/w', message: SUBJECT }), { worktree: '/w', message: SUBJECT });
  assert.deepEqual(parseLintCommitBody({ worktree: '/w', message: 'style: auto-fix lint (cargo clippy)' }).message, 'style: auto-fix lint (cargo clippy)');
  for (const message of ['feat: something', 'style: auto-fix lint (ruff check); rm -rf /', 'style: auto-fix lint ()', 'style: auto-fix lint (ruff check)\nmore']) {
    assert.ok(parseLintCommitBody({ worktree: '/w', message }).error, `refused: ${JSON.stringify(message)}`);
  }
  assert.ok(parseLintCommitBody({ message: SUBJECT }).error, 'worktree is required');
  assert.ok(parseLintCommitBody(null).error);
});

test('commitLintFix commits only the fixed source, never the Loop bookkeeping', async () => {
  const dir = makeRepo();
  fs.writeFileSync(path.join(dir, 'src', 'app.py'), 'x = 1\n\n');
  fs.mkdirSync(path.join(dir, '.factory'));
  fs.writeFileSync(path.join(dir, '.factory', 'REVIEW.md'), 'report\n');
  const result = await commitLintFix(dir, SUBJECT);
  assert.deepEqual(result, { committed: true, files: 1 });
  assert.equal(git(dir, ['log', '-1', '--format=%s']), SUBJECT);
  assert.equal(git(dir, ['show', '--name-only', '--format=', 'HEAD']), 'src/app.py');
  assert.equal(git(dir, ['status', '--porcelain', '--', '.factory']).includes('.factory'), true, 'the report stays uncommitted');
});

test('commitLintFix makes no commit when nothing changed', async () => {
  const dir = makeRepo();
  const before = git(dir, ['rev-parse', 'HEAD']);
  assert.deepEqual(await commitLintFix(dir, SUBJECT), { committed: false, files: 0 });
  assert.equal(git(dir, ['rev-parse', 'HEAD']), before);
});

test('lintStyleNote names the style commit in the run branch, and nothing when there is none', async () => {
  const dir = makeRepo();
  git(dir, ['switch', '-q', '-c', 'factory/run1']);
  assert.equal(await lintStyleNote(dir, 'factory/run1'), '');
  fs.writeFileSync(path.join(dir, 'src', 'app.py'), 'x = 1\n\n');
  await commitLintFix(dir, SUBJECT);
  assert.match(await lintStyleNote(dir, 'factory/run1'), /style: auto-fix lint \(ruff check\)/);
});
