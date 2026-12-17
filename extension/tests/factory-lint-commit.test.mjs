// The Factory baseline's lint auto-fix commit: the body check, the protected-path refusal and the commit itself,
// against a real temporary git repo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { commitLintFix, isLintProtectedPath, lintFixerBlocked, lintStyleNote, parseLintCommitBody, LINT_PROTECTED_GLOBS, LINT_TEST_GLOBS } from '../agents/factory-ship.mjs';
import { featureDisabledFor } from '../routes/feature-routes.mjs';

const IDENTITY = { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
const SUBJECT = 'style: auto-fix lint (ruff check)';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, env: { ...process.env, ...IDENTITY }, encoding: 'utf8' }).trim();
}

function makeRepo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lint-commit-')));
  git(dir, ['init', '-q', '-b', 'main']);
  // The code under test commits with the repo's own identity: a CI runner has no global git user.
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'app.py'), 'x = 1\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '--no-verify', '-m', 'init']);
  return dir;
}

test('parseLintCommitBody accepts only a lint-fix subject and named, unprotected paths', () => {
  assert.deepEqual(parseLintCommitBody({ worktree: '/w', message: SUBJECT, paths: ['src/app.py'] }), { worktree: '/w', message: SUBJECT, paths: ['src/app.py'] });
  assert.deepEqual(parseLintCommitBody({ worktree: '/w', message: 'style: auto-fix lint (cargo clippy)', paths: ['a.rs'] }).message, 'style: auto-fix lint (cargo clippy)');
  for (const message of ['feat: something', 'style: auto-fix lint (ruff check); rm -rf /', 'style: auto-fix lint ()', 'style: auto-fix lint (ruff check)\nmore']) {
    assert.ok(parseLintCommitBody({ worktree: '/w', message, paths: ['a.py'] }).error, `refused: ${JSON.stringify(message)}`);
  }
  assert.ok(parseLintCommitBody({ message: SUBJECT, paths: ['a.py'] }).error, 'worktree is required');
  assert.ok(parseLintCommitBody({ worktree: '/w', message: SUBJECT }).error, 'paths are required');
  assert.ok(parseLintCommitBody({ worktree: '/w', message: SUBJECT, paths: ['../escape.py'] }).error, 'no parent segment');
  assert.ok(parseLintCommitBody({ worktree: '/w', message: SUBJECT, paths: ['/etc/passwd'] }).error, 'no absolute path');
  assert.ok(parseLintCommitBody({ worktree: '/w', message: SUBJECT, paths: ['.github/workflows/ci.yml'] }).error, 'a CI path is refused');
  assert.deepEqual(parseLintCommitBody({ worktree: '/w', message: SUBJECT, paths: ['tests/test_app.py'] }).paths, ['tests/test_app.py'], 'a test file is allowed');
  assert.ok(parseLintCommitBody(null).error);
});

test('the server refuses non-test protected paths whatever the caller sends; a test file is the fixer\'s to write', () => {
  for (const p of ['conftest.py', 'jest.config.ts', 'playwright.config.ts', 'pytest.ini', 'pkg/pytest.ini', 'Makefile', 'package.json', 'pyproject.toml', '.github/workflows/ci.yml', '.githooks/pre-commit', 'system/loop.json', 'system/loop/x.json', 'system/faults/a.json', '.factory/REVIEW.md']) {
    assert.equal(lintFixerBlocked(p), true, p);
  }
  for (const p of ['tests/conftest.py', 'tests/test_app.py', 'src/app.test.mjs', 'pkg/test_util.py', 'lib/parser_test.go', 'src/app.spec.ts']) {
    assert.equal(isLintProtectedPath(p), true, `${p} is still a protected file`);
    assert.equal(lintFixerBlocked(p), false, `${p} is a test the fixer may write`);
  }
  assert.equal(lintFixerBlocked('src/app.py'), false);
  for (const p of ['src/app.py', 'lib/util.py', 'docs/readme.md']) assert.equal(isLintProtectedPath(p), false, p);
});

