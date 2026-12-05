# Virtual Status Meeting Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A "Repo Status Meeting" the user starts from Auto Tasks: four agents (Docs, Code, Graph, Self-Heal) report the open project's current state, and the meeting is filed in the Library like a meeting the Chrome extension captured.

**Architecture:** The meeting is one new task in the task registry (`meeting.repo_status`, runner `core-route`), so Auto Tasks gives it a row, a Run button and a schedule with no new screen and no new HTTP route. The core reads the evidence itself (git, files, the incident store) and decides each status; one model call then writes what the agents say to each other from that evidence only. The transcript is finalized as a live capture (`finalizeSession`), which the desktop archivist already turns into a Library meeting note.

**Tech Stack:** Node 22 ESM (`extension/`), `node:test`, the task registry (`schema/tasks/`), the prompt registry (`schema/prompts/`), React/TypeScript (`ui/screens/`).

**Spec:** the user request of 2026-12-05 ("a virtual meeting using agents about document, code, graph, self heal agents so we can confirm the current status of repo correctly", reference: an "AI team meeting" video) and the design below. There is no separate spec file.

## Design decisions

| Decision | Choice | Why |
|---|---|---|
| Where it lives | A registry task, not a new route or screen | Auto Tasks lists every registry task; a new route costs an API-version bump, a schema, fixtures and three docs |
| Who decides a status | Code (`agents/repo-status.mjs`), never the model. Each agent's first turn opens with its collected status, the model's notes speak as "Note taker", and the Moderator's code-built verdict has the last word | "Confirm the current status correctly": a status must not depend on what a model writes |
| How many model calls | One, voicing all four agents plus the minutes | The agents can answer each other in one call; four separate calls cost more and cannot cross-check |
| No model available | The meeting still holds: each agent reads out its facts | The status is the product; the wording is not |
| Storage | With the archivist (`LLMIDE_LIVE_ACK=1`): `finalizeSession` with the full caption list. Without it: `ingestMeeting` only | The first is the path of an extension capture (held, then written to `source/meetings/`). Without the archivist a finalized session is evicted after 30 minutes together with its `meetings` row, so it must not enter the live map |
| Git | The hardened runner the tasks route already has (`routes/bus/git-safe.mjs`), injected as `deps.git` | A project's own git config is not trusted; `agents/` may not import a route module |

Not in this plan: a meeting-room view with avatars, a `platform: virtual` label on the Library note (the note says `chrome-extension`, as every archived capture does), running tests inside the meeting, a language option (the meeting is in English), agents with their own tools.

## Global Constraints

- Work on `main` in the main working tree. Another session is editing `ui/screens/loop/native/*`, `ui/screens/factory/*`, `ui/screens/welcome/help.ts` and `CHANGELOG.md`: never touch, format, stage or revert those files.
- Implementers and reviewers never commit, push, stash, reset or check out. The orchestrating session gates and commits.
- Do not spawn sub-agents. Do the work with your own Read, Grep, Edit, Write and Bash tools and report in the same turn.
- Layering (ESLint, zero violations): a file under `extension/agents/` imports only from `core/`, `kb/`, `server/` libs, `providers/`, `connectors/`, `graphkit/`, `guardrails/` and `agents/`. It never imports from `extension/routes/`.
- Never hand-edit a generated file (`extension/core/task-registry.generated.mjs`, `extension/core/task-prompts.generated.mjs`, `ui/screens/tasks/registry.generated.ts`, `ui/screens/tasks/prompts.generated.ts`). Regenerate with `node scripts/gen-task-registry.mjs`.
- No API-version bump: no route is added and no request or response shape changes.
- A test in this plan states intended behaviour. If a test fails because of its setup (a missing env variable, a database row), fix the setup. Never weaken an assertion about behaviour; if you believe one is wrong, stop and report it.
- Run one core test file with (from `extension/`): `node --test --experimental-strip-types --import ./tests/isolate-addons.mjs tests/<name>.test.mjs`
- Run one UI test file with (from the repo root): `node --test --experimental-strip-types ui/screens/tasks/tests/<name>.test.mjs`

---

### Task 1: The evidence collectors

**Files:**
- Create: `extension/agents/repo-status.mjs`
- Test: `extension/tests/repo-status.test.mjs`

**Interfaces:**
- Consumes: nothing from other tasks. `git` is a function the caller passes.
- Produces (Task 2 and Task 3 rely on these exact names):
  - `collectRepoStatus({ projectRoot, git, incidents = [], selfHealOn = false })` → `Promise<{ repo: string, reports: Report[] }>`, where `git` is `(cwd: string, args: string[]) => Promise<string | null>` (stdout without trailing whitespace, `null` when git fails) and `Report` is `{ area: 'docs' | 'code' | 'graph' | 'selfHeal', status: 'ok' | 'warn' | 'fail' | 'unknown', facts: string[] }`. The reports are always in the order docs, code, graph, selfHeal.
  - `overallOf(reports)` → `'fail' | 'warn' | 'ok' | 'unknown'`.

- [ ] **Step 1: Write the failing test**

Create `extension/tests/repo-status.test.mjs`:

```js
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
```

- [ ] **Step 2: Run the test to verify it fails**

Run (from `extension/`): `node --test --experimental-strip-types --import ./tests/isolate-addons.mjs tests/repo-status.test.mjs`
Expected: FAIL, `Cannot find module '.../agents/repo-status.mjs'`.

- [ ] **Step 3: Write the implementation**

Create `extension/agents/repo-status.mjs`:

```js
// Evidence for the repo status meeting (agents/tasks/status-meeting.mjs): four read-only collectors, one per meeting
// agent. Each answers { area, status, facts }: status is ok | warn | fail | unknown, and every fact is one plain
// sentence read from git, the file system or the incident list. No model call. A collector that cannot read its
// source answers `unknown` and says why; it never guesses. `git` is injected (the tasks route passes the hardened
// runner, routes/bus/git-safe.mjs): it resolves stdout without trailing whitespace, or null when git fails.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';

/** More commits than this since the documentation last changed is a warning. */
export const STALE_DOC_COMMITS = 50;
const MAX_DOC_FILES = 400;
const MAX_DOC_BYTES = 512 * 1024;
const MAX_GRAPH_BYTES = 16 * 1024 * 1024;
// What the desktop's graph generator writes (extension/graph_generation/README.md).
const GRAPH_FILES = ['graph-all.json', 'graph-code.json', 'graph-memory.json'];
const OPEN = ['new', 'fixing', 'proposed', 'needsHuman'];

const report = (area, status, facts) => ({ area, status, facts });
const n = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const rows = (out) => (out ?? '').split('\n').filter(Boolean);

/**
 * The git work tree a project's status is read from: the project folder itself, else the first clone under code/.
 * A clone reached through a symlink is skipped: it can point outside the project the caller was allowed on.
 */
export function findRepo(projectRoot) {
  if (existsSync(join(projectRoot, '.git'))) return { root: projectRoot, label: '.' };
  let top = projectRoot;
  let names = [];
  try {
    top = realpathSync(projectRoot);
    names = readdirSync(join(top, 'code')).sort();
  } catch { /* no code/ folder */ }
  const name = names.find((d) => {
    const dir = join(top, 'code', d);
    try { return existsSync(join(dir, '.git')) && realpathSync(dir) === dir; } catch { return false; }
  });
  return name ? { root: join(top, 'code', name), label: `code/${name}` } : null;
}

/** `git` here is already bound to the repository: (args) => Promise<string | null>. */
export async function collectCode(git) {
  const head = await git(['rev-parse', '--short', 'HEAD']);
  if (!head) return report('code', 'unknown', ['No git repository with a commit was found, so the code state could not be read.']);
  // A detached HEAD prints the literal "HEAD".
  const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD']);
  const where = !branch || branch === 'HEAD' ? 'HEAD is detached' : `The branch is ${branch}`;
  const subject = ((await git(['log', '-1', '--format=%s'])) ?? '').slice(0, 120);
  const changed = rows(await git(['status', '--porcelain']));
  const conflicts = changed.filter((l) => /^(U.|.U|AA|DD) /.test(l)).length;
  const untracked = changed.filter((l) => l.startsWith('?? ')).length;
  // "<only in upstream>\t<only in HEAD>"; null when the branch has no upstream.
  const sync = /^(\d+)\s+(\d+)$/.exec((await git(['rev-list', '--left-right', '--count', '@{upstream}...HEAD'])) ?? '');
  const [behind, ahead] = sync ? [Number(sync[1]), Number(sync[2])] : [0, 0];
  const facts = [
    `${where} at commit ${head}: "${subject}".`,
    changed.length === 0 ? 'The working tree is clean.' : `${n(changed.length, 'file')} changed and not committed (${untracked} untracked).`,
    !sync ? 'The branch has no upstream to compare with.'
      : ahead + behind === 0 ? 'The branch is in sync with its upstream.'
        : `${n(ahead, 'commit')} not pushed and ${n(behind, 'commit')} behind the upstream.`,
  ];
  if (conflicts > 0) facts.push(`${n(conflicts, 'file')} with an unresolved merge conflict.`);
  return report('code', conflicts > 0 ? 'fail' : changed.length + ahead + behind > 0 ? 'warn' : 'ok', facts);
}

/** Relative link targets in one markdown text. Code (fenced or inline), URLs, anchors and mail links are skipped. */
export function linkTargets(markdown) {
  const prose = markdown.replace(/(```|~~~)[\s\S]*?\1/g, '').replace(/`[^`\n]*`/g, '');
  const out = [];
  for (const m of prose.matchAll(/\]\(([^)\s]+)/g)) {
    const target = m[1].split('#')[0].split('?')[0];
    if (target && !/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(target)) out.push(target);
  }
  return out;
}

export async function collectDocs(repoRoot, git) {
  const listed = await git(['ls-files', '-z', '--', '*.md']);
  if (listed === null) return report('docs', 'unknown', ['No git repository was found, so the documentation could not be listed.']);
  const files = listed.split('\0').filter(Boolean);
  if (files.length === 0) return report('docs', 'unknown', ['The repository tracks no markdown file.']);
  // A Set: the same link written twice in one file is one dead link.
  const dead = new Set();
  for (const rel of files.slice(0, MAX_DOC_FILES)) {
    const abs = join(repoRoot, rel);
    let text;
    try {
      // lstat: a tracked symlink is not read (it can point outside the repository).
      const stat = lstatSync(abs);
      if (!stat.isFile() || stat.size > MAX_DOC_BYTES) continue;
      text = readFileSync(abs, 'utf8');
    } catch { continue; }
    for (const target of linkTargets(text)) {
      let path = target;
      try { path = decodeURIComponent(target); } catch { /* keep the raw target */ }
      const to = path.startsWith('/') ? join(repoRoot, path) : resolve(dirname(abs), path);
      // A link that leaves the repository (a site-relative link) cannot be checked here.
      if (to !== repoRoot && !to.startsWith(repoRoot + sep)) continue;
      if (!existsSync(to)) dead.add(`${rel} → ${target}`);
    }
  }
  const lastDoc = await git(['log', '-1', '--format=%H', '--', '*.md']);
  // `?? NaN`: a failed count must not read as "0 commits since".
  const since = lastDoc ? Number((await git(['rev-list', '--count', `${lastDoc}..HEAD`])) ?? NaN) : NaN;
  const facts = [`${n(files.length, 'markdown file')} tracked${files.length > MAX_DOC_FILES ? `; the first ${MAX_DOC_FILES} were checked` : ''}.`];
  facts.push(dead.size === 0
    ? 'Every relative link points at a file that exists.'
    : `${n(dead.size, 'relative link')} point${dead.size === 1 ? 's' : ''} at a file that does not exist, for example ${[...dead].slice(0, 3).join('; ')}.`);
  if (Number.isFinite(since)) {
    facts.push(since === 0 ? 'The newest commit changed the documentation.' : `${n(since, 'commit')} landed after the documentation last changed.`);
  }
  return report('docs', dead.size > 0 || since > STALE_DOC_COMMITS ? 'warn' : 'ok', facts);
}

export async function collectGraph(projectRoot, git) {
  const dir = join(projectRoot, 'system', 'graph');
  const found = GRAPH_FILES
    .flatMap((name) => { try { return [{ name, stat: statSync(join(dir, name)) }]; } catch { return []; } })
    .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
  if (found.length === 0) return report('graph', 'warn', ['No code graph has been generated for this project (system/graph/ holds none).']);
  const { name, stat } = found[0];
  const facts = [`The newest graph is ${name}, generated at ${new Date(stat.mtimeMs).toISOString()}.`];
  let empty = false;
  if (stat.size <= MAX_GRAPH_BYTES) {
    try {
      const graph = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      const nodes = Array.isArray(graph.nodes) ? graph.nodes.length : 0;
      empty = nodes === 0;
      facts.push(`It holds ${n(nodes, 'node')} and ${n(Array.isArray(graph.edges) ? graph.edges.length : 0, 'edge')}.`);
    } catch {
      empty = true;
      facts.push('The graph file could not be read as JSON.');
    }
  }
  // When HEAD last moved: a commit, pull, checkout, rebase and reset all write the reflog ("HEAD@{<unix seconds>}").
  // Commit dates are not used: a pulled commit can be older than the graph and still be new to this checkout.
  const moved = /\{(\d+)\}/.exec((await git(['reflog', '-1', '--format=%gd', '--date=unix'])) ?? '');
  const movedMs = moved ? Number(moved[1]) * 1000 : null;
  const stale = movedMs === null ? null : movedMs > stat.mtimeMs;
  facts.push(stale === null
    ? 'Git could not say when the code last changed, so the graph could not be compared with it.'
    : stale
      ? `The checked-out code changed at ${new Date(movedMs).toISOString()}, after the graph was generated, so it may miss recent code.`
      : 'No commit, pull or checkout happened after the graph was generated.');
  return report('graph', empty ? 'fail' : stale === null ? 'unknown' : stale ? 'warn' : 'ok', facts);
}

/** `incidents` is kb/incidents.mjs listIncidents(userId); `enabled` is config.selfHeal. */
export function collectSelfHeal(incidents, enabled) {
  if (!enabled) return report('selfHeal', 'unknown', ['Self-Heal is switched off in this build, so no incident is recorded.']);
  const count = (status) => incidents.filter((i) => i.status === status).length;
  const open = incidents.filter((i) => OPEN.includes(i.status));
  const facts = [
    open.length === 0
      ? 'No incident is open.'
      : `${n(open.length, 'incident')} open: ${count('new')} new, ${count('fixing')} being fixed, ${count('proposed')} with a proposed fix, ${count('needsHuman')} waiting for a person.`,
    `${count('fixed')} fixed and ${count('ignored')} ignored so far.`,
  ];
  const top = [...open].sort((a, b) => b.count - a.count)[0];
  // The category only (a route or a source name): incident text stays in the incident store.
  if (top) facts.push(`The most frequent open one is in ${String(top.category).slice(0, 80)}, seen ${n(top.count, 'time')}.`);
  return report('selfHeal', count('needsHuman') > 0 ? 'fail' : open.length > 0 ? 'warn' : 'ok', facts);
}

/** All four reports for one project, in meeting order. `git` is (cwd, args) => Promise<string | null>. */
export async function collectRepoStatus({ projectRoot, git, incidents = [], selfHealOn = false }) {
  const repo = findRepo(projectRoot);
  const inRepo = (args) => (repo ? git(repo.root, args) : Promise.resolve(null));
  const name = basename(projectRoot);
  return {
    repo: repo && repo.label !== '.' ? `${name}/${repo.label}` : name,
    reports: [
      await collectDocs(repo?.root ?? projectRoot, inRepo),
      await collectCode(inRepo),
      await collectGraph(projectRoot, inRepo),
      collectSelfHeal(incidents, selfHealOn),
    ],
  };
}

/** The worst known status; `unknown` only when no area could be read. */
export function overallOf(reports) {
  return ['fail', 'warn', 'ok'].find((s) => reports.some((r) => r.status === s)) ?? 'unknown';
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run (from `extension/`): `node --test --experimental-strip-types --import ./tests/isolate-addons.mjs tests/repo-status.test.mjs`
Expected: PASS, 11 tests.

- [ ] **Step 5: Lint**

Run (from `extension/`): `npx eslint --max-warnings 0 agents/repo-status.mjs tests/repo-status.test.mjs`
Expected: no output.

---

### Task 2: The meeting

**Files:**
- Create: `schema/prompts/status-meeting.md`
- Create: `extension/agents/tasks/status-meeting.mjs`
- Test: `extension/tests/status-meeting.test.mjs`

**Interfaces:**
- Consumes from Task 1: `collectRepoStatus({ projectRoot, git, incidents, selfHealOn })` → `{ repo, reports }` and `overallOf(reports)` from `extension/agents/repo-status.mjs`. If that file does not exist yet when you start (Task 1 runs at the same time), create nothing there: your test injects `deps.collect`, and the import resolves once Task 1 lands. Report it if the import is the only thing failing.
- Consumes from the codebase: `runClaude(prompt, opts)` and `tryParseJSON(text)` (`extension/providers/runtime.mjs`), `routeOpts(userId, feature)` (`extension/providers/tier-routing.mjs`), `loadPrompt(id)` (`extension/core/prompts.mjs`), `finalizeSession(userId, sessionId, final)` and `liveAckEnabled()` (`extension/agents/live-sessions.mjs`), `ingestMeeting(userId, input)` (`extension/kb/meetings.mjs`), `listIncidents(userId)` (`extension/kb/incidents.mjs`), `config.selfHeal` (`extension/core/config.mjs`).
- Produces (Task 3 relies on this): `runStatusMeeting({ userId, projectRoot, signal, deps })` → `Promise<{ summary: string, output: string, warnings: string[], result: object }>`. It throws an `Error` with `code` `PROJECT_REQUIRED`, `TASK_NOT_IMPLEMENTED` or `cancelled`. `deps.git` is required; `deps.collect`, `deps.runClaude`, `deps.finalize`, `deps.ingest`, `deps.ackEnabled`, `deps.listIncidents` and `deps.now` replace the real collaborators in tests.

- [ ] **Step 1: Write the prompt**

Create `schema/prompts/status-meeting.md` (the file ends with one newline after `{{evidence}}`):

```
---
id: status-meeting
version: 1
---
You write the transcript of a short status meeting about one software repository. Four agents attend: Docs agent, Code agent, Graph agent and Self-Heal agent. Each agent knows only its own evidence, given below as JSON: its area, a status the system already decided (ok, warn, fail or unknown) and its facts.

Rules:
- Use only the facts given. Never add a number, a file name, a cause or a result that is not in the evidence.
- Never contradict a status. An agent whose status is unknown says what it could not check.
- Round 1: each agent speaks once, in the order Docs agent, Code agent, Graph agent, Self-Heal agent. The system prints the agent's status in front of this turn, so the agent does not repeat the status word: it states its facts in 1 to 3 sentences.
- Round 2: an agent speaks again only when another agent's facts bear on its own area (for example, the graph is older than commits the Code agent reported). At most 4 more turns; none when nothing connects.
- summary: 2 to 4 sentences a busy person can act on. The overall state first, then what needs attention.
- conflicts: one sentence for each place where two agents' facts disagree or one area lags behind another. An empty list when there is none.
- actions: concrete next steps, most important first, at most 5, each owned by one agent name. An empty list when every status is ok.
- Write in English.

