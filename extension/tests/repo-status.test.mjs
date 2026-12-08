// The four evidence collectors of the repo status meeting (agents/repo-status.mjs): each status comes from git, the
// file system or the incident list, and a source that cannot be read is `unknown`, never a guess.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  collectCode, collectDocs, collectGraph, collectSelfHeal, collectRepoStatus, collectFolder, findRepo, linkTargets, overallOf,
  parseCustomAgent, parseAgentProfile, defaultSkillFor,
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

test('parseCustomAgent reads "Name=folder" and refuses a folder that could leave the repository or steer git', () => {
  assert.deepEqual(parseCustomAgent('Tests=extension/tests/'), { name: 'Tests', folder: 'extension/tests' });
  assert.deepEqual(parseCustomAgent(' iOS app = ./ios_app '), { name: 'iOS app', folder: 'ios_app' });
  assert.deepEqual(parseCustomAgent('Everything='), { name: 'Everything', folder: '.' });
  const bad = ['', 'no-separator', '=folder', 'Bad/name=src', 'A=/etc', 'A=~/x', 'A=../x', 'A=a/../../x', 'A=C:/x', 'A=:(top)x', 'A=-rf',
    `${'n'.repeat(31)}=src`, `A=${'f'.repeat(161)}`, 'A=a\nb', 7, null];
  for (const entry of bad) assert.equal(parseCustomAgent(entry), null, String(entry));
});

test('folder agent: uncommitted work there warns; a clean folder is ok; an untracked or missing one is unknown', async () => {
  const agent = { name: 'Tests', folder: 'extension/tests' };
  const seen = [];
  const recording = (answers) => async (args) => { seen.push(args); return fakeGit(answers)(args); };
  const clean = await collectFolder(agent, recording({ 'ls-files': 'a.mjs\0b.mjs\0', status: '', 'log -1': 'abc1234\tfix: a test', 'rev-list --count': '3' }));
  assert.deepEqual(clean, {
    area: 'folder',
    name: 'Tests',
    folder: 'extension/tests',
    status: 'ok',
    facts: ['2 files tracked under extension/tests.', 'Nothing there is uncommitted.', 'It last changed in commit abc1234: "fix: a test".', '3 commits landed elsewhere since.'],
  });
  // Every git call that names the folder names it literally, after `--`.
  for (const args of seen.filter((a) => a[0] !== 'rev-list')) assert.deepEqual(args.slice(-2), ['--', ':(literal)extension/tests']);
  const dirty = await collectFolder(agent, fakeGit({ 'ls-files': 'a.mjs\0', status: ' M a.mjs\n?? c.mjs', 'log -1': 'abc1234\tx', 'rev-list --count': '0' }));
  assert.equal(dirty.status, 'warn');
  assert.deepEqual(dirty.facts.slice(0, 2), ['1 file tracked under extension/tests.', '2 files there changed and not committed.']);
  assert.equal(dirty.facts.length, 3, 'no "landed elsewhere" line when nothing did');
  assert.equal((await collectFolder(agent, fakeGit({ 'ls-files': '' }))).status, 'unknown');
  assert.equal((await collectFolder(agent, fakeGit({}))).status, 'unknown');
  assert.equal((await collectFolder({ name: 'All', folder: '.' }, fakeGit({ 'ls-files': 'a\0', status: '' }))).facts[0], '1 file tracked under the repository.');
});