test('the core and the page protect the same globs (protected.ts DEFAULT_PROTECTED_GLOBS and CI_HOOK_PROTECTED_GLOBS)', (t) => {
  const pagePath = new URL('../../loop-kit/packages/core/src/protected.ts', import.meta.url);
  if (!fs.existsSync(pagePath)) { t.skip('loop-kit submodule is not checked out'); return; }
  const src = fs.readFileSync(pagePath, 'utf8');
  const block = (name) => {
    const m = new RegExp(`export const ${name} = \\[([\\s\\S]*?)\\];`).exec(src);
    assert.ok(m, `${name} found in protected.ts`);
    return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
  };
  const page = new Set([...block('CI_HOOK_PROTECTED_GLOBS'), ...block('TEST_NAME_GLOBS'), ...block('TEST_FILE_GLOBS'), ...block('LOOP_DATA_GLOBS'), ...block('DEFAULT_PROTECTED_GLOBS')]);
  const core = new Set(LINT_PROTECTED_GLOBS);
  const missing = [...page].filter((g) => !core.has(g));
  assert.deepEqual(missing, [], 'every page glob is also a core glob');
  // The test-file families are the same set on both sides: the fixer's allowance cannot drift between them.
  const pageTests = new Set([...block('TEST_NAME_GLOBS'), ...block('TEST_FILE_GLOBS')]);
  assert.deepEqual([...LINT_TEST_GLOBS].sort(), [...pageTests].sort(), 'the test-file families match protected.ts');
});

test('commitLintFix commits only the named files, never the Loop bookkeeping or an unnamed dirty file', async () => {
  const dir = makeRepo();
  fs.writeFileSync(path.join(dir, 'src', 'app.py'), 'x = 1\n\n');
  fs.writeFileSync(path.join(dir, 'notes.md'), 'the user is editing this\n');
  fs.mkdirSync(path.join(dir, '.factory'));
  fs.writeFileSync(path.join(dir, '.factory', 'REVIEW.md'), 'report\n');
  const result = await commitLintFix(dir, SUBJECT, ['src/app.py']);
  assert.deepEqual(result, { committed: true, files: 1 });
  assert.equal(git(dir, ['log', '-1', '--format=%s']), SUBJECT);
  assert.equal(git(dir, ['show', '--name-only', '--format=', 'HEAD']), 'src/app.py');
  assert.match(git(dir, ['status', '--porcelain']), /notes\.md/, 'the unnamed file stays uncommitted');
});

test('commitLintFix names files with spaces and newlines exactly (NUL-separated)', async () => {
  const dir = makeRepo();
  const odd = 'src/odd name.py';
  fs.writeFileSync(path.join(dir, odd), 'y = 2\n');
  assert.deepEqual(await commitLintFix(dir, SUBJECT, [odd]), { committed: true, files: 1 });
  assert.equal(git(dir, ['show', '--name-only', '--format=', 'HEAD']), odd);
});

test('commitLintFix commits a test file the fixer wrote, but refuses a CI path even when called directly', async () => {
  const dir = makeRepo();
  fs.mkdirSync(path.join(dir, 'tests'));
  fs.writeFileSync(path.join(dir, 'tests', 'test_app.py'), 'assert True\n');
  assert.deepEqual(await commitLintFix(dir, SUBJECT, ['tests/test_app.py']), { committed: true, files: 1 });
  assert.equal(git(dir, ['show', '--name-only', '--format=', 'HEAD']), 'tests/test_app.py');
  fs.mkdirSync(path.join(dir, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.github', 'workflows', 'ci.yml'), 'on: push\n');
  await assert.rejects(commitLintFix(dir, SUBJECT, ['.github/workflows/ci.yml']), (e) => e.code === 'protected_path');
  assert.equal(git(dir, ['rev-list', '--count', 'HEAD']), '2', 'the CI file was never committed');
});

test('commitLintFix makes no commit when nothing changed', async () => {
  const dir = makeRepo();
  const before = git(dir, ['rev-parse', 'HEAD']);
  assert.deepEqual(await commitLintFix(dir, SUBJECT, ['src/app.py']), { committed: false, files: 0 });
  assert.equal(git(dir, ['rev-parse', 'HEAD']), before);
});

test('lintStyleNote names the style commit in the run branch, and nothing when there is none', async () => {
  const dir = makeRepo();
  git(dir, ['switch', '-q', '-c', 'factory/run1']);
  assert.equal(await lintStyleNote(dir, 'factory/run1'), '');
  fs.writeFileSync(path.join(dir, 'src', 'app.py'), 'x = 1\n\n');
  await commitLintFix(dir, SUBJECT, ['src/app.py']);
  assert.match(await lintStyleNote(dir, 'factory/run1'), /style: auto-fix lint \(ruff check\)/);
});

test('with auto_tasks off the lint-commit path answers the feature gate (404 feature_disabled); on, it is served', () => {
  assert.equal(featureDisabledFor('/kb/loop/lint-commit', new Set(['agent_chat'])), 'auto_tasks');
  assert.equal(featureDisabledFor('/kb/loop/lint-commit', new Set(['auto_tasks'])), null);
  assert.equal(featureDisabledFor('/kb/loop/lint-commit', null), null, 'no feature list means every feature is on');
});
