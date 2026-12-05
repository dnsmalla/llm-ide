// The four evidence collectors of the repo status meeting (agents/repo-status.mjs): each status comes from git, the
// file system or the incident list, and a source that cannot be read is `unknown`, never a guess.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  collectCode, collectDocs, collectGraph, collectSelfHeal, collectRepoStatus, findRepo, linkTargets, overallOf,
} from '../agents/repo-status.mjs';

// A canned git: the first key the command line starts with answers; no key = git failed (null).
const fakeGit = (answers) => async (args) => {
  const line = args.join(' ');
  const key = Object.keys(answers).find((k) => line.startsWith(k));
  return key === undefined ? null : answers[key];
};
// The real path: on macOS the temp folder is itself reached through a symlink.
const tmp = (tag) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `repo-status-${tag}-`)));
const HEAD = { 'rev-parse --short': 'abc1234', 'rev-parse --abbrev-ref': 'main', 'log -1': 'feat: x' };
const NO_SYMLINKS = process.platform === 'win32' ? 'creating a symlink needs a privilege on Windows' : false;

test('code: a clean tree in sync with its upstream is ok', async () => {
  const r = await collectCode(fakeGit({ ...HEAD, status: '', 'rev-list --left-right': '0\t0' }));
  assert.deepEqual(r, {
    area: 'code',
    status: 'ok',
    facts: ['The branch is main at commit abc1234: "feat: x".', 'The working tree is clean.', 'The branch is in sync with its upstream.'],
  });
});

test('code: uncommitted files or unpushed commits warn; a merge conflict fails; no repository is unknown', async () => {
  const dirty = await collectCode(fakeGit({ ...HEAD, status: ' M a.js\n?? b.js', 'rev-list --left-right': '1\t2' }));
  assert.equal(dirty.status, 'warn');
  assert.ok(dirty.facts.includes('2 files changed and not committed (1 untracked).'));
  assert.ok(dirty.facts.includes('2 commits not pushed and 1 commit behind the upstream.'));
  const conflict = await collectCode(fakeGit({ ...HEAD, status: 'UU a.js', 'rev-list --left-right': '0\t0' }));
  assert.equal(conflict.status, 'fail');
  assert.ok(conflict.facts.includes('1 file with an unresolved merge conflict.'));
  const noUpstream = await collectCode(fakeGit({ ...HEAD, status: '' }));
  assert.equal(noUpstream.status, 'ok');
  assert.ok(noUpstream.facts.includes('The branch has no upstream to compare with.'));
  const detached = await collectCode(fakeGit({ ...HEAD, 'rev-parse --abbrev-ref': 'HEAD', status: '' }));
  assert.equal(detached.facts[0], 'HEAD is detached at commit abc1234: "feat: x".');
  assert.equal((await collectCode(fakeGit({}))).status, 'unknown');
});

test('linkTargets keeps relative links only and ignores code', () => {
  const md = 'See [a](docs/a.md#top), [b](https://x.test/b), [c](#anchor), [d](mailto:x@y.z) and [e](../e.md "title").\n`[f](f.md)`\n```\n[g](g.md)\n```\n~~~\n[h](h.md)\n~~~\n';
  assert.deepEqual(linkTargets(md), ['docs/a.md', '../e.md']);
});