test('collectRepoStatus holds the meeting it is asked for: kept built-in agents in meeting order, then folder agents', async () => {
  const root = tmp('pick');
  try {
    fs.mkdirSync(path.join(root, '.git'));
    const out = await collectRepoStatus({
      projectRoot: root, git: async () => null, selfHealOn: true, agents: ['selfHeal', 'code'], custom: [{ name: 'Tests', folder: 'tests' }],
    });
    assert.deepEqual(out.reports.map((r) => [r.area, r.name ?? null]), [['code', null], ['selfHeal', null], ['folder', 'Tests']]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("a folder agent's folder is relative to the project: inside a clone under code/ git reads it in that clone, outside it is unknown", async () => {
  const root = tmp('clone');
  try {
    fs.mkdirSync(path.join(root, 'code', 'app', '.git'), { recursive: true });
    const seen = [];
    const git = async (cwd, args) => { seen.push([cwd, args.at(-1)]); return args[0] === 'ls-files' ? 'a.mjs\0' : args[0] === 'status' ? '' : null; };
    const custom = [{ name: 'Tests', folder: 'code/app/tests' }, { name: 'Notes', folder: 'source' }, { name: 'App', folder: 'code/app' }];
    const out = await collectRepoStatus({ projectRoot: root, git, agents: [], custom });
    assert.deepEqual(out.reports.map((r) => [r.name, r.folder, r.status]), [['Tests', 'code/app/tests', 'ok'], ['Notes', 'source', 'unknown'], ['App', 'code/app', 'ok']]);
    assert.deepEqual(out.reports[1].facts, ['source is outside the repository code/app, so git has nothing to say about it.']);
    const clone = path.join(root, 'code', 'app');
    assert.ok(seen.every(([cwd]) => cwd === clone), 'git runs in the clone');
    assert.deepEqual([...new Set(seen.filter(([, spec]) => spec.startsWith(':(literal)')).map(([, spec]) => spec))], [':(literal)tests', ':(literal).']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('docs: a tracked folder that is a symlink out of the repository is not read, and a link into it is not dead', { skip: NO_SYMLINKS }, async () => {
  const root = tmp('docs-link');
  const outside = tmp('docs-outside');
  try {
    // The tracked folder docs/ points at a folder outside the repository, which holds a file with a dead link.
    fs.writeFileSync(path.join(outside, 'secret.md'), '[leak](nope-outside.md)');
    fs.symlinkSync(outside, path.join(root, 'docs'));
    fs.writeFileSync(path.join(root, 'README.md'), '[into](docs/secret.md)');
    const git = fakeGit({ 'ls-files': 'README.md\0docs/secret.md\0', 'log -1': 'd0c', 'rev-list --count': '0' });
    const r = await collectDocs(root, git);
    assert.equal(r.status, 'ok');
    assert.ok(r.facts.every((f) => !f.includes('nope-outside')), 'the file outside the repository is never read');
    assert.ok(r.facts.includes('Every relative link points at a file that exists.'), 'a link resolving outside is not counted as dead');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('graph: a graph file that is a symlink to a file outside the project is not read', { skip: NO_SYMLINKS }, async () => {
  const root = tmp('graph-link');
  const outside = tmp('graph-outside');
  try {
    fs.mkdirSync(path.join(root, 'system'));
    fs.symlinkSync(outside, path.join(root, 'system', 'graph'));
    fs.writeFileSync(path.join(outside, 'graph-all.json'), JSON.stringify({ nodes: [{}, {}], edges: [] }));
    const r = await collectGraph(root, fakeGit({}));
    assert.equal(r.status, 'warn');
    assert.deepEqual(r.facts, ['No code graph has been generated for this project (system/graph/ holds none).']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('graph: a graph inside the project is read and counted', async () => {
  const root = tmp('graph-real');
  try {
    fs.mkdirSync(path.join(root, 'system', 'graph'), { recursive: true });
    fs.writeFileSync(path.join(root, 'system', 'graph', 'graph-all.json'), JSON.stringify({ nodes: [{}, {}], edges: [{}] }));
    const r = await collectGraph(root, fakeGit({}));
    assert.ok(r.facts.includes('It holds 2 nodes and 1 edge.'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('agent profiles: a name, source, skill and template survive; invalid profiles are refused', () => {
  assert.deepEqual(parseAgentProfile({ name: 'Security', source: 'code', skillId: 'skills/code-review', template: 'One line.' }),
    { name: 'Security', source: 'code', folder: '', skillId: 'skills/code-review', template: 'One line.' });
  assert.deepEqual(parseAgentProfile({ name: 'Tests', source: 'folder', folder: './src/' }), { name: 'Tests', source: 'folder', folder: 'src', skillId: 'skills/meeting-folder', template: '' });
  assert.equal(defaultSkillFor('docs'), 'skills/meeting-docs');
  for (const bad of [null, {}, { name: 'X', source: 'nope' }, { name: 'X', source: 'folder', folder: '../x' }, { name: 'X', source: 'code', skillId: 'bad skill' }]) {
    assert.equal(parseAgentProfile(bad), null, JSON.stringify(bad));
  }
  assert.deepEqual(parseAgentProfile('{"name":"A","source":"graph"}'), { name: 'A', source: 'graph', folder: '', skillId: 'skills/meeting-graph', template: '' });
  assert.equal(parseAgentProfile('{not json'), null);
});

test('collectRepoStatus: profiles keep their own name, skill and template, and share one collector', async () => {
  const root = tmp('profiles');
  try {
    fs.mkdirSync(path.join(root, '.git'));
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'a.js'), 'x');
    const git = fakeGit({ ...HEAD, status: '', 'rev-list --left-right': '0\t0', 'ls-files': 'src/a.js\0', 'log -1 --': 'a1\tfeat: a' });
    const profiles = [
      parseAgentProfile({ name: 'Code A', source: 'code', skillId: 'skills/meeting-code' }),
      parseAgentProfile({ name: 'Code B', source: 'code', skillId: 'skills/code-review', template: 'Short.' }),
      parseAgentProfile({ name: 'Src', source: 'folder', folder: 'src' }),
    ];
    const out = await collectRepoStatus({ projectRoot: root, git: (_cwd, args) => git(args), profiles });
    assert.deepEqual(out.reports.map((r) => [r.name, r.skillId, r.template]), [
      ['Code A', 'skills/meeting-code', ''],
      ['Code B', 'skills/code-review', 'Short.'],
      ['Src', 'skills/meeting-folder', ''],
    ]);
    assert.equal(out.reports[0].facts, out.reports[1].facts, 'one collector is read once per source');
    assert.equal(out.reports[2].area, 'folder');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
