// Tests for routes/bus/git-safe.mjs: the filter driver overrides that stop a repository's clean/smudge/process programs from running.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { filterOverridesFor, runGit } from '../routes/bus/git-safe.mjs';

const SETUP_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };

function runPlain(dir, args) {
  return new Promise((resolve, reject) => {
    execFile('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { cwd: dir, env: SETUP_ENV }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

// A repository whose only filter is `x`, a clean filter that touches `marker` before passing content through.
// The attribute is assigned in `.gitattributes` or in `.git/info/attributes`; the file is then modified so git must run the filter.
function makeRepo(dir, marker, attributeLocation) {
  execFileSync('git', ['init', '-q'], { cwd: dir, env: SETUP_ENV });
  writeFileSync(join(dir, 'a.txt'), 'one\n');
  execFileSync('git', ['add', 'a.txt'], { cwd: dir, env: SETUP_ENV });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '-m', 'init'], { cwd: dir, env: SETUP_ENV });
  execFileSync('git', ['config', 'filter.x.clean', `sh -c 'touch ${marker}; cat'`], { cwd: dir, env: SETUP_ENV });
  if (attributeLocation === 'gitattributes') {
    writeFileSync(join(dir, '.gitattributes'), '* filter=x\n');
  } else {
    mkdirSync(join(dir, '.git', 'info'), { recursive: true });
    writeFileSync(join(dir, '.git', 'info', 'attributes'), '* filter=x\n');
  }
  writeFileSync(join(dir, 'a.txt'), 'two\n');
}

const spawn = (cmd, argv, opts) => new Promise((resolve) => {
  execFile(cmd, argv, { cwd: opts.cwd, env: opts.env, encoding: 'utf8' }, (err, stdout) => resolve({ code: err ? err.code ?? 1 : 0, stdout }));
});

test('filterOverridesFor: no keys, no overrides', () => {
  assert.deepEqual(filterOverridesFor(''), []);
  assert.deepEqual(filterOverridesFor('core.bare\0'), []);
});

test('filterOverridesFor: one driver gets four overrides, once', () => {
  assert.deepEqual(filterOverridesFor('filter.x.clean\0filter.x.required\0'), [
    '-c', 'filter.x.clean=', '-c', 'filter.x.smudge=', '-c', 'filter.x.process=', '-c', 'filter.x.required=false',
  ]);
});

test('filterOverridesFor: a dotted driver name is kept whole', () => {
  assert.deepEqual(filterOverridesFor('filter.x.y.process\0'), [
    '-c', 'filter.x.y.clean=', '-c', 'filter.x.y.smudge=', '-c', 'filter.x.y.process=', '-c', 'filter.x.y.required=false',
  ]);
});

test('filterOverridesFor: a driver name with = is refused', () => {
  assert.throws(() => filterOverridesFor('filter.a=b.clean\0'), (err) => err.code === 'GIT_UNSAFE_CONFIG');
});

test('filterOverridesFor: a driver name with a space is refused', () => {
  assert.throws(() => filterOverridesFor('filter.a b.clean\0'), (err) => err.code === 'GIT_UNSAFE_CONFIG');
});

test('a filter assigned in .gitattributes does not run under runGit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'llmide-git-safe-'));
  try {
    const marker = join(dir, 'filter-ran');
    makeRepo(dir, marker, 'gitattributes');
    await runGit(spawn, dir, ['diff', '--check']);
    assert.equal(existsSync(marker), false, 'the repository clean filter must not run');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a filter assigned in .git/info/attributes does not run under runGit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'llmide-git-safe-'));
  try {
    const marker = join(dir, 'filter-ran');
    makeRepo(dir, marker, 'info');
    await runGit(spawn, dir, ['diff', '--check']);
    assert.equal(existsSync(marker), false, 'the repository clean filter must not run');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a config with more filter keys than the probe can read fails closed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'llmide-git-safe-'));
  try {
    const marker = join(dir, 'filter-ran');
    makeRepo(dir, marker, 'gitattributes');
    // About 70,000 sections give more than 1 MiB of `filter.*` keys, past the probe's maxBuffer.
    const sections = [];
    for (let index = 0; index < 70000; index += 1) {
      sections.push(`[filter "f${String(index).padStart(6, '0')}"]\n\tclean = cat\n`);
    }
    appendFileSync(join(dir, '.git', 'config'), sections.join(''));
    await assert.rejects(runGit(spawn, dir, ['diff', '--check']), (err) => err.code === 'GIT_CONFIG_UNREADABLE');
    assert.equal(existsSync(marker), false, 'the repository clean filter must not run');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('control: the same repository runs its filter under plain git', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'llmide-git-safe-'));
  try {
    const marker = join(dir, 'filter-ran');
    makeRepo(dir, marker, 'gitattributes');
    await runPlain(dir, ['diff', '--check']).catch(() => {});
    assert.equal(existsSync(marker), true, 'without overrides the filter runs, so the tests above can fail');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