test('docs: a dead relative link warns and is named once; live links and links that leave the repository are fine', async () => {
  const root = tmp('docs');
  try {
    fs.mkdirSync(path.join(root, 'docs'));
    fs.writeFileSync(path.join(root, 'README.md'), '[ok](docs/guide.md) [gone](docs/missing.md) [again](docs/missing.md) [out](../../elsewhere.md) [root](/docs/guide.md)');
    fs.writeFileSync(path.join(root, 'docs', 'guide.md'), '[up](../README.md)');
    const git = fakeGit({ 'ls-files': 'README.md\0docs/guide.md\0', 'log -1': 'd0c', 'rev-list --count': '3' });
    const r = await collectDocs(root, git);
    assert.deepEqual(r, {
      area: 'docs',
      status: 'warn',
      facts: [
        '2 markdown files tracked.',
        '1 relative link points at a file that does not exist, for example README.md → docs/missing.md.',
        '3 commits landed after the documentation last changed.',
      ],
    });
    fs.writeFileSync(path.join(root, 'README.md'), '[ok](docs/guide.md)');
    const fine = await collectDocs(root, git);
    assert.equal(fine.status, 'ok');
    assert.equal(fine.facts[1], 'Every relative link points at a file that exists.');
    const stale = await collectDocs(root, fakeGit({ 'ls-files': 'README.md\0', 'log -1': 'd0c', 'rev-list --count': '51' }));
    assert.equal(stale.status, 'warn', 'more than 50 commits since the documentation changed');
    const uncounted = await collectDocs(root, fakeGit({ 'ls-files': 'README.md\0', 'log -1': 'd0c' }));
    assert.deepEqual(uncounted.facts, ['1 markdown file tracked.', 'Every relative link points at a file that exists.'], 'a failed count is not "0 commits since"');
    assert.equal((await collectDocs(root, fakeGit({}))).status, 'unknown');
    assert.equal((await collectDocs(root, fakeGit({ 'ls-files': '' }))).status, 'unknown');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('docs: a tracked symlink is not read', { skip: NO_SYMLINKS }, async () => {
  const root = tmp('docs-link');
  const outside = tmp('docs-outside');
  try {
    fs.writeFileSync(path.join(outside, 'secret.md'), '[x](nowhere.md)');
    fs.symlinkSync(path.join(outside, 'secret.md'), path.join(root, 'LINK.md'));
    const r = await collectDocs(root, fakeGit({ 'ls-files': 'LINK.md\0' }));
    assert.equal(r.facts[1], 'Every relative link points at a file that exists.');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('graph: none generated warns; code that moved after it warns; an empty or unreadable one fails; a current one is ok', async () => {
  const root = tmp('graph');
  try {
    const none = await collectGraph(root, fakeGit({}));
    assert.deepEqual([none.status, none.facts.length], ['warn', 1]);
    const dir = path.join(root, 'system', 'graph');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'graph-code.json');
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, nodes: [{ id: 'a' }, { id: 'b' }], edges: [{ from: 'a', to: 'b' }] }));
    // HEAD's last move, as `git reflog -1 --format=%gd --date=unix` prints it.
    const movedBefore = { reflog: 'HEAD@{1000}' };
    const movedAfter = { reflog: `HEAD@{${Math.floor(Date.now() / 1000) + 3600}}` };
    const current = await collectGraph(root, fakeGit(movedBefore));
    assert.equal(current.status, 'ok');
    assert.match(current.facts[0], /^The newest graph is graph-code\.json, generated at \d{4}-\d\d-\d\dT/);
    assert.equal(current.facts[1], 'It holds 2 nodes and 1 edge.');
    assert.equal(current.facts[2], 'No commit, pull or checkout happened after the graph was generated.');
    const behind = await collectGraph(root, fakeGit(movedAfter));
    assert.equal(behind.status, 'warn');
    assert.match(behind.facts[2], /^The checked-out code changed at \d{4}-\d\d-\d\dT.*, after the graph was generated, so it may miss recent code\.$/);
    const blind = await collectGraph(root, fakeGit({}));
    assert.deepEqual([blind.status, blind.facts[2]], ['unknown', 'Git could not say when the code last changed, so the graph could not be compared with it.']);
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, nodes: [], edges: [] }));
    assert.equal((await collectGraph(root, fakeGit(movedBefore))).status, 'fail');
    fs.writeFileSync(file, 'not json');
    assert.equal((await collectGraph(root, fakeGit({}))).status, 'fail');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('self-heal: off is unknown; open incidents warn; one waiting for a person fails; none open is ok', () => {
  const inc = (status, count = 1, category = 'POST /kb/x') => ({ status, count, category });
  assert.equal(collectSelfHeal([], false).status, 'unknown');
  assert.deepEqual(collectSelfHeal([inc('fixed'), inc('ignored')], true), {
    area: 'selfHeal', status: 'ok', facts: ['No incident is open.', '1 fixed and 1 ignored so far.'],
  });
  const open = collectSelfHeal([inc('new', 2), inc('proposed', 9, 'ui'), inc('fixed')], true);
  assert.equal(open.status, 'warn');
  assert.deepEqual(open.facts, [
    '2 incidents open: 1 new, 0 being fixed, 1 with a proposed fix, 0 waiting for a person.',
    '1 fixed and 0 ignored so far.',
    'The most frequent open one is in ui, seen 9 times.',
  ]);
  assert.equal(collectSelfHeal([inc('needsHuman')], true).status, 'fail');
});

test('findRepo takes the project folder when it is a repository, else the first clone under code/', () => {
  const root = tmp('find');
  try {
    assert.equal(findRepo(root), null);
    fs.mkdirSync(path.join(root, 'code', 'beta', '.git'), { recursive: true });
    fs.mkdirSync(path.join(root, 'code', 'alpha', '.git'), { recursive: true });
    assert.deepEqual(findRepo(root), { root: path.join(root, 'code', 'alpha'), label: 'code/alpha' });
    fs.mkdirSync(path.join(root, '.git'));
    assert.deepEqual(findRepo(root), { root, label: '.' });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('findRepo skips a clone that is a symlink out of the project', { skip: NO_SYMLINKS }, () => {
  const root = tmp('find-link');
  const outside = tmp('find-outside');
  try {
    fs.mkdirSync(path.join(outside, '.git'));
    fs.mkdirSync(path.join(root, 'code'));
    fs.symlinkSync(outside, path.join(root, 'code', 'aaa'));
    assert.equal(findRepo(root), null);
    fs.mkdirSync(path.join(root, 'code', 'real', '.git'), { recursive: true });
    assert.deepEqual(findRepo(root), { root: path.join(root, 'code', 'real'), label: 'code/real' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('collectRepoStatus reports the four areas in meeting order, with git run in the repository it found', async () => {
  const root = tmp('all');
  try {
    fs.mkdirSync(path.join(root, 'code', 'app', '.git'), { recursive: true });
    const cwds = new Set();
    const out = await collectRepoStatus({ projectRoot: root, git: async (cwd) => { cwds.add(cwd); return null; }, incidents: [], selfHealOn: true });
    assert.equal(out.repo, `${path.basename(root)}/code/app`);
    assert.deepEqual(out.reports.map((r) => r.area), ['docs', 'code', 'graph', 'selfHeal']);
    assert.deepEqual(out.reports.map((r) => r.status), ['unknown', 'unknown', 'warn', 'ok']);
    assert.deepEqual([...cwds], [path.join(root, 'code', 'app')]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('overallOf is the worst known status; unknown only when nothing is known', () => {
  const r = (...statuses) => statuses.map((status) => ({ status }));
  assert.equal(overallOf(r('ok', 'warn', 'fail', 'unknown')), 'fail');
  assert.equal(overallOf(r('ok', 'unknown', 'warn')), 'warn');
  assert.equal(overallOf(r('ok', 'unknown')), 'ok');
  assert.equal(overallOf(r('unknown', 'unknown')), 'unknown');
});