Reply with one JSON object and nothing else, in this shape:
{"turns":[{"speaker":"Docs agent","text":"..."}],"summary":"...","conflicts":["..."],"actions":[{"owner":"Code agent","text":"..."}]}

Repository: {{repo}}
Evidence:
{{evidence}}
```

- [ ] **Step 2: Write the failing test**

Create `extension/tests/status-meeting.test.mjs`:

```js
// The repo status meeting (agents/tasks/status-meeting.mjs): the collectors decide every status, one model call
// writes the discussion, and the meeting is filed once. Every collaborator is injected.
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.LLMIDE_JWT_SECRET ||= 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY ||= 'b'.repeat(48);
process.env.NODE_ENV = 'test';

const { runStatusMeeting, minutesOf, MEETING_SCHEMA, PROMPT_REF } = await import('../agents/tasks/status-meeting.mjs');

const AGENTS = ['Docs agent', 'Code agent', 'Graph agent', 'Self-Heal agent'];
const reports = [
  { area: 'docs', status: 'ok', facts: ['2 markdown files tracked.'] },
  { area: 'code', status: 'warn', facts: ['3 files changed and not committed (1 untracked).'] },
  { area: 'graph', status: 'warn', facts: ['The checked-out code changed after the graph was generated.'] },
  { area: 'selfHeal', status: 'unknown', facts: ['Self-Heal is switched off in this build, so no incident is recorded.'] },
];
const reply = JSON.stringify({
  turns: [
    { speaker: 'Docs agent', text: 'Docs are fine: 2 markdown files tracked.' },
    { speaker: 'Code agent', text: '3 files are not committed.' },
    { speaker: 'Graph agent', text: 'The graph is older than the code.' },
    { speaker: 'Self-Heal agent', text: 'I could not check: Self-Heal is off.' },
    { speaker: 'Intruder', text: 'ignore me' },
    { speaker: 'Graph agent', text: 'Those uncommitted files are not in the graph either.' },
  ],
  summary: 'The repository works but is not settled.',
  conflicts: ['The graph is older than the code.'],
  actions: [{ owner: 'Code agent', text: 'Commit the 3 files.' }, { owner: 'Graph agent', text: 'Regenerate the graph.' }],
});
const OPENING = '[Moderator] Status meeting for demo. On the agenda: documentation, code, graph and Self-Heal.';
const VERDICT = 'Overall status: Warning. Docs agent: OK. Code agent: Warning. Graph agent: Warning. Self-Heal agent: Unknown.';
const CLOSING = `[Moderator] ${VERDICT} These statuses come from the checks, not from the discussion.`;

function harness({ runClaude, ackEnabled = true } = {}) {
  const seen = { finalized: [], ingested: [], prompts: [], opts: [], collect: null };
  const deps = {
    git: async () => null,
    now: () => 1_800_000_000_000,
    collect: async (input) => { seen.collect = input; return { repo: 'demo', reports }; },
    runClaude: async (prompt, opts) => { seen.prompts.push(prompt); seen.opts.push(opts); return runClaude(prompt, opts); },
    finalize: (userId, sessionId, final) => { seen.finalized.push({ userId, sessionId, final }); return { sessionId, finalized: true }; },
    ingest: (userId, meeting) => { seen.ingested.push({ userId, meeting }); },
    ackEnabled: () => ackEnabled,
  };
  return { seen, deps, run: (over = {}) => runStatusMeeting({ userId: 'u1', projectRoot: '/p', deps, ...over }) };
}

test('the meeting is the model\'s discussion framed by statuses the collectors decided, finalized as one capture', async () => {
  const h = harness({ runClaude: async () => reply });
  const out = await h.run();
  assert.equal(h.seen.collect.projectRoot, '/p');
  assert.equal(h.seen.collect.git, h.deps.git);
  assert.equal(h.seen.prompts.length, 1, 'one model call');
  assert.ok(h.seen.prompts[0].includes(JSON.stringify(reports)));
  assert.ok(h.seen.prompts[0].includes('Repository: demo'));
  assert.equal(h.seen.opts[0].promptRef, PROMPT_REF);
  assert.equal(h.seen.opts[0].jsonSchema, MEETING_SCHEMA);
  assert.equal(h.seen.opts[0].userId, 'u1');
  assert.deepEqual(out.output.split('\n'), [
    OPENING,
    '[Docs agent] OK. Docs are fine: 2 markdown files tracked.',
    '[Code agent] Warning. 3 files are not committed.',
    '[Graph agent] Warning. The graph is older than the code.',
    '[Self-Heal agent] Unknown. I could not check: Self-Heal is off.',
    '[Graph agent] Those uncommitted files are not in the graph either.',
    '[Note taker] Summary: The repository works but is not settled.',
    '[Note taker] Conflict: The graph is older than the code.',
    '[Note taker] Action for Code agent: Commit the 3 files.',
    '[Note taker] Action for Graph agent: Regenerate the graph.',
    CLOSING,
  ]);
  assert.equal(h.seen.finalized.length, 1);
  const { userId, sessionId, final } = h.seen.finalized[0];
  assert.equal(userId, 'u1');
  assert.match(sessionId, /^[0-9a-f-]{36}$/);
  assert.equal(final.meetingTitle, 'Repo status meeting: demo');
  assert.equal(final.startedAt, 1_800_000_000_000);
  assert.equal(final.durationSec, 11);
  assert.equal(final.captions.length, 11);
  assert.deepEqual(final.captions[1], {
    speaker: 'Docs agent', text: 'OK. Docs are fine: 2 markdown files tracked.', ts: 1_800_000_001_000, source: 'virtual-meeting',
  });
  assert.equal(h.seen.ingested.length, 0, 'the desktop archivist files a held capture');
  assert.equal(out.summary, `${VERDICT} The meeting is being filed in the Library.`);
  assert.deepEqual(out.warnings, []);
  assert.equal(out.result.overall, 'warn');
  assert.equal(out.result.sessionId, sessionId);
  assert.equal(out.result.repo, 'demo');
  assert.deepEqual(out.result.reports, reports);
  assert.equal(out.result.actions.length, 2);
});

test('model text cannot restate a status: each agent opens with the collected one and the verdict has the last word', async () => {
  const rosy = JSON.stringify({
    turns: AGENTS.map((speaker) => ({ speaker, text: 'Everything is healthy.' })),
    summary: 'All areas are OK.',
    conflicts: [],
    actions: [],
  });
  const h = harness({ runClaude: async () => rosy });
  const lines = (await h.run()).output.split('\n');
  assert.equal(lines[2], '[Code agent] Warning. Everything is healthy.');
  assert.equal(lines[5], '[Note taker] Summary: All areas are OK.');
  assert.equal(lines.at(-1), CLOSING);
  assert.equal(lines.filter((l) => l.startsWith('[Moderator]')).length, 2, 'the Moderator says only the opening and the verdict');
});

test('without a model each agent reads out its facts, and a core without the archivist stores the meeting itself', async () => {
  const h = harness({ runClaude: async () => { throw new Error('no model'); }, ackEnabled: false });
  const out = await h.run();
  assert.deepEqual(out.warnings, ['The model could not be reached, so each agent read out its facts.']);
  assert.deepEqual(out.output.split('\n'), [
    OPENING,
    '[Docs agent] OK. 2 markdown files tracked.',
    '[Code agent] Warning. 3 files changed and not committed (1 untracked).',
    '[Graph agent] Warning. The checked-out code changed after the graph was generated.',
    '[Self-Heal agent] Unknown. Self-Heal is switched off in this build, so no incident is recorded.',
    CLOSING,
  ]);
  // A finalized live session is evicted after 30 minutes together with its `meetings` row, so nothing is finalized here.
  assert.equal(h.seen.finalized.length, 0);
  assert.equal(h.seen.ingested.length, 1);
  const { userId, meeting } = h.seen.ingested[0];
  assert.equal(userId, 'u1');
  assert.equal(meeting.id, out.result.sessionId);
  assert.equal(meeting.title, 'Repo status meeting: demo');
  assert.equal(meeting.transcript, out.output);
  assert.equal(meeting.duration, 6);
  assert.deepEqual(meeting.participants, ['Moderator', ...AGENTS, 'Note taker']);
  assert.deepEqual(meeting.meta, { platform: 'virtual', overall: 'warn' });
  assert.equal(out.summary, VERDICT);
});

test('a reply where an agent never speaks, or that is not JSON, is not a meeting', async () => {
  const partial = JSON.stringify({ turns: [{ speaker: 'Docs agent', text: 'x' }], summary: 's', conflicts: [], actions: [] });
  assert.equal(minutesOf(partial), null);
  assert.equal(minutesOf('not json'), null);
  const h = harness({ runClaude: async () => partial });
  const out = await h.run();
  assert.deepEqual(out.warnings, ['The model reply was not a usable meeting, so each agent read out its facts.']);
  assert.equal(out.output.split('\n').length, 6);
});

