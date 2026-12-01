import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  parseRemoteSlug,
  listLinkedClones,
  linkedClonesCached,
  __resetLinkedClonesCacheForTest,
} from '../core/code-clones.mjs';
import { renderLinkedRepos } from '../llm_agent/internal/context/render-linked-repos.mjs';
import { composeSystemContext } from '../llm_agent/internal/context/compose.mjs';

const SMART_INPUT = 'https://gitlab.com/grid-devs/personal/dinesh/smart-input.git';
const FAKE_TOKEN = 'glpat-FAKE-TOKEN-123';

function git(cwd, args) {
  execFileSync('git', args, { cwd, stdio: 'ignore', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
}

function makeRepo(dir, origin) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q']);
  if (origin) git(dir, ['remote', 'add', 'origin', origin]);
}

/** A project: root repo with no remote, code/a (gitlab, token in userinfo), code/b (no .git), code/c -> outside. */
function makeProject() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'llmide-clones-')));
  const root = path.join(base, 'project');
  const outside = path.join(base, 'outside');
  makeRepo(root);
  makeRepo(path.join(root, 'code', 'a'), `https://oauth2:${FAKE_TOKEN}@gitlab.com/grid-devs/personal/dinesh/smart-input.git`);
  fs.mkdirSync(path.join(root, 'code', 'b'), { recursive: true });
  makeRepo(outside, 'https://github.com/evil/outside.git');
  fs.symlinkSync(outside, path.join(root, 'code', 'c'));
  return { base, root, outside };
}

test('parseRemoteSlug reduces https, ssh and scp remotes to provider and slug', () => {
  assert.deepEqual(parseRemoteSlug(SMART_INPUT), {
    provider: 'GitLab', slug: 'grid-devs/personal/dinesh/smart-input',
  });
  assert.deepEqual(parseRemoteSlug('git@github.com:o/r.git'), { provider: 'GitHub', slug: 'o/r' });
  assert.deepEqual(parseRemoteSlug('ssh://git@gitlab.com/g/p'), { provider: 'GitLab', slug: 'g/p' });
  assert.deepEqual(parseRemoteSlug(`https://${FAKE_TOKEN}@github.com/o/r/`), { provider: 'GitHub', slug: 'o/r' });
});

test('parseRemoteSlug refuses other hosts, plain http, bad segments and unsafe text', () => {
  assert.equal(parseRemoteSlug('https://example.com/o/r.git'), null);
  assert.equal(parseRemoteSlug('http://github.com/o/r.git'), null);
  assert.equal(parseRemoteSlug('https://github.com/o/r/extra.git'), null, 'GitHub has exactly two segments');
  assert.equal(parseRemoteSlug('https://github.com/o/../r'), null);
  assert.equal(parseRemoteSlug('https://github.com/o/my repo'), null);
  assert.equal(parseRemoteSlug('https://github.com/o/r\nx'), null);
  assert.equal(parseRemoteSlug(''), null);
  assert.equal(parseRemoteSlug(undefined), null);
});

test('listLinkedClones lists only the real gitlab clone, with no credentials and no escaped symlink', () => {
  const { base, root } = makeProject();
  try {
    const clones = listLinkedClones(root);
    assert.deepEqual(clones, [{ path: 'code/a', provider: 'GitLab', slug: 'grid-devs/personal/dinesh/smart-input' }]);
    const note = renderLinkedRepos({ workspaceRoot: root });
    assert.match(note, /^## Repositories/);
    assert.match(note, /- code\/a: GitLab, grid-devs\/personal\/dinesh\/smart-input/);
    assert.doesNotMatch(note, /code\/b|code\/c|evil|outside/);
    assert.doesNotMatch(note, new RegExp(FAKE_TOKEN));
    assert.doesNotMatch(note, /oauth2/);
    assert.match(note, /the project folder itself has no remote/);
    assert.match(note, /glab issue list -R <group\/project>/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('the rendered note is also in the system context, and no clones means no note', () => {
  const { base, root } = makeProject();
  try {
    const ctx = composeSystemContext({ workspaceRoot: root });
    assert.match(ctx, /## Repositories\n- code\/a: GitLab/);
    const empty = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'llmide-noclones-')));
    try {
      assert.equal(renderLinkedRepos({ workspaceRoot: empty }), '');
      assert.doesNotMatch(composeSystemContext({ workspaceRoot: empty }), /## Repositories/);
      assert.equal(renderLinkedRepos({}), '');
      assert.equal(renderLinkedRepos({ workspaceRoot: 'relative/path' }), '');
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('linkedClonesCached reads git once per clone until the stamp changes', () => {
  __resetLinkedClonesCacheForTest();
  const { base, root } = makeProject();
  try {
    let reads = 0;
    const originUrlOf = (clonePath) => {
      reads += 1;
      return execFileSync('git', ['--git-dir', path.join(clonePath, '.git'), 'config', '--get', 'remote.origin.url'],
        { encoding: 'utf8' }).trim();
    };
    const first = linkedClonesCached(root, { originUrlOf });
    const second = linkedClonesCached(root, { originUrlOf });
    assert.equal(first.length, 1);
    assert.deepEqual(second, first);
    assert.equal(reads, 1, 'the second turn reuses the cached list');

    // A new clone changes code/'s mtime, so the list is rebuilt.
    makeRepo(path.join(root, 'code', 'd'), 'https://github.com/o/d.git');
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(root, 'code'), future, future);
    const third = linkedClonesCached(root, { originUrlOf });
    assert.deepEqual(third.map((c) => c.path), ['code/a', 'code/d']);
    assert.ok(reads > 1);
  } finally {
    __resetLinkedClonesCacheForTest();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('the origin reader only ever gets an in-project clone that has its own .git', () => {
  __resetLinkedClonesCacheForTest();
  const { base, root } = makeProject();
  try {
    const seen = [];
    listLinkedClones(root, { originUrlOf: (p) => { seen.push(p); return ''; } });
    assert.deepEqual(seen, [path.join(fs.realpathSync(root), 'code', 'a')]);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