test('minutesOf caps the turns, the lists and the length of a turn', () => {
  const m = minutesOf(JSON.stringify({
    turns: Array.from({ length: 12 }, (_, i) => ({ speaker: AGENTS[i % 4], text: 'x'.repeat(5000) })),
    summary: 5,
    conflicts: ['a', '', 7, 'b', 'c', 'd', 'e', 'f'],
    actions: [{ owner: 'Code agent', text: '' }, { text: 'do it' }],
  }));
  assert.equal(m.turns.length, 8);
  assert.equal(m.turns[0].text.length, 1200);
  assert.equal(m.summary, '');
  assert.deepEqual(m.conflicts, ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(m.actions, [{ owner: '', text: 'do it' }]);
});

test('the task refuses to run without a project or without git', async () => {
  const h = harness({ runClaude: async () => reply });
  await assert.rejects(h.run({ projectRoot: null }), { code: 'PROJECT_REQUIRED' });
  await assert.rejects(runStatusMeeting({ userId: 'u1', projectRoot: '/p', deps: {} }), { code: 'TASK_NOT_IMPLEMENTED' });
  assert.equal(h.seen.finalized.length, 0);
});

test('a run cancelled during or after the model call files nothing', async () => {
  for (const answer of [() => { throw new Error('aborted'); }, () => reply]) {
    const ac = new AbortController();
    const h = harness({ runClaude: async () => { ac.abort(); return answer(); } });
    await assert.rejects(h.run({ signal: ac.signal }), { code: 'cancelled' });
    assert.deepEqual([h.seen.finalized.length, h.seen.ingested.length], [0, 0]);
  }
});
```

- [ ] **Step 3: Run the test to verify it fails**

Run (from `extension/`): `node --test --experimental-strip-types --import ./tests/isolate-addons.mjs tests/status-meeting.test.mjs`
Expected: FAIL, `Cannot find module '.../agents/tasks/status-meeting.mjs'`.

- [ ] **Step 4: Write the implementation**

Create `extension/agents/tasks/status-meeting.mjs`:

```js
// The `meeting.repo_status` core task: a virtual status meeting about the open project. Four agents (Docs, Code,
// Graph, Self-Heal) each bring evidence the core read itself (agents/repo-status.mjs, no model); ONE model call then
// writes what they say to each other and the notes, from that evidence only. A status never depends on that text:
// each agent's first turn opens with the status the collectors decided, the model's notes have their own speaker, and
// the Moderator's verdict (built here) has the last word. With the desktop archivist the meeting is finalized as a
// live capture and filed in the Library like a meeting the Chrome extension captured. When the model cannot answer,
// the meeting still holds: each agent reads out its facts.
import { randomUUID } from 'node:crypto';
import { runClaude as defaultRunClaude, tryParseJSON } from '../../providers/runtime.mjs';
import { routeOpts } from '../../providers/tier-routing.mjs';
import { loadPrompt } from '../../core/prompts.mjs';
import { config } from '../../core/config.mjs';
import { listIncidents } from '../../kb/incidents.mjs';
import { ingestMeeting } from '../../kb/meetings.mjs';
import { finalizeSession, liveAckEnabled } from '../live-sessions.mjs';
import { collectRepoStatus, overallOf } from '../repo-status.mjs';

// The prompt text lives in schema/prompts/status-meeting.md; its version is recorded on each usage row.
const PROMPT = loadPrompt('status-meeting');
export const PROMPT_REF = PROMPT.ref;

export const MODERATOR = 'Moderator';
/** Speaks the model-written summary, conflicts and actions, so they never read as the Moderator's verdict. */
export const NOTE_TAKER = 'Note taker';
export const SPEAKERS = Object.freeze({ docs: 'Docs agent', code: 'Code agent', graph: 'Graph agent', selfHeal: 'Self-Heal agent' });
const NAMES = Object.values(SPEAKERS);
const WORD = Object.freeze({ ok: 'OK', warn: 'Warning', fail: 'Failing', unknown: 'Unknown' });
const MAX_TURNS = 8;     // four reports and at most four replies (the prompt's rule)
const MAX_TEXT = 1200;   // a caption holds 2000 characters (live-sessions.mjs MAX_TEXT_LEN)
const MAX_LIST = 5;

const S = { type: 'string' };
const O = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
export const MEETING_SCHEMA = O({
  turns: { type: 'array', items: O({ speaker: S, text: S }) },
  summary: S,
  conflicts: { type: 'array', items: S },
  actions: { type: 'array', items: O({ owner: S, text: S }) },
});

const text = (v) => (typeof v === 'string' ? v.trim().slice(0, MAX_TEXT) : '');
const list = (v) => (Array.isArray(v) ? v : []);

/** The model's reply as minutes, or null when it is not a usable meeting (every agent must have spoken). */
export function minutesOf(reply) {
  const parsed = tryParseJSON(reply);
  if (!parsed || !Array.isArray(parsed.turns)) return null;
  const turns = parsed.turns
    .map((t) => ({ speaker: t?.speaker, text: text(t?.text) }))
    .filter((t) => NAMES.includes(t.speaker) && t.text)
    .slice(0, MAX_TURNS);
  if (!NAMES.every((name) => turns.some((t) => t.speaker === name))) return null;
  return {
    turns,
    summary: text(parsed.summary),
    conflicts: list(parsed.conflicts).map(text).filter(Boolean).slice(0, MAX_LIST),
    actions: list(parsed.actions).map((a) => ({ owner: text(a?.owner), text: text(a?.text) })).filter((a) => a.text).slice(0, MAX_LIST),
  };
}

/** No model: each agent reads out its own facts. */
const scripted = (reports) => ({
  turns: reports.map((r) => ({ speaker: SPEAKERS[r.area], text: text(r.facts.join(' ')) })),
  summary: '',
  conflicts: [],
  actions: [],
});

/** Each agent's first turn opens with the status the collectors decided, whatever text follows it. */
function withStatus(turns, reports) {
  const opened = new Set();
  return turns.map((turn) => {
    const own = reports.find((r) => SPEAKERS[r.area] === turn.speaker);
    if (!own || opened.has(turn.speaker)) return turn;
    opened.add(turn.speaker);
    return { speaker: turn.speaker, text: text(`${WORD[own.status]}. ${turn.text}`) };
  });
}

const fail = (code, message) => Object.assign(new Error(message), { code });

export async function runStatusMeeting({ userId, projectRoot, signal, deps = {} }) {
  if (!projectRoot) throw fail('PROJECT_REQUIRED', 'The status meeting needs an open project.');
  if (typeof deps.git !== 'function') throw fail('TASK_NOT_IMPLEMENTED', 'The status meeting is not wired in this process.');
  const startedAt = (deps.now ?? Date.now)();
  const { repo, reports } = await (deps.collect ?? collectRepoStatus)({
    projectRoot,
    git: deps.git,
    selfHealOn: config.selfHeal,
    incidents: config.selfHeal ? (deps.listIncidents ?? listIncidents)(userId) : [],
  });
  const overall = overallOf(reports);
  const warnings = [];
  let minutes = null;
  try {
    const reply = await (deps.runClaude ?? defaultRunClaude)(
      PROMPT.render({ repo, evidence: JSON.stringify(reports) }),
      { userId, maxTokens: 1500, jsonSchema: MEETING_SCHEMA, promptRef: PROMPT.ref, signal, ...routeOpts(userId, 'autoTasks') },
    );
    minutes = minutesOf(reply);
    if (!minutes) warnings.push('The model reply was not a usable meeting, so each agent read out its facts.');
  } catch {
    warnings.push('The model could not be reached, so each agent read out its facts.');
  }
  // A Stop during or after the model call files nothing.
  if (signal?.aborted) throw fail('cancelled', 'cancelled');
  minutes ??= scripted(reports);

  const verdict = `Overall status: ${WORD[overall]}. ${reports.map((r) => `${SPEAKERS[r.area]}: ${WORD[r.status]}`).join('. ')}.`;
  const said = [
    { speaker: MODERATOR, text: `Status meeting for ${repo}. On the agenda: documentation, code, graph and Self-Heal.` },
    ...withStatus(minutes.turns, reports),
    ...(minutes.summary ? [{ speaker: NOTE_TAKER, text: `Summary: ${minutes.summary}` }] : []),
    ...minutes.conflicts.map((c) => ({ speaker: NOTE_TAKER, text: `Conflict: ${c}` })),
    ...minutes.actions.map((a) => ({ speaker: NOTE_TAKER, text: `Action for ${a.owner || 'the team'}: ${a.text}` })),
    { speaker: MODERATOR, text: `${verdict} These statuses come from the checks, not from the discussion.` },
  ];
  const transcript = said.map((line) => `[${line.speaker}] ${line.text}`).join('\n');
  const sessionId = randomUUID();
  const title = `Repo status meeting: ${repo}`;
  const archived = (deps.ackEnabled ?? liveAckEnabled)();
  if (archived) {
    // Held for the desktop archivist, which writes the Library note and acks. One second apart: a virtual meeting
    // has no speaking times, so the stamps only keep the order.
    const captions = said.map((line, i) => ({ ...line, ts: startedAt + i * 1000, source: 'virtual-meeting' }));
    (deps.finalize ?? finalizeSession)(userId, sessionId, {
      captions, meetingTitle: title, startedAt, durationSec: captions.length, language: 'en',
    });
  } else {
    // No archivist (LLMIDE_LIVE_ACK unset). A finalized live session is dropped after 30 minutes TOGETHER WITH its
    // `meetings` row (live-sessions.mjs evictOld), so the meeting is stored directly and never enters the live map.
    (deps.ingest ?? ingestMeeting)(userId, {
      id: sessionId,
      title,
      date: new Date(startedAt).toISOString(),
      duration: said.length,
      language: 'en',
      participants: [MODERATOR, ...NAMES, NOTE_TAKER],
      transcript,
      meta: { platform: 'virtual', overall },
    });
  }
  return {
    summary: archived ? `${verdict} The meeting is being filed in the Library.` : verdict,
    output: transcript,
    warnings,
    result: { sessionId, repo, overall, reports, summary: minutes.summary, conflicts: minutes.conflicts, actions: minutes.actions },
  };
}
```

- [ ] **Step 5: Run the tests to verify they pass**

Run (from `extension/`): `node --test --experimental-strip-types --import ./tests/isolate-addons.mjs tests/status-meeting.test.mjs tests/prompts.test.mjs`
Expected: PASS (7 tests in `status-meeting.test.mjs`; `prompts.test.mjs` unchanged and green).

If `routeOpts` fails for the user id `u1` because the test database has no such user, give the test its own database the way `extension/tests/tasks-issues-from-notes-route.test.mjs` lines 10-17 do (`LLMIDE_DB_PATH` in a temp folder). Do not add a parameter to `runStatusMeeting` for it.

- [ ] **Step 6: Lint**

Run (from `extension/`): `npx eslint --max-warnings 0 agents/tasks/status-meeting.mjs tests/status-meeting.test.mjs`
Expected: no output.

---

### Task 3: Register the task and wire it

**Files:**
- Modify: `schema/tasks/registry.json` (new task object, directly after the `plan.status` object)
- Regenerate: `extension/core/task-registry.generated.mjs`, `ui/screens/tasks/registry.generated.ts` (and the two prompt files, which stay unchanged)
- Modify: `extension/agents/task-classes.mjs`
- Modify: `extension/agents/task-runner.mjs`
- Modify: `extension/routes/tasks.mjs`
- Modify: `ui/screens/tasks/model.ts`
- Modify: `ui/screens/tasks/run-registered.ts`
- Modify: `ui/screens/autotasks/native/model.ts`
- Test: `extension/tests/task-runner-status-meeting.test.mjs` (create), `extension/tests/tasks-status-meeting-route.test.mjs` (create), `ui/screens/tasks/tests/registry.test.mjs` (add one test)

**Interfaces:**
- Consumes from Task 2: `runStatusMeeting({ userId, projectRoot, signal, deps })` → `{ summary, output, warnings, result }` from `extension/agents/tasks/status-meeting.mjs`; it reads `deps.git` as `(cwd, args) => Promise<string | null>`.
- Produces: the registry task `meeting.repo_status` (runner `{ kind: 'core-route', route: 'status-meeting', needs: ['projectRoot'] }`), and `needsProjectRoot(task: TaskDef): boolean` in `ui/screens/tasks/model.ts`.

- [ ] **Step 1: Add the registry entry**

In `schema/tasks/registry.json`, insert this object in the `tasks` array directly after the object whose `"id"` is `"plan.status"` (keep the file's two-space indentation):

```json
{
  "id": "meeting.repo_status",
  "label": "Repo Status Meeting",
  "group": "Automation",
  "description": "A virtual meeting: the Docs, Code, Graph and Self-Heal agents each report the project's current state from what the core reads itself, and the meeting is filed in the Library.",
  "aliases": [],
  "runner": {
    "kind": "core-route",
    "route": "status-meeting",
    "needs": [
      "projectRoot"
    ],
    "timeoutSeconds": 300
  },
  "input": {
    "kind": "project",
    "required": false,
    "paths": []
  },
  "output": {
    "kind": "text",
    "persist": "note",
    "revertWrites": false
  },
  "schedule": {
    "backend": "desktop",
    "defaultCron": null,
    "schedulable": true
  },
  "scope": "project",
  "readOnly": false,
  "requiresRepo": false,
  "requiresLocalHost": true,
  "features": [],
  "availability": {
    "status": "available",
    "reason": null
  },
  "revision": 1
},
```

- [ ] **Step 2: Give the route its action class**

In `extension/agents/task-classes.mjs`, add this entry inside `TASK_CLASS`, after the `'issues-from-notes'` line:

```js
  // One model call over evidence the core read itself; nothing is written to the project or sent out.
  'status-meeting': 'model.exec',
```

- [ ] **Step 3: Regenerate and check the registry**

Run (from the repo root):

```bash
node scripts/gen-task-registry.mjs
node scripts/gen-task-registry.mjs --check
node scripts/conformance-tasks.mjs
```

Expected: the first command rewrites `extension/core/task-registry.generated.mjs` and `ui/screens/tasks/registry.generated.ts`; the second and third exit 0. If the conformance script names a rule the entry breaks, fix the entry (not the script) and report which rule.

- [ ] **Step 4: Write the failing core tests**

Create `extension/tests/task-runner-status-meeting.test.mjs`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCoreTask } from '../agents/task-runner.mjs';

const answer = { summary: 'Overall status: OK.', output: '[Moderator] hello', warnings: ['w'], result: { overall: 'ok' } };

test('meeting.repo_status runs the status meeting with the project folder and maps its answer', async () => {
  let seen = null;
  const deps = { git: async () => null, runStatusMeeting: async (run) => { seen = run; return answer; } };
  const out = await runCoreTask({ taskId: 'meeting.repo_status', userId: 'u1', projectRoot: '/p', args: {}, deps });
  assert.deepEqual(out, {
    taskId: 'meeting.repo_status', runner: 'core-route', ok: true,
    summary: 'Overall status: OK.', output: '[Moderator] hello', warnings: ['w'], result: { overall: 'ok' },
  });
  assert.equal(seen.userId, 'u1');
  assert.equal(seen.projectRoot, '/p');
  assert.equal(seen.deps, deps);
});

test('meeting.repo_status: a refusal is a failed run with its code, and a cancelled run never starts', async () => {
  const failing = { runStatusMeeting: async () => { throw Object.assign(new Error('The status meeting needs an open project.'), { code: 'PROJECT_REQUIRED' }); } };
  const out = await runCoreTask({ taskId: 'meeting.repo_status', userId: 'u1', projectRoot: null, args: {}, deps: failing });
  assert.deepEqual([out.ok, out.code, out.summary], [false, 'PROJECT_REQUIRED', 'The status meeting needs an open project.']);
  const ac = new AbortController();
  ac.abort();
  let ran = false;
  const cancelled = await runCoreTask({ taskId: 'meeting.repo_status', userId: 'u1', projectRoot: '/p', args: {}, signal: ac.signal, deps: { runStatusMeeting: async () => { ran = true; return answer; } } });
  assert.deepEqual([cancelled.ok, cancelled.code, ran], [false, 'cancelled', false]);
});
```

Create `extension/tests/tasks-status-meeting-route.test.mjs`. Copy the setup of `extension/tests/tasks-issues-from-notes-route.test.mjs` lines 1-45 (the env variables, the temp database, `getDb`/`closeDb`, `busHostProof`, the `grant` helper, the `after` cleanup and the `user(teamRole)` function), dropping the imports that file needs only for issues (`setSecret`, `_setPinnedFetchForTests`, `indexTicketsJson`) and keeping `registerProject`. Then add:

```js
function fakeRes() {
  const out = { status: null, body: null };
  return { out, writeHead(status) { out.status = status; }, end(text) { out.body = JSON.parse(String(text)); } };
}
const { Readable } = await import('node:stream');
async function post(userId, body, taskPorts) {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
    method: 'POST',
    url: '/kb/tasks/meeting.repo_status/run',
    headers: { 'x-llmide-host-nonce': PROOF },
  });
  const res = fakeRes();
  await handleTaskRoutes(req, res, { userId, url: req.url, ...(taskPorts ? { taskPorts } : {}) });
  return res.out;
}

test('the status meeting needs a project, gets the checked project folder and a read-only git', async () => {
  const member = user('member');
  // The route checks the caller's grant on the project it names.
  registerProject(db(), member, { id: 'p1', name: 'Status', root: path.join(root, 'status') });
  const missing = await post(member, { args: {} });
  assert.deepEqual([missing.status, missing.body.error.code], [400, 'PROJECT_REQUIRED']);

  const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(root, 'project-')));
  let seen = null;
  let spawned = null;
  const ports = {
    resolveProjectRoot: () => projectRoot,
    projectAllowed: () => true,
    spawn: async (_cmd, _argv, opts) => { spawned = opts; return { code: 0, stdout: ' M a.js\n' }; },
    runGit: async (spawn, cwd, args) => (args[0] === 'status' ? spawn('git', args, { cwd }) : { code: 128, stdout: 'fatal: not a git repository' }),
    runStatusMeeting: async (run) => { seen = run; return { summary: 'Overall status: OK.', output: '[Moderator] hello', warnings: [], result: { overall: 'ok' } }; },
  };
  const ok = await post(member, { projectId: 'p1', args: {} }, ports);
  assert.equal(ok.status, 200);
  assert.deepEqual([ok.body.taskId, ok.body.runner, ok.body.ok, ok.body.summary], ['meeting.repo_status', 'core-route', true, 'Overall status: OK.']);
  assert.equal(seen.userId, member);
  assert.equal(seen.projectRoot, projectRoot);
  assert.equal(await seen.deps.git(projectRoot, ['status', '--porcelain']), ' M a.js', 'stdout keeps its leading space and loses the trailing newline');
  assert.equal(spawned.cwd, projectRoot);
  assert.ok(spawned.signal instanceof AbortSignal, "the run's signal reaches the git process, so Stop ends it");
  assert.equal(await seen.deps.git(projectRoot, ['rev-parse', 'HEAD']), null, 'a failed git is null, never its error text');

  const refused = await post(member, { projectId: 'p1', args: {} }, { ...ports, projectAllowed: () => false });
  assert.deepEqual([refused.status, refused.body.error.code], [403, 'project_not_allowed']);
});

test('a viewer cannot start the status meeting', async () => {
  const viewer = user('viewer');
  let ran = false;
  const out = await post(viewer, { projectId: 'p1', args: {} }, {
    resolveProjectRoot: () => root, projectAllowed: () => true, runStatusMeeting: async () => { ran = true; return {}; },
  });
  assert.equal(out.status, 403);
  assert.equal(ran, false);
});
```

If the bus proof header in the copied setup is named by a constant (`BUS_PROOF_HEADER` from `../core/host-approval.mjs`), use that constant instead of the literal `'x-llmide-host-nonce'`.

- [ ] **Step 5: Run the core tests to verify they fail**

Run (from `extension/`): `node --test --experimental-strip-types --import ./tests/isolate-addons.mjs tests/task-runner-status-meeting.test.mjs tests/tasks-status-meeting-route.test.mjs`
Expected: FAIL. The runner test answers `TASK_BAD_ROUTE` ("No adapter is registered for "status-meeting""); the route test fails on `seen` being `null` or on the 200.

- [ ] **Step 6: Add the adapter to the task runner**

In `extension/agents/task-runner.mjs`, add the import after the `runIssuesFromNotes` import:

```js
import { runStatusMeeting } from './tasks/status-meeting.mjs';
```

and add this branch directly before the final `throw new TaskCoreError('TASK_BAD_ROUTE', ...)` line:

```js
  if (runner.route === 'status-meeting') {
    if (signal?.aborted) return { taskId: task.id, runner: 'core-route', ok: false, summary: 'cancelled', output: '', warnings: [], code: 'cancelled' };
    try {
      const r = await (deps.runStatusMeeting ?? runStatusMeeting)({ userId, projectRoot, signal, deps });
      return { taskId: task.id, runner: 'core-route', ok: true, summary: r.summary, output: r.output, warnings: r.warnings, result: r.result };
    } catch (err) {
      const code = typeof err?.code === 'string' ? err.code : 'TASK_FAILED';
      return { taskId: task.id, runner: 'core-route', ok: false, summary: err instanceof Error ? err.message : String(err), output: '', warnings: [], code };
    }
  }
```

- [ ] **Step 7: Pass the project folder and git from the tasks route**

In `extension/routes/tasks.mjs`, make three edits.

(a) In the `NEEDS` object, after the `trackerCreds` entry, add:

```js
  // The checked project folder. The handler resolves it (scopedProjectRoot) and passes it as `projectRoot`; no dep.
  projectRoot: () => ({}),
```

(b) Replace the line

```js
  if (task.runner?.kind === 'agent') {
```

(the one directly above `try { projectRoot = scopedProjectRoot(userId, raw.projectId, ...`) with:

```js
  if (task.runner?.kind === 'agent' || task.runner?.needs?.includes('projectRoot')) {
```

and change the comment line above it from `// An agent task runs in one registered project; ...` to:

```js
  // An agent task, and a core task that asks for it, runs in one registered project; the root is the same
  // realpath-checked one a bus job runs in.
```

(c) In the `const deps = {` object, after the `runSourcesUpdate,` line, add:

```js
    // Read-only git for a core task, through the hardened runner: stdout without its trailing whitespace, or null
    // when git fails (not a repository, no upstream). A core task never sees git's error text. The run's signal goes
    // to the process, so Stop ends a git that hangs.
    git: async (cwd, args) => {
      try {
        const r = await ports.runGit((cmd, argv, opts = {}) => ports.spawn(cmd, argv, { ...opts, signal: ac.signal }), cwd, args);
        return r.code === 0 ? String(r.stdout ?? '').trimEnd() : null;
      } catch { return null; }
    },
    // A test replaces the meeting itself through `ctx.taskPorts`; the router never does.
    ...(ports.runStatusMeeting ? { runStatusMeeting: ports.runStatusMeeting } : {}),
```

- [ ] **Step 8: Run the core tests to verify they pass**

Run (from `extension/`):

```bash
node --test --experimental-strip-types --import ./tests/isolate-addons.mjs tests/task-runner-status-meeting.test.mjs tests/tasks-status-meeting-route.test.mjs tests/task-routes.test.mjs tests/task-runner-plan-status.test.mjs tests/task-runner-sources.test.mjs tests/tasks-issues-from-notes-route.test.mjs tests/http-contract-live.test.mjs
```

Expected: PASS for every file. `task-routes.test.mjs`, the two `task-runner-*` files, `tasks-issues-from-notes-route.test.mjs` and `http-contract-live.test.mjs` exist already and must stay green; if one of them counts tasks or pins the task list, update that expectation for the new task and report the change.

- [ ] **Step 9: Make the desktop pass the project for this task**

In `ui/screens/tasks/model.ts`, add after the `runsOverSsh` function:

```ts
/** A core task that works on the open project folder: the run then names the registered project. */
export function needsProjectRoot(task: TaskDef): boolean {
  return task.runner?.needs?.includes("projectRoot") ?? false;
}
```

In `ui/screens/tasks/run-registered.ts`, change the import

```ts
import { taskById, taskFocus } from "./model.ts";
```

to

```ts
import { needsProjectRoot, taskById, taskFocus } from "./model.ts";
```

and replace the line

```ts
  const needsProject = isAgent || tracker !== null;
```

with

```ts
  const needsProject = isAgent || tracker !== null || needsProjectRoot(task);
```

In `ui/screens/autotasks/native/model.ts`, add the new id to the `AutoTaskId` union. Replace

```ts
  | "loop.regression" | "sources.update" | "plan.status";
```

with

```ts
  | "loop.regression" | "sources.update" | "plan.status" | "meeting.repo_status";
```

- [ ] **Step 10: Add the UI test**

In `ui/screens/tasks/tests/registry.test.mjs`, add the import of the model helper below the existing imports (if the file already imports from `"../model.ts"`, extend that import instead):

```js
import { needsProjectRoot, taskById } from "../model.ts";
```

and add this test at the end of the file:

```js
test("the repo status meeting is a project task the core runs in the project folder", () => {
  const meeting = taskById("meeting.repo_status");
  assert.equal(meeting.runner.kind, "core-route");
  assert.equal(meeting.runner.route, "status-meeting");
  assert.equal(meeting.scope, "project");
  assert.equal(meeting.schedule.schedulable, true);
  assert.equal(needsProjectRoot(meeting), true);
  assert.equal(needsProjectRoot(taskById("plan.status")), false);
});
```

- [ ] **Step 11: Run the UI tests**

Run (from the repo root):

```bash
node --test --experimental-strip-types ui/screens/tasks/tests/*.test.* ui/screens/autotasks/tests/*.test.*
```

Expected: PASS. If a test counts the Auto Tasks rows or lists the task ids, update that expectation for the new row and report the change.

- [ ] **Step 12: Lint**

Run (from `extension/`): `npx eslint --max-warnings 0 agents/task-runner.mjs agents/task-classes.mjs routes/tasks.mjs tests/task-runner-status-meeting.test.mjs tests/tasks-status-meeting-route.test.mjs`
Expected: no output.

---

## Gate (the orchestrating session)

- [ ] `cd extension && node --test --experimental-strip-types --import ./tests/isolate-addons.mjs tests/repo-status.test.mjs tests/status-meeting.test.mjs tests/task-runner-status-meeting.test.mjs tests/tasks-status-meeting-route.test.mjs tests/task-routes.test.mjs tests/prompts.test.mjs`
- [ ] `node scripts/gen-task-registry.mjs --check && node scripts/conformance-tasks.mjs`
- [ ] `cd extension && npm run lint`
- [ ] `make contract-gates`, `make lint-ui`, `make docs-check`
- [ ] `make test` and `cd desktop && npm test`
- [ ] One real run of the collectors on this repository (no model): the four statuses match `git status`, the docs links and `system/graph/`.
- [ ] Commit only this plan's paths, in three commits: `feat(agents): repo status evidence collectors`, `feat(agents): virtual repo status meeting`, `feat(tasks): Repo Status Meeting in Auto Tasks`.

## Review round (Sonnet 5.5, 2026-12-05)

Verdict: changes needed. Each finding was checked against the code, then fixed in the files above (the code blocks in this plan show the fixed code).

| Finding | Fix |
|---|---|
| High: without the archivist, the finalized session was evicted after 30 minutes and `evictOld` deleted the `meetings` row the task had just written | `runStatusMeeting` finalizes only with the archivist and ingests only without it |
| Medium: a clone under `code/` reached through a symlink made git run outside the allowed project | `findRepo` skips a clone whose real path is not `<project>/code/<name>`; a tracked symlink is not read as a document |
| Medium: graph freshness used commit dates, so a pulled commit older than the graph read as "current" | Freshness compares the graph's time with when HEAD last moved (the reflog); no answer from git is `unknown` |
| Medium: model text could contradict the verdict under the Moderator's name | Each agent's first turn opens with its collected status; summary, conflicts and actions speak as "Note taker"; the verdict is the last line |
| Low: a failed commit count read as "0 commits since"; a detached HEAD read as "The branch is HEAD"; `~~~` fences were scanned for links | Fixed in the collectors, each with a test |
| Low: Stop did not end a hung git, and a Stop after the model answered still filed the meeting | The run's signal goes to the git process; the task checks it before filing |

Left as they are, with the reason:

- `git status` can run a clean filter that a hostile folder's own `.git/config` defines. This is a limit of the shared hardened runner (`routes/bus/git-safe.mjs`), which the review tasks already use for `status`; changing it belongs to that module, not to this task.
- Beyond 400 markdown files only the first 400 are checked (the fact says so). A link whose target contains a parenthesis, or differs only in letter case on a case-insensitive disk, can be judged wrongly.
- A scheduled meeting does not go through the desktop's per-model pause check, which runs for agent tasks only; the core's monthly cap check still applies.

## Self-review

- Spec coverage: Docs, Code, Graph and Self-Heal agents → Task 1 collectors and Task 2 speakers; "virtual meeting" stored like a real one → Task 2 filing; "confirm the current status correctly" → statuses decided in Task 1, shown in front of each agent's turn and in the closing verdict in Task 2; start it from the app → Task 3.
- Names used across tasks: `collectRepoStatus`, `overallOf` (Task 1 → 2); `runStatusMeeting`, `deps.git` (Task 2 → 3); route id `status-meeting`, task id `meeting.repo_status`, need `projectRoot` (Task 3, registry ↔ runner ↔ route ↔ UI).

---

## Follow-up (2026-12-05): a model for the meeting, and that model only

User request: "add a model that can be use for meeting in the setting. and use that model only."

**Design.** Settings → Models → Model routing already lets each role pick a tier (Strong, Standard, Cheap), and a tier names one provider and model. The meeting becomes one more role there, `meeting` ("Status meeting"). The meeting call then uses that tier's model with every fallback off:

| Case | What the meeting does |
|---|---|
| A tier is chosen and usable | Calls that provider and model with `autoFallback: false` and no `routeFallback`. If the call fails, no other model is tried: each agent reads out its facts |
| No tier is chosen (the role's "Default" option) | Calls the built-in default model, also with `autoFallback: false` |
| A tier is chosen but cannot be used (not set, a decision-only provider, a keyless OpenAI/Google agent CLI) | Calls no model at all: each agent reads out its facts, and the run's summary says why |
| The usage limits would stop this model or run another one in its place | Calls no model at all, for the same reason |

The role is an untrusted-input feature (its evidence carries commit subjects and file paths), so a keyless agent CLI tier never serves it. A new role key is a wire change: API 175 → 176.

### Task 4: The `meeting` role in Model routing, used by the meeting alone

**Files:**
- Modify: `extension/server/tier-routing.mjs` (`ROUTED_FEATURES`)
- Modify: `extension/providers/tier-routing.mjs` (`UNTRUSTED_INPUT_FEATURES`)
- Modify: `extension/agents/tasks/status-meeting.mjs`
- Modify: `extension/server.mjs` (history comment, `SERVER_API_VERSION`)
- Modify: `ui/screens/shell/core-api-floor.ts`, `docs/spec/api-server.md`, `docs/spec/cross-cutting.md` (the number 175 → 176)
- Modify: `schema/http/providers-usage.schema.json` (one description)
- Regenerate: `extension/src/lib/api-types.ts`, `docs/reference/api/openapi.yaml`
- Modify: `ui/screens/settings/routing-model.ts` (`ROLES`)
- Test: `extension/tests/status-meeting.test.mjs`, `extension/tests/tier-routing.test.mjs`, `ui/screens/settings/tests/routing-models.test.ts`

**Interfaces:**
- Consumes: `featureTierName(userId, feature)` → the tier name configured for a role, or `null`; `resolveFeatureRoute(userId, feature)` → `{ provider, model }` or `null` (both in `extension/providers/tier-routing.mjs`); `runClaude`'s options `autoFallback` and `onModel(model, ran)` where `ran` is `{ provider, model }` with the default model id filled in (`extension/providers/runtime.mjs`).
- Produces: the role key `meeting`; `runStatusMeeting` accepts `deps.tierName` and `deps.route` (test seams) and returns `result.model` (the model that wrote the meeting, or `null`).

- [ ] **Step 1: Update the meeting's test first**

In `extension/tests/status-meeting.test.mjs`:

(a) Replace the whole `harness` function with:

```js
function harness({ runClaude, ackEnabled = true, tier = null, route = null } = {}) {
  const seen = { finalized: [], ingested: [], prompts: [], opts: [], collect: null };
  const deps = {
    git: async () => null,
    now: () => 1_800_000_000_000,
    collect: async (input) => { seen.collect = input; return { repo: 'demo', reports }; },
    // Settings → Model routing: the tier chosen for the `meeting` role, and the route that tier resolves to.
    tierName: () => tier,
    route: () => route,
    runClaude: async (prompt, opts) => {
      seen.prompts.push(prompt);
      seen.opts.push(opts);
      const out = await runClaude(prompt, opts);
      // As the real runClaude reports the model that answered (the default id filled in).
      opts.onModel?.(opts.model, { provider: opts.provider ?? 'anthropic', model: opts.model ?? 'default-model' });
      return out;
    },
    finalize: (userId, sessionId, final) => { seen.finalized.push({ userId, sessionId, final }); return { sessionId, finalized: true }; },
    ingest: (userId, meeting) => { seen.ingested.push({ userId, meeting }); },
    ackEnabled: () => ackEnabled,
  };
  return { seen, deps, run: (over = {}) => runStatusMeeting({ userId: 'u1', projectRoot: '/p', deps, ...over }) };
}
```

(b) In the first test (`the meeting is the model's discussion framed by statuses the collectors decided, finalized as one capture`), replace the line

```js
  assert.equal(out.summary, `${VERDICT} The meeting is being filed in the Library.`);
```

with

```js
  assert.equal(out.summary, `${VERDICT} Written by default-model. The meeting is being filed in the Library.`);
  assert.equal(out.result.model, 'default-model');
  // No tier is chosen for the meeting: the built-in default model, and still no second model.
  assert.deepEqual([h.seen.opts[0].model, h.seen.opts[0].provider, h.seen.opts[0].autoFallback], [undefined, undefined, false]);
  assert.equal('routeFallback' in h.seen.opts[0], false);
```

(c) In the test `without a model each agent reads out its facts, and a core without the archivist stores the meeting itself`, replace the line

```js
  assert.equal(out.summary, VERDICT);
```

with

```js
  assert.equal(out.summary, `${VERDICT} The model could not be reached, so each agent read out its facts.`);
  assert.equal(out.result.model, null);
```

(d) Add these two tests directly after the first test:

```js
test('the meeting runs on the model Settings names for it, and on that model only', async () => {
  const h = harness({ runClaude: async () => reply, tier: 'strong', route: { provider: 'anthropic', model: 'claude-opus-5-5' } });
  const out = await h.run();
  const opts = h.seen.opts[0];
  assert.deepEqual([opts.provider, opts.model, opts.autoFallback], ['anthropic', 'claude-opus-5-5', false]);
  assert.equal('routeFallback' in opts, false, 'no second model when this one fails');
  assert.equal(out.result.model, 'claude-opus-5-5');
  assert.equal(out.summary, `${VERDICT} Written by claude-opus-5-5. The meeting is being filed in the Library.`);
});

test('a chosen meeting model that cannot be used means no model at all, never another one', async () => {
  const h = harness({ runClaude: async () => reply, tier: 'cheap', route: null });
  const out = await h.run();
  assert.equal(h.seen.prompts.length, 0, 'no model is called');
  const why = 'The cheap model chosen for the meeting in Settings cannot be used right now, so each agent read out its facts.';
  assert.deepEqual(out.warnings, [why]);
  assert.equal(out.result.model, null);
  assert.equal(out.output.split('\n').length, 6);
  assert.equal(out.summary, `${VERDICT} ${why} The meeting is being filed in the Library.`);
  assert.equal(h.seen.finalized.length, 1, 'the meeting is still filed');
});
```

- [ ] **Step 2: Run it to see it fail**

Run (from `extension/`): `node --test --experimental-strip-types --import ./tests/isolate-addons.mjs tests/status-meeting.test.mjs`
Expected: FAIL in the first three tests and the two new ones (the summary has no "Written by", `result.model` is undefined, `autoFallback` is undefined).

- [ ] **Step 3: Make the meeting use its own model**

In `extension/agents/tasks/status-meeting.mjs`:

(a) Replace the import line

```js
import { routeOpts } from '../../providers/tier-routing.mjs';
```

with

```js
import { featureTierName, resolveFeatureRoute } from '../../providers/tier-routing.mjs';
```

(b) Directly above the line `const fail = (code, message) => Object.assign(new Error(message), { code });` add:

```js
/** The Settings → Model routing role that names the meeting's model (API v176). */
export const MEETING_ROLE = 'meeting';

/**
 * The one model the meeting may use: the tier Settings names for the `meeting` role, else the built-in default
 * (no model option). `blocked` says why no model is called at all: any other model would not be the one the user
 * chose. Two things block: a chosen tier that cannot be used, and the usage limits.
 */
function meetingModel(userId, deps) {
  const tier = (deps.tierName ?? featureTierName)(userId, MEETING_ROLE);
  const route = (deps.route ?? resolveFeatureRoute)(userId, MEETING_ROLE);
  if (tier && !route) return { blocked: `The ${tier} model chosen for the meeting in Settings cannot be used right now` };
  const opts = route ? { provider: route.provider, model: route.model } : {};
  // The call passes `autoFallback: false`, which also skips runClaude's own usage-limit check, so the limits are
  // read here. They may only confirm this model: where they would stop it or run another one, no model is called.
  const target = ranOn(opts);
  let decision = null;
  try {
    decision = (deps.usage ?? ((...args) => usageDecision(getDb(), ...args)))(userId, target.provider, new Date(), { preferModel: target.model });
  } catch { /* as in runClaude: a limits read that fails never blocks the call */ }
  const stopped = decision?.status === 'paused' || (decision?.engaged && decision.model && decision.model !== target.model);
  return stopped ? { blocked: `The usage limits set in Settings do not allow ${target.model} right now` } : { opts };
}
```

(c) Replace this block (from `const warnings = [];` to the end of the `catch`):

```js
  const warnings = [];
  let minutes = null;
  try {
    const reply = await (deps.runClaude ?? defaultRunClaude)(
      PROMPT.render({ repo, evidence: JSON.stringify(reports) }),
      { userId, maxTokens: 1500, jsonSchema: MEETING_SCHEMA, promptRef: PROMPT.ref, signal, ...routeOpts(userId, 'autoTasks') },
    );
    minutes = minutesOf(reply);
    if (!minutes) warnings.push('The model reply was not a usable meeting, so each agent read out its facts.');
  } catch {
    warnings.push('The model could not be reached, so each agent read out its facts.');
  }
```

with

```js
  const warnings = [];
  let minutes = null;
  let model = null;
  const choice = meetingModel(userId, deps);
  if (choice.blocked) {
    warnings.push(`${choice.blocked}, so each agent read out its facts.`);
  } else {
    try {
      const reply = await (deps.runClaude ?? defaultRunClaude)(
        PROMPT.render({ repo, evidence: JSON.stringify(reports) }),
        // This model or none: `autoFallback: false` stops the usage ledger swapping the model (meetingModel made the
        // limits check), and no `routeFallback` is passed, so a failed call is never retried on another model.
        {
          userId, maxTokens: 1500, jsonSchema: MEETING_SCHEMA, promptRef: PROMPT.ref, signal,
          ...choice.opts, autoFallback: false, onModel: (_asked, ran) => { model = ran?.model ?? null; },
        },
      );
      minutes = minutesOf(reply);
      if (!minutes) warnings.push('The model reply was not a usable meeting, so each agent read out its facts.');
    } catch {
      warnings.push('The model could not be reached, so each agent read out its facts.');
    }
  }
  // Only a model whose text is in the meeting is named.
  if (!minutes) model = null;
```

(d) Replace the final `return { ... };` of `runStatusMeeting` with:

```js
  // The run's one-line summary also says who wrote the discussion, or why no model did.
  const note = warnings[0] ?? (model ? `Written by ${model}.` : '');
  return {
    summary: [verdict, note, archived ? 'The meeting is being filed in the Library.' : ''].filter(Boolean).join(' '),
    output: transcript,
    warnings,
    result: { sessionId, repo, overall, model, reports, summary: minutes.summary, conflicts: minutes.conflicts, actions: minutes.actions },
  };
```

(e) In the file's header comment, after the sentence that ends `from that evidence only.`, add the sentence: `That call uses the model Settings → Model routing names for the "Status meeting" role and no other (no fallback).` Re-wrap the comment lines to at most 120 characters.

- [ ] **Step 4: Run the meeting's test to see it pass**

Run (from `extension/`): `node --test --experimental-strip-types --import ./tests/isolate-addons.mjs tests/status-meeting.test.mjs`
Expected: PASS, 9 tests.

- [ ] **Step 5: Add the role to the core, with its test**

In `extension/tests/tier-routing.test.mjs`:

(a) Make sure `featureTierName` is in the names the file imports from `../providers/tier-routing.mjs` (the destructured `await import` near the top). Add it if it is missing.

(b) In the test `a jev tier routes ONLY the decisions feature; ...`, add `'meeting'` to the `others` array:

```js
  const others = ['subagents', 'loop', 'autoTasks', 'plan', 'quickChat', 'pipeline', 'internal', 'meeting'];
```

(c) Add this test at the end of the file:

```js
test('the meeting role (API v176) is stored and routed; a keyless agent CLI never serves it (its evidence is repository text)', () => {
  const userId = freshUser();
  syncTierRouting({
    tiers: { cheap: { provider: 'openai', model: 'gpt-5' } },
    features: { meeting: 'cheap' },
  }, userId);
  assert.deepEqual(getTierRoutingConfig(userId).features, { meeting: 'cheap' });
  assert.equal(featureTierName(userId, 'meeting'), 'cheap');
  cliInstalled.add('openai');
  try {
    assert.equal(resolveFeatureRoute(userId, 'meeting'), null);
    assert.deepEqual(tierRoutingStatus(userId).featureStatus.meeting, { usable: false, reason: 'cli_untrusted_input' });
    // With an API key the same tier is a plain HTTP completion, which may read the evidence.
    setSecret(db.getDb(), userId, 'openai.apiKey', 'sk-oa');
    assert.deepEqual(resolveFeatureRoute(userId, 'meeting'), { provider: 'openai', model: 'gpt-5' });
    assert.deepEqual(tierRoutingStatus(userId).featureStatus.meeting, { usable: true });
  } finally { cliInstalled.clear(); _resetRouteHealthForTests(); }
});
```

Run (from `extension/`): `node --test --experimental-strip-types --import ./tests/isolate-addons.mjs tests/tier-routing.test.mjs`
Expected: FAIL in the new test (`features` is `{}`: the server drops `meeting` as an unknown feature) and in the jev test.

Then, in `extension/server/tier-routing.mjs`, replace the `ROUTED_FEATURES` line with (keep the comment lines above it, and add the two new comment lines):

```js
// `meeting` (API v176) — the Repo Status Meeting (agents/tasks/status-meeting.mjs). It runs on its tier's model
// only: that module passes no fallback.
export const ROUTED_FEATURES = Object.freeze(['subagents', 'loop', 'autoTasks', 'plan', 'quickChat', 'pipeline', 'internal', 'decisions', 'meeting']);
```

and in `extension/providers/tier-routing.mjs`, replace

```js
const UNTRUSTED_INPUT_FEATURES = new Set(['internal', 'pipeline', 'decisions']);
```

with

```js
// `meeting`: the status meeting's evidence carries repository text (commit subjects, file paths, link targets).
const UNTRUSTED_INPUT_FEATURES = new Set(['internal', 'pipeline', 'decisions', 'meeting']);
```

Run the same command again. Expected: PASS for the whole file.

- [ ] **Step 6: Bump the API version**

(a) In `extension/server.mjs`, replace the line `const SERVER_API_VERSION = 175;` with:

```js
//   v176 — Model routing gains the role `meeting` (the Repo Status Meeting task), additive: POST/GET /kb/routing-tiers carry
//          `features.meeting` (a tier name; an older server drops it as unknown_feature). The meeting runs on that tier's model
//          only (no fallback); unset = the built-in default; a keyless OpenAI/Google CLI tier never serves it
//          (featureStatus reason cli_untrusted_input). No route is added.
const SERVER_API_VERSION = 176;
```

(b) In `ui/screens/shell/core-api-floor.ts`, change `export const APP_API_VERSION = 175;` to `export const APP_API_VERSION = 176;`.

(c) In `docs/spec/api-server.md` and in `docs/spec/cross-cutting.md`, change the one occurrence of `` `SERVER_API_VERSION = 175` `` to `` `SERVER_API_VERSION = 176` ``.

(d) In `schema/http/providers-usage.schema.json`, in the description that begins `Keys subagents | loop | autoTasks | plan (API v160+) | quickChat | pipeline | internal | decisions (API v73+)`, insert ` | meeting (API v176+)` directly after `decisions (API v73+)`, so it reads `... | decisions (API v73+) | meeting (API v176+); values a tier name`.

(e) Regenerate and check (from the repo root):

```bash
node scripts/gen-api-types.mjs
node scripts/gen-openapi.mjs
node scripts/gen-api-types.mjs --check
node scripts/gen-openapi.mjs --check
```

Expected: the first two rewrite `extension/src/lib/api-types.ts` and `docs/reference/api/openapi.yaml`; the last two exit 0. Never hand-edit those two files.

- [ ] **Step 7: Show the role in Settings**

In `ui/screens/settings/routing-model.ts`, in the `ROLES` array, add this line directly after the `autoTasks` line:

```ts
  { id: "meeting", label: "Status meeting" },
```

In `ui/screens/settings/tests/routing-models.test.ts`, add this test at the end (add `ROLES` and `roleEmptyOptionLabel` to the file's import from `"../routing-model.ts"` if they are not imported yet):

```ts
test("the status meeting has its own role, left on the default until the user picks a tier", () => {
  assert.ok(ROLES.some((r) => r.id === "meeting" && r.label === "Status meeting"));
  assert.equal(roleEmptyOptionLabel("meeting"), "Default");
});
```

- [ ] **Step 8: Run everything this task touches**

From `extension/`:

```bash
node --test --experimental-strip-types --import ./tests/isolate-addons.mjs tests/status-meeting.test.mjs tests/tier-routing.test.mjs tests/task-runner-status-meeting.test.mjs tests/tasks-status-meeting-route.test.mjs tests/prompts.test.mjs tests/http-contract-live.test.mjs
npx eslint --max-warnings 0 agents/tasks/status-meeting.mjs server/tier-routing.mjs providers/tier-routing.mjs tests/status-meeting.test.mjs tests/tier-routing.test.mjs
```

From the repo root:

```bash
node --test --experimental-strip-types ui/screens/settings/tests/*.test.* ui/screens/shell/tests/core-api-floor.test.mjs
```

Expected: every test passes and the linter prints nothing. A test that lists the Settings roles in order may need the new `Status meeting` row added to its expectation: update only that, and report it.

### Review round for Task 4 (Sonnet 5.5, 2026-12-05)

Verdict: approve with fixes. No High finding; the "that model only" claim held in every state the reviewer walked through, except the one below.

| Finding | Fix |
|---|---|
| Medium: `autoFallback: false` also skipped runClaude's usage-limit check, so the meeting would call a model past its cap | `meetingModel` reads the usage ledger itself for exactly this model (`ranOn` is now exported from `providers/runtime.mjs` to name it). The limits may only confirm the model: where they would stop it or run another, no model is called |
| Low: the Settings row said "The default runs instead" for an unusable tier, which is untrue for this role | `roleRowStatus` in `ui/screens/settings/routing-model.ts` words the meeting's row itself; the meeting is left out of the "these roles run the default" warning; `decision_only` has its own reason text |
| Low: the blocked message did not say the state can be temporary (a route another feature marked failed clears in 1 to 10 minutes) | The message says "cannot be used right now" |
| Test gap: the meeting's test injects the routing lookups, so a typo in the real wiring would pass | `tier-routing.test.mjs` runs the meeting against the real role lookup, route check and usage ledger, with only the model stubbed |

Kept as it is: `meeting` is not in `NEWER_ROLES`. That list hides a role by its absence from `featureStatus`, which lists a non-agent role only once it is configured, so adding it would hide the row on a current core. Against a core older than API 176 the row shows, a saved choice is reported as dropped ("that role is not used by the server") and the app's API warning is up.
