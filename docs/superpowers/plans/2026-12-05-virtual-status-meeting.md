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

---

## Follow-up 2 (2026-12-05): the meeting in the menu, and the root review's fixes

User request: "where does this function is added, i want this in like menu." Until now the meeting was one row in Auto Tasks. It gets its own entry, **Meeting**, in the top toolbar (the app's menu of sections), with a small screen: a Start button, the status of each area, and the transcript.

Review of the whole update from the repository root (gates: `make regression`, `make lint`, the extension type-check, `make test` and the desktop suite all pass) found two things, fixed in Task 6:

| Finding | Fix |
|---|---|
| Medium: the desktop sends a core or agent task run with the core client's 30 s default timeout and ignores the task's own `runner.timeoutSeconds` (`ui/screens/tasks/runner.ts` `runCore`). A meeting on a slow model is cut off, and the cut closes the connection, so the core cancels the run and files nothing | `runCore` passes the task's `timeoutSeconds` as the request timeout |
| Low: the update has no entry in `CHANGELOG.md` `[Unreleased]`, where the repository records user-visible changes | One entry |

Checked and left as they are: the phone's task list also shows the meeting and can start it (same `model.exec` class and project grant as on the desktop); the two how-to pages that list Auto Tasks (`docs/how-to/configure-auto-tasks.md`, `quick-reference-auto-tasks-providers.md`) still describe the retired Mac settings and list none of the registry tasks, so the meeting is not added there.

### Task 5: A Meeting entry in the toolbar, with its screen

**Files:**
- Create: `ui/screens/meeting/meeting-model.ts`, `ui/screens/meeting/MeetingScreen.tsx`, `ui/screens/meeting/index.tsx`, `ui/screens/meeting/meeting.css`
- Create: `ui/screens/meeting/tests/meeting-model.test.mjs`, `ui/screens/meeting/tests/helpers.mjs`, `ui/screens/meeting/tests/entry.ts`, `ui/screens/meeting/tests/components.test.mjs`
- Modify: `ui/screens/shell/sections.ts`, `ui/screens/shell/toolbar-model.ts`, `ui/screens/shell/Toolbar.tsx`, `ui/screens/shell/screens.tsx`, `ui/screens/shell/features.ts`, `ui/screens/shell/shell.css`, `ui/screens/welcome/help.ts`, `desktop/package.json`

**Interfaces:**
- Consumes: `POST /kb/tasks/meeting.repo_status/run` with `{ projectId, args: {} }` → `{ ok, summary, output, warnings, result: { overall, model, reports: [{ area, status, facts }] } }` (the task built in Tasks 2 to 4); `registeredProjectId(core, projectRoot)` (`ui/screens/tasks/project.ts`); `taskById(id)` (`ui/screens/tasks/model.ts`); `isRecord`, `strClip` (`ui/kit/src/decode.ts`); `Button`, `StatusBanner` (`@llmide/ui-kit`); `core`, `shellBus`, `SectionProps` (`@llmide/screens/shell`).
- Produces: the section id `meeting` (label "Meeting"), local mode only (not in `REMOTE_SECTIONS` or `SSH_SECTIONS`), part of the `auto_tasks` feature because the task route is.

- [ ] **Step 1: Write the model's failing test**

Create `ui/screens/meeting/tests/meeting-model.test.mjs`:

```js
import { test } from "node:test";
import assert from "node:assert/strict";
import { MEETING_TIMEOUT_MS, decodeMeeting, parseTranscript, runMeeting } from "../meeting-model.ts";

const answer = {
  taskId: "meeting.repo_status",
  runner: "core-route",
  ok: true,
  summary: "Overall status: Warning. Docs agent: OK. Code agent: Warning. Written by claude-haiku-5-5.",
  output: "[Moderator] Status meeting for demo.\n[Docs agent] OK. 2 markdown files tracked.\n[Note taker] Action for Code agent: Commit [the] files.\nstray line",
  warnings: [],
  result: {
    overall: "warn",
    model: "claude-haiku-5-5",
    reports: [
      { area: "docs", status: "ok", facts: ["2 markdown files tracked."] },
      { area: "code", status: "warn", facts: ["3 files changed."] },
      { area: "other", status: "weird", facts: "x" },
    ],
  },
};

test("parseTranscript reads one speaker and text per line", () => {
  assert.deepEqual(parseTranscript(answer.output), [
    { speaker: "Moderator", text: "Status meeting for demo." },
    { speaker: "Docs agent", text: "OK. 2 markdown files tracked." },
    { speaker: "Note taker", text: "Action for Code agent: Commit [the] files." },
    { speaker: "", text: "stray line" },
  ]);
  assert.deepEqual(parseTranscript("\n\n"), []);
});

test("decodeMeeting shows the statuses the core decided and who wrote the discussion", () => {
  const v = decodeMeeting(answer);
  assert.equal(v.overall, "warn");
  assert.equal(v.model, "claude-haiku-5-5");
  assert.deepEqual(v.areas.map((a) => [a.label, a.status]), [["Docs", "ok"], ["Code", "warn"], ["other", "unknown"]]);
  assert.deepEqual(v.areas[0].facts, ["2 markdown files tracked."]);
  assert.deepEqual(v.areas[2].facts, []);
  assert.equal(v.lines.length, 4);
  assert.equal(decodeMeeting({ ...answer, result: { overall: "ok", model: null, reports: [] } }).model, null);
});

test("a failed task is an error in the task's own words; a malformed answer is refused", () => {
  assert.throws(() => decodeMeeting({ ok: false, summary: "The status meeting needs an open project." }), /needs an open project/);
  assert.throws(() => decodeMeeting({ ok: false }), /could not run/);
  assert.throws(() => decodeMeeting(null), /no meeting/);
});

test("runMeeting posts the task for the registered project with the task's own time limit", async () => {
  const calls = [];
  const core = { request: async (path, init) => { calls.push({ path, init }); return answer; } };
  const ac = new AbortController();
  const v = await runMeeting({ core, projectId: async (root) => `id-of-${root}` }, "/p", ac.signal);
  assert.equal(v.overall, "warn");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "/kb/tasks/meeting.repo_status/run");
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(calls[0].init.body, { projectId: "id-of-/p", args: {} });
  assert.equal(calls[0].init.signal, ac.signal);
  assert.equal(MEETING_TIMEOUT_MS, 300_000);
  assert.equal(calls[0].init.timeoutMs, 300_000, "not the core client's 30 s default");
});
```

Run (from the repo root): `node --test --experimental-strip-types ui/screens/meeting/tests/meeting-model.test.mjs`
Expected: FAIL, the module `../meeting-model.ts` is not found.

- [ ] **Step 2: Write the model**

Create `ui/screens/meeting/meeting-model.ts`:

```ts
// The Meeting screen's pure model: start the Repo Status Meeting task on the core and decode its answer. No React.
import { isRecord, strClip } from "../../kit/src/decode.ts";
import type { CoreClient } from "../shell/core";
import { taskById } from "../tasks/model.ts";

/** The registry task this screen runs (schema/tasks/registry.json). */
export const MEETING_TASK_ID = "meeting.repo_status";
/** The task's own time limit: the core client's 30 s default would cut a slow model's meeting short. */
export const MEETING_TIMEOUT_MS = (taskById(MEETING_TASK_ID)?.runner?.timeoutSeconds ?? 300) * 1000;

export type MeetingStatus = "ok" | "warn" | "fail" | "unknown";
export const STATUS_LABEL: Record<MeetingStatus, string> = { ok: "OK", warn: "Warning", fail: "Failing", unknown: "Unknown" };
const AREA_LABEL: Record<string, string> = { docs: "Docs", code: "Code", graph: "Graph", selfHeal: "Self-Heal" };
const MAX_LINES = 200;

export interface MeetingLine { speaker: string; text: string }
export interface MeetingArea { area: string; label: string; status: MeetingStatus; facts: string[] }
export interface MeetingView {
  /** The run's one-line summary: the verdict, and who wrote the discussion or why no model did. */
  summary: string;
  overall: MeetingStatus;
  areas: MeetingArea[];
  lines: MeetingLine[];
  /** The model that wrote the discussion; null when each agent read out its facts. */
  model: string | null;
  warnings: string[];
}

const statusOf = (v: unknown): MeetingStatus => (v === "ok" || v === "warn" || v === "fail" ? v : "unknown");
const strings = (v: unknown, max: number, clip: number): string[] =>
  (Array.isArray(v) ? v : []).filter((x): x is string => typeof x === "string").slice(0, max).map((x) => x.slice(0, clip));

/** The task's output is one "[Speaker] text" line per turn. A line without that shape is kept under an empty speaker. */
export function parseTranscript(output: string): MeetingLine[] {
  return output.split("\n").filter((l) => l.trim() !== "").slice(0, MAX_LINES).map((line) => {
    const m = /^\[([^\]]{1,80})\] (.*)$/.exec(line);
    return m ? { speaker: m[1] ?? "", text: m[2] ?? "" } : { speaker: "", text: line };
  });
}

/** The answer of POST /kb/tasks/meeting.repo_status/run as the screen shows it. Throws the task's own words when it failed. */
export function decodeMeeting(answer: unknown): MeetingView {
  if (!isRecord(answer)) throw new Error("The core returned no meeting.");
  const summary = strClip(answer.summary, 2000);
  if (answer.ok !== true) throw new Error(summary || "The meeting could not run.");
  const result = isRecord(answer.result) ? answer.result : {};
  const areas = (Array.isArray(result.reports) ? result.reports : []).filter(isRecord).slice(0, 8).map((r) => {
    const area = strClip(r.area, 40);
    return { area, label: AREA_LABEL[area] ?? area, status: statusOf(r.status), facts: strings(r.facts, 10, 600) };
  });
  return {
    summary,
    overall: statusOf(result.overall),
    areas,
    lines: parseTranscript(strClip(answer.output, 200_000)),
    model: typeof result.model === "string" && result.model ? result.model.slice(0, 128) : null,
    warnings: strings(answer.warnings, 5, 400),
  };
}

export interface MeetingRunDeps {
  core: Pick<CoreClient, "request">;
  /** The core's id for the open project folder (ui/screens/tasks/project.ts `registeredProjectId`). */
  projectId(projectRoot: string): Promise<string>;
}

/** One meeting on the open project. The signal cancels it; the core then files nothing. */
export async function runMeeting(deps: MeetingRunDeps, projectRoot: string, signal?: AbortSignal): Promise<MeetingView> {
  const projectId = await deps.projectId(projectRoot);
  const answer = await deps.core.request<unknown>(`/kb/tasks/${encodeURIComponent(MEETING_TASK_ID)}/run`, {
    method: "POST",
    body: { projectId, args: {} },
    timeoutMs: MEETING_TIMEOUT_MS,
    ...(signal ? { signal } : {}),
  });
  return decodeMeeting(answer);
}
```

Run the test from Step 1 again. Expected: PASS, 4 tests.

- [ ] **Step 3: Write the screen**

Create `ui/screens/meeting/MeetingScreen.tsx`:

```tsx
// The Meeting section: start the Repo Status Meeting and read it. The core decides every status and files the
// meeting (extension/agents/tasks/status-meeting.mjs); this screen only starts the task and shows its answer.
import { useEffect, useRef, useState } from "react";
import { Button, StatusBanner } from "@llmide/ui-kit";
import { STATUS_LABEL, type MeetingView } from "./meeting-model.ts";

export interface MeetingDeps {
  run(projectRoot: string, signal: AbortSignal): Promise<MeetingView>;
  openLibrary(): void;
  openModelSettings(): void;
}

type Phase = "idle" | "running" | "done" | "failed";

const speakerKind = (speaker: string): string => (speaker === "Moderator" ? "moderator" : speaker === "Note taker" ? "notes" : "agent");

function MeetingResult({ view, onOpenLibrary }: { view: MeetingView; onOpenLibrary: () => void }) {
  return (
    <>
      <ul className="mt-areas" aria-label="Status of each area">
        <li className="mt-area" data-status={view.overall}>
          <span className="mt-dot" aria-hidden="true" /><span className="mt-area-name">Overall</span><span className="mt-area-status">{STATUS_LABEL[view.overall]}</span>
        </li>
        {view.areas.map((a) => (
          <li key={a.area} className="mt-area" data-status={a.status} title={a.facts.join(" ")}>
            <span className="mt-dot" aria-hidden="true" /><span className="mt-area-name">{a.label}</span><span className="mt-area-status">{STATUS_LABEL[a.status]}</span>
          </li>
        ))}
      </ul>
      {view.warnings.map((w) => <StatusBanner key={w} severity="warning" message={w} />)}
      <ol className="mt-lines" aria-label="Meeting transcript">
        {view.lines.map((line, i) => (
          <li key={i} className="mt-line" data-speaker={speakerKind(line.speaker)}>
            <span className="mt-speaker">{line.speaker}</span>
            <span className="mt-text">{line.text}</span>
          </li>
        ))}
      </ol>
      <footer className="mt-foot">
        <span className="mt-hint">{view.model ? `Written by ${view.model}.` : "No model wrote this meeting: each agent read out its facts."}</span>
        <Button onClick={onOpenLibrary}>Open Library</Button>
      </footer>
    </>
  );
}

export function MeetingScreen({ projectRoot, deps, initial = null }: { active: boolean; projectRoot: string | null; deps: MeetingDeps; initial?: MeetingView | null }) {
  const [phase, setPhase] = useState<Phase>(initial ? "done" : "idle");
  const [view, setView] = useState<MeetingView | null>(initial);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  // A meeting still running when the screen goes away is cancelled; the core then files nothing.
  useEffect(() => () => abortRef.current?.abort(), []);

  const start = () => {
    if (!projectRoot || phase === "running") return;
    const abort = new AbortController();
    abortRef.current = abort;
    setPhase("running");
    setError(null);
    deps.run(projectRoot, abort.signal).then(
      (next) => {
        if (abortRef.current !== abort) return;
        setView(next);
        setPhase("done");
      },
      (e: unknown) => {
        if (abortRef.current !== abort) return;
        setError(abort.signal.aborted ? "The meeting was stopped. Nothing was filed." : e instanceof Error ? e.message : String(e));
        setPhase("failed");
      },
    );
  };
  const stop = () => abortRef.current?.abort();

  return (
    <section className="mt-screen" aria-label="Status meeting">
      <header className="mt-head">
        <div>
          <h2 className="mt-title">Status meeting</h2>
          <p className="mt-hint">The Docs, Code, Graph and Self-Heal agents report the current state of the open project. Each status comes from checks the app runs itself; the model only writes the discussion.</p>
        </div>
        <div className="mt-actions">
          {phase === "running"
            ? <Button onClick={stop} tone="danger">Stop</Button>
            : <Button onClick={start} tone="primary" disabled={!projectRoot}>{view ? "Start a new meeting" : "Start meeting"}</Button>}
          <Button onClick={deps.openModelSettings} label="Choose the meeting's model in Settings, Model routing">Model…</Button>
        </div>
      </header>
      {!projectRoot && <StatusBanner severity="info" message="Open a project to hold a status meeting about it." />}
      {phase === "running" && <p className="mt-running" role="status">The agents are checking the project and meeting now. This usually takes under a minute.</p>}
      {error && <StatusBanner severity="error" message={error} />}
      {/* Only the run that just finished: after a stopped or failed run an older result would read as current. */}
      {view && phase === "done" && <MeetingResult view={view} onOpenLibrary={deps.openLibrary} />}
    </section>
  );
}
```

Create `ui/screens/meeting/index.tsx`:

```tsx
import "@llmide/ui-kit/styles.css";
import "../settings/settings.css"; // the kit's Button styles (as the Explorer's memory view and the SSH dialog do)
import "./meeting.css";
import { useMemo } from "react";
import { core, shellBus, type SectionProps } from "@llmide/screens/shell";
import { registeredProjectId } from "../tasks/project.ts";
import { MeetingScreen, type MeetingDeps } from "./MeetingScreen.tsx";
import { runMeeting } from "./meeting-model.ts";

export default function Meeting({ active, projectRoot }: SectionProps) {
  const deps = useMemo<MeetingDeps>(() => ({
    run: (root, signal) => runMeeting({ core, projectId: (r) => registeredProjectId(core, r) }, root, signal),
    openLibrary: () => shellBus.publish({ type: "goto-section", section: "library" }),
    // "model-routing" is the Settings group id (ui/screens/settings/groups.ts).
    openModelSettings: () => shellBus.publish({ type: "goto-section", section: "settings", anchor: "model-routing" }),
  }), []);
  return <MeetingScreen active={active} projectRoot={projectRoot} deps={deps} />;
}
```

Create `ui/screens/meeting/meeting.css` (design tokens only, as the other screens):

```css
.mt-screen { display: flex; flex-direction: column; gap: 14px; padding: 16px; min-width: 0; max-width: 920px; }
.mt-head { display: flex; flex-wrap: wrap; gap: 12px; align-items: flex-start; justify-content: space-between; }
.mt-title { margin: 0; font-size: 16px; font-weight: 600; }
.mt-hint { margin: 4px 0 0; color: var(--tok-color-text-muted); font-size: 12px; max-width: 64ch; }
.mt-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.mt-running { margin: 0; color: var(--tok-color-text-muted); }
.mt-areas { display: flex; flex-wrap: wrap; gap: 8px; list-style: none; margin: 0; padding: 0; }
.mt-area { display: flex; align-items: center; gap: 6px; padding: 4px 10px; border: 1px solid var(--tok-color-border); border-radius: 999px; background: var(--tok-color-surface); font-size: 12px; }
.mt-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--tok-color-text-muted); }
.mt-area[data-status="ok"] .mt-dot { background: var(--tok-color-success); }
.mt-area[data-status="warn"] .mt-dot { background: var(--tok-color-warning); }
.mt-area[data-status="fail"] .mt-dot { background: var(--tok-color-danger); }
.mt-area-name { font-weight: 600; }
.mt-area-status { color: var(--tok-color-text-muted); }
.mt-lines { display: flex; flex-direction: column; list-style: none; margin: 0; padding: 0; border: 1px solid var(--tok-color-border); border-radius: 8px; background: var(--tok-color-surface); }
.mt-line { display: grid; grid-template-columns: 120px minmax(0, 1fr); gap: 12px; padding: 8px 12px; border-top: 1px solid var(--tok-color-border); font-size: 13px; line-height: 1.45; }
.mt-line:first-child { border-top: 0; }
.mt-speaker { font-weight: 600; }
.mt-line[data-speaker="moderator"] .mt-speaker, .mt-line[data-speaker="notes"] .mt-speaker { color: var(--tok-color-text-muted); }
.mt-text { overflow-wrap: anywhere; }
.mt-foot { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between; }
```

- [ ] **Step 4: Test the screen's rendering**

Create `ui/screens/meeting/tests/entry.ts`:

```ts
export * from "../MeetingScreen.tsx";
export * from "../meeting-model.ts";
```

Create `ui/screens/meeting/tests/helpers.mjs` as a copy of `ui/screens/docgen/tests/helpers.mjs` with one change: `bundleDir("docgen")` becomes `bundleDir("meeting")`.

Create `ui/screens/meeting/tests/components.test.mjs`:

```js
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { loadEntry, react, server } from "./helpers.mjs";

let M;
let h;
let html;
before(async () => {
  M = await loadEntry();
  h = react().createElement;
  html = server().renderToStaticMarkup;
});

const noop = () => {};
const deps = { run: async () => { throw new Error("not used when rendering"); }, openLibrary: noop, openModelSettings: noop };
const view = () => M.decodeMeeting({
  ok: true,
  summary: "Overall status: Warning.",
  output: "[Moderator] Status meeting for demo.\n[Code agent] Warning. <b>3 files</b> changed.\n[Note taker] Summary: commit the files.",
  warnings: ["The usage limits set in Settings do not allow claude-opus-5-5 right now, so each agent read out its facts."],
  result: { overall: "warn", model: null, reports: [{ area: "code", status: "warn", facts: ["3 files changed."] }, { area: "graph", status: "fail", facts: [] }] },
});

test("idle with a project: a Start button and the model shortcut, no result yet", () => {
  const out = html(h(M.MeetingScreen, { active: true, projectRoot: "/p", deps }));
  assert.match(out, /Start meeting/);
  assert.match(out, /aria-label="Choose the meeting&#x27;s model in Settings, Model routing"/);
  assert.doesNotMatch(out, /mt-lines/);
  assert.doesNotMatch(out, /disabled/);
});

test("without a project the Start button is disabled and the screen says why", () => {
  const out = html(h(M.MeetingScreen, { active: true, projectRoot: null, deps }));
  assert.match(out, /<button[^>]*disabled[^>]*>Start meeting/);
  assert.match(out, /Open a project to hold a status meeting about it\./);
});

test("a finished meeting shows each status in words, the warning, the transcript as text, and who wrote it", () => {
  const out = html(h(M.MeetingScreen, { active: true, projectRoot: "/p", deps, initial: view() }));
  assert.match(out, /data-status="warn"[^>]*>.*Overall.*Warning/s);
  assert.match(out, /data-status="fail"[^>]*>.*Graph.*Failing/s);
  assert.match(out, /do not allow claude-opus-5-5 right now/);
  assert.equal((out.match(/class="mt-line"/g) ?? []).length, 3);
  assert.match(out, /&lt;b&gt;3 files&lt;\/b&gt; changed\./, "transcript text is never markup");
  assert.match(out, /data-speaker="notes"/);
  assert.match(out, /No model wrote this meeting: each agent read out its facts\./);
  assert.match(out, /Start a new meeting/);
  assert.match(out, /Open Library/);
});
```

Run (from the repo root): `node --test --experimental-strip-types ui/screens/meeting/tests/*.test.mjs`
Expected: PASS, 7 tests. If the escaped form of an attribute or apostrophe differs from the regular expression above (React's escaping), adjust only the escaping in the expression, never what is asserted, and report the change.

- [ ] **Step 5: Put the section in the menu**

(a) `ui/screens/shell/sections.ts`: add `| "meeting"` to the `SectionId` union (before `| "spike"`), and add this line to `SECTIONS` directly after the `live` line:

```ts
  { id: "meeting", label: "Meeting", enabled: true },
```

Do not add `meeting` to `REMOTE_SECTIONS` or `SSH_SECTIONS`: the task's route answers only the desktop's own core.

(b) `ui/screens/shell/toolbar-model.ts`: append `"meeting"` to `TOOLBAR_IDS` after `"live"`.

(c) `ui/screens/shell/Toolbar.tsx`: add to the `ICONS` map, after the `library` line:

```ts
  meeting: "message-square",
```

(d) `ui/screens/shell/screens.tsx`: inside the `__FEATURE_AUTO_TASKS__` block, after the `loaders.loop` line, add:

```ts
  loaders.meeting = () => import("../meeting/index.tsx");
```

(e) `ui/screens/shell/features.ts`: in `featureForSection`, add `case "meeting":` on its own line directly above `case "autotasks":` (the meeting runs through the Auto Tasks task route).

(f) `ui/screens/shell/shell.css`: after the `.sh-tool[data-tb-id="live"]` line add:

```css
.sh-tool[data-tb-id="meeting"] { --tb: var(--tok-color-accent3); }
```

(g) `ui/screens/welcome/help.ts`: add a help topic directly after the `live` topic in `HELP_TOPICS`:

```ts
  { id: "meeting", group: "Screens", title: "Meeting", what: "Holds a status meeting about the open project: the Docs, Code, Graph and Self-Heal agents each report what the app's own checks found.", steps: ["Open a project.", "Open Meeting and click Start meeting.", "Read each area's status and the transcript.", "Find the meeting later in Library."], example: "Hold a meeting before a release to see uncommitted work, dead documentation links and an outdated graph in one place.", target: "meeting" },
```

and, in the object that holds each topic's `oneLine`, `related` and `flow` (the one with the `live:` entry), add directly after the `live` entry:

```ts
  meeting: { oneLine: "Four agents report the project's current state in one short meeting.", related: ["autotasks", "library", "set-routing"],
    flow: [
      { label: "Start meeting", tone: "start", detail: "Open Meeting and click Start meeting." },
      { label: "Checks run", detail: "The app reads git, the documentation links, the code graph and the Self-Heal incidents." },
      { label: "Agents report", tone: "check", detail: "Each agent states its status; the model chosen in Model routing writes the discussion." },
      { label: "Filed", tone: "end", detail: "The meeting is saved as a note in Library." },
    ] },
```

(h) `desktop/package.json`: in the `test` script, add ` ../ui/screens/meeting/tests/*.test.*` directly after `../ui/screens/live/tests/*.test.*`.

- [ ] **Step 6: Run the shell, help and meeting tests, and the type check**

From the repo root:

```bash
node --test --experimental-strip-types ui/screens/shell/tests/*.test.mjs ui/screens/welcome/tests/*.test.mjs ui/screens/meeting/tests/*.test.mjs
make typecheck-desktop
make lint-ui
```

Expected: every test passes, the type check and the lint exit 0. A shell test that lists the toolbar or the sections in order needs the new `meeting` entry added to that list: update only that expectation and report it (file, line, old, new). A shell test that needs a local port fails in the sandbox with `listen EPERM`: rerun that command outside the sandbox and say so.

### Task 6: The task's own timeout on the desktop, and the changelog

**Files:**
- Modify: `ui/screens/tasks/runner.ts` (`runCore`)
- Test: `ui/screens/tasks/tests/runner-core-route.test.mjs`
- Modify: `CHANGELOG.md`

- [ ] **Step 1: Write the failing test**

In `ui/screens/tasks/tests/runner-core-route.test.mjs`, add this test at the end of the file:

```js
test("a core task run waits for the task's own time limit, not the core client's 30 s default", async () => {
  const calls = [];
  const request = async (path, init) => { calls.push({ path, init }); return { ok: true, runner: "core-route", summary: "done", output: "done", warnings: [] }; };
  await runTask("sources.update", ctx(request));
  await runTask("meeting.repo_status", ctx(request));
  assert.deepEqual(calls.map((c) => [c.path, c.init.timeoutMs]), [
    ["/kb/tasks/sources.update/run", 1_800_000],
    ["/kb/tasks/meeting.repo_status/run", 300_000],
  ]);
});
```

Run (from the repo root): `node --test --experimental-strip-types ui/screens/tasks/tests/runner-core-route.test.mjs`
Expected: FAIL, both `timeoutMs` values are `undefined`.

- [ ] **Step 2: Pass the task's time limit**

In `ui/screens/tasks/runner.ts`, in `runCore`, replace

```ts
      body: { ...(ctx.projectId ? { projectId: ctx.projectId } : {}), args: ctx.args ?? {} },
      ...(ctx.signal ? { signal: ctx.signal } : {}),
```

with

```ts
      body: { ...(ctx.projectId ? { projectId: ctx.projectId } : {}), args: ctx.args ?? {} },
      // The registry's limit for this task. Without it the core client's 30 s default cuts the run, which closes
      // the connection, and the core then cancels the task.
      ...(task.runner?.timeoutSeconds ? { timeoutMs: task.runner.timeoutSeconds * 1000 } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
```

Run the test again, then the whole folder: `node --test --experimental-strip-types ui/screens/tasks/tests/*.test.* ui/screens/autotasks/tests/*.test.*`
Expected: PASS. If an existing test pins the exact `init` object of a core task request, add the `timeoutMs` the registry declares for that task to its expectation and report it.

- [ ] **Step 3: Add the changelog entry**

In `CHANGELOG.md`, in the `## [Unreleased]` section, add this entry directly after the section's last entry (before the next `## [` heading), keeping one blank line before that heading:

```markdown
- **Status meeting:** a new Meeting screen in the toolbar holds a short meeting about the open project. Four agents
  (Docs, Code, Graph, Self-Heal) each report a status that comes from checks the app runs itself: uncommitted and
  unpushed work, dead documentation links, a code graph older than the code, open Self-Heal incidents. One model call
  writes the discussion, and the meeting is filed in the Library like a captured meeting. It is also an Auto Task
  ("Repo Status Meeting"), so it can run on a schedule. Choose its model under Settings → Model routing → Status
  meeting: the meeting uses that model only, and when the model cannot be used each agent reads out its facts instead.
- **Fixed:** an Auto Task that runs in the core (a review, Source Update, the status meeting) was cut off after 30
  seconds; it now gets the time its task allows.
```

### What the build and the review of Tasks 5 and 6 added (2026-12-05)

Three places the plan had not listed, found while building:

| Place | Why |
|---|---|
| `desktop/src-tauri/src/notify.rs` `SECTIONS` (now 16 ids) | The Rust host keeps its own list of section ids the webview may report; a TS test holds it equal to `sections.ts` |
| `ui/screens/shell/tests/helpers.mjs` stub list | The shell tests stub every screen whose entry imports `@llmide/screens/shell`; the new one joins the list |
| `ui/screens/meeting/index.tsx` stylesheet imports | The kit's `Button` takes its styles from `ui/screens/settings/settings.css`. Without the import the buttons are unstyled until Settings has been opened once |

Two existing expectations changed, both label lists that now include "Meeting": `ui/screens/shell/tests/state.test.mjs` and `toolbar.test.mjs`.

Review (Sonnet 5.5): approve with fixes, no High or Medium finding.

| Finding | Fix |
|---|---|
| Low: after a finished meeting, a second run that failed or was stopped left the old result on screen under the error, where it read as current | The result is shown only while the phase is `done` |
| Low: "usually takes under a minute" is optimistic for a slow model (the limit is 300 s) | Left as it is; the Stop button stays available |

Confirmed by the review: a project switch remounts the screen (the shell keys each section by project), so a result never shows under another project; transcript and facts are rendered as text only; the server sets no deadline of its own on a task run, so the task's limit is the one that applies.

---

## Follow-up 3 (2026-12-05): no new menu entry; Live gets Online and Agent tabs

User, after seeing the running app: "do not add new menu" and "in the live ... i want the online and agent and in the agent we use current function and in the online we do meet or extention live."

So the separate **Meeting** toolbar entry of Task 5 is removed, and the meeting moves inside the existing **Live** section, which gets two tabs:

| Tab | What it shows |
|---|---|
| Online | The Live screen as it was: capture of a live online meeting. Nothing in it changes |
| Agent | The status meeting screen (`ui/screens/meeting/`), unchanged |

Already done by the orchestrating session: the shell files, the help file and the Rust host's section list are back to what they were before Task 5 (`sections.ts`, `toolbar-model.ts`, `Toolbar.tsx`, `screens.tsx`, `features.ts`, `shell.css`, the three shell test files, `welcome/help.ts`, `notify.rs`). The folder `ui/screens/meeting/` and its test glob in `desktop/package.json` stay.

Rules of the design:

- Both panels stay mounted and the hidden one gets the `hidden` attribute. A capture keeps running while the Agent tab shows, and a running meeting is not cancelled by a tab switch (the meeting screen aborts its run when it unmounts).
- The Online panel gets the section's `active` flag unchanged, so the capture screen behaves exactly as before.
- The Agent panel is mounted on first open, as its own chunk. A build compiled without the `auto_tasks` feature has no Agent tab, and neither has a launch where that feature is off: the meeting runs through that feature's task route.
- Live always opens on Online, and a "start capture" request from the tray or a notification switches to Online so the capture is seen.

### Task 7: The Online and Agent tabs in Live

**Files:**
- Create: `ui/screens/live/LiveTabs.tsx`
- Create: `ui/screens/live/tests/tabs.test.mjs`
- Modify: `ui/screens/live/index.tsx`, `ui/screens/live/live.css`
- Modify: `ui/screens/welcome/help.ts` (the `live` topic only), `CHANGELOG.md` (the Status meeting entry only)

**Interfaces:**
- Consumes: `LiveScreen` and `LiveDeps` (`ui/screens/live/LiveScreen.tsx`); the default export of `ui/screens/meeting/index.tsx` (a component taking `SectionProps`); `useFeatures()`, `isSectionEnabled(section, usable)`, `shellBus.subscribe(type, handler)` (returns an unsubscribe function), `SectionProps` from `@llmide/screens/shell`.
- Produces: `LiveTabs` with props `{ online: ReactNode; agent: ((visible: boolean) => ReactNode) | null; onCaptureRequest?(show: () => void): () => void; initialTab?: "online" | "agent" }`.

- [ ] **Step 1: Write the failing test**

Create `ui/screens/live/tests/tabs.test.mjs`:

```js
// The Live section's two tabs (LiveTabs.tsx): Online is the capture screen, Agent the status meeting.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bundleDir } from "../../../../desktop/scripts/test-outdir.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../../../..");
const req = createRequire(join(REPO, "desktop/package.json"));
const h = req("react").createElement;
const html = req("react-dom/server").renderToStaticMarkup;
let M;
before(async () => {
  const { build } = req("esbuild");
  const outfile = join(bundleDir("live-tabs"), "tabs.mjs");
  await build({ entryPoints: [join(HERE, "../LiveTabs.tsx")], outfile, bundle: true, format: "esm", platform: "node", packages: "external", jsx: "automatic", logLevel: "silent" });
  M = await import(pathToFileURL(outfile).href);
});

const online = () => h("p", null, "capture screen");

test("Online is the first tab; the Agent panel is not mounted until it is opened", () => {
  let calls = 0;
  const out = html(h(M.LiveTabs, { online: online(), agent: () => { calls += 1; return h("p", null, "agent meeting"); } }));
  assert.match(out, /role="tablist"/);
  assert.match(out, /id="lv-tab-online"[^>]*aria-selected="true"/);
  assert.match(out, /id="lv-tab-agent"[^>]*aria-selected="false"/);
  assert.match(out, /capture screen/);
  assert.doesNotMatch(out, /agent meeting/);
  assert.equal(calls, 0);
  assert.match(out, /id="lv-panel-agent"[^>]*hidden/);
  assert.doesNotMatch(out, /id="lv-panel-online"[^>]*hidden/);
});

test("opening Agent keeps the Online panel mounted and hidden, so a capture keeps running", () => {
  const seen = [];
  const out = html(h(M.LiveTabs, { initialTab: "agent", online: online(), agent: (visible) => { seen.push(visible); return h("p", null, "agent meeting"); } }));
  assert.match(out, /id="lv-tab-agent"[^>]*aria-selected="true"/);
  assert.match(out, /id="lv-tab-online"[^>]*aria-selected="false"/);
  assert.match(out, /id="lv-panel-online"[^>]*hidden[^>]*>.*capture screen/s);
  assert.match(out, /agent meeting/);
  assert.deepEqual(seen, [true]);
  assert.doesNotMatch(out, /id="lv-panel-agent"[^>]*hidden/);
});

test("without the agent meeting there is no Agent tab and Online is shown", () => {
  const out = html(h(M.LiveTabs, { initialTab: "agent", online: online(), agent: null }));
  assert.doesNotMatch(out, /lv-tab-agent|lv-panel-agent/);
  assert.match(out, /id="lv-tab-online"[^>]*aria-selected="true"/);
  assert.doesNotMatch(out, /id="lv-panel-online"[^>]*hidden/);
  assert.match(out, /capture screen/);
});
```

Run (from the repo root): `node --test --experimental-strip-types ui/screens/live/tests/tabs.test.mjs`
Expected: FAIL, esbuild cannot resolve `../LiveTabs.tsx`.

- [ ] **Step 2: Write the tabs**

Create `ui/screens/live/LiveTabs.tsx`:

```tsx
// The Live section's two tabs. Online is the capture of a live online meeting; Agent is a status meeting the app's
// agents hold about the open project. Both panels stay mounted and the hidden one is only hidden: a capture keeps
// running while the Agent tab shows, and a running agent meeting is not cancelled by a tab switch.
import { useEffect, useState, type ReactNode } from "react";

export type LiveTab = "online" | "agent";

export interface LiveTabsProps {
  /** The Online panel. Always mounted. */
  online: ReactNode;
  /** The Agent panel for its current visibility, or null when this build or feature set has no agent meeting. Mounted on first open, then kept. */
  agent: ((visible: boolean) => ReactNode) | null;
  /** Subscribes to "start capture" requests (tray, notification): `show` switches to Online so the capture is seen. Returns the unsubscribe function. */
  onCaptureRequest?(show: () => void): () => void;
  initialTab?: LiveTab;
}

export function LiveTabs({ online, agent, onCaptureRequest, initialTab = "online" }: LiveTabsProps) {
  const [tab, setTab] = useState<LiveTab>(initialTab);
  const [agentOpened, setAgentOpened] = useState(initialTab === "agent");
  useEffect(() => onCaptureRequest?.(() => setTab("online")), [onCaptureRequest]);
  // Without an agent meeting (the feature is off) only Online exists, whatever tab was chosen before.
  const shown: LiveTab = agent ? tab : "online";
  const choose = (next: LiveTab) => {
    setTab(next);
    if (next === "agent") setAgentOpened(true);
  };
  return (
    <div className="lv-section">
      <div className="lv-tabs" role="tablist" aria-label="Kind of meeting">
        <button type="button" role="tab" id="lv-tab-online" aria-selected={shown === "online"} aria-controls="lv-panel-online" className="lv-tab" title="Capture a live online meeting" onClick={() => choose("online")}>Online</button>
        {agent && <button type="button" role="tab" id="lv-tab-agent" aria-selected={shown === "agent"} aria-controls="lv-panel-agent" className="lv-tab" title="A status meeting held by the app's agents about the open project" onClick={() => choose("agent")}>Agent</button>}
      </div>
      <div id="lv-panel-online" role="tabpanel" aria-labelledby="lv-tab-online" className="lv-panel" hidden={shown !== "online"}>{online}</div>
      {agent && (
        <div id="lv-panel-agent" role="tabpanel" aria-labelledby="lv-tab-agent" className="lv-panel" hidden={shown !== "agent"}>
          {agentOpened && agent(shown === "agent")}
        </div>
      )}
    </div>
  );
}
```

Run the test from Step 1 again. Expected: PASS, 3 tests.

- [ ] **Step 3: Use the tabs in the Live section**

In `ui/screens/live/index.tsx`:

(a) Replace the first three lines

```tsx
import "./live.css";
import { useMemo } from "react";
import { core as shellCore, shellBus, type SectionProps } from "@llmide/screens/shell";
```

with

```tsx
import "./live.css";
import { lazy, Suspense, useCallback, useMemo } from "react";
import { core as shellCore, isSectionEnabled, shellBus, useFeatures, type SectionProps } from "@llmide/screens/shell";
import { LiveTabs } from "./LiveTabs.tsx";
```

(b) Directly above the line `export default function Live(`, add:

```tsx
declare const __FEATURE_AUTO_TASKS__: boolean | undefined;
// The Agent tab's screen is its own chunk. Like the Auto Tasks screen (shell/screens.tsx) it is left out of a build
// compiled without the auto_tasks feature: the status meeting runs through that feature's task route.
const AgentMeeting = typeof __FEATURE_AUTO_TASKS__ === "undefined" || __FEATURE_AUTO_TASKS__ ? lazy(() => import("../meeting/index.tsx")) : null;
```

(c) Change the function's signature from `export default function Live({ active }: SectionProps) {` to `export default function Live({ active, projectRoot }: SectionProps) {`. Leave the whole `const deps = useMemo<LiveDeps>(...)` statement exactly as it is.

(d) Replace the last statement of the function

```tsx
  return <LiveScreen active={active} deps={deps} />;
```

with

```tsx
  const features = useFeatures();
  // "autotasks" is the section of the auto_tasks feature; the meeting is available exactly when that section is.
  const agentOn = AgentMeeting !== null && isSectionEnabled("autotasks", features.usable);
  const onCaptureRequest = useCallback((show: () => void) => shellBus.subscribe("live-capture", show), []);
  return (
    <LiveTabs
      online={<LiveScreen active={active} deps={deps} />}
      agent={agentOn && AgentMeeting ? (visible) => (
        <Suspense fallback={<p className="lv-loading" role="status">Loading the agent meeting…</p>}>
          <AgentMeeting active={active && visible} projectRoot={projectRoot} />
        </Suspense>
      ) : null}
      onCaptureRequest={onCaptureRequest}
    />
  );
```

(e) `ui/screens/live/live.css` is one long line. Add these rules at the end of the file, on new lines (design tokens only; the tab look follows the Graph section's page tabs):

```css
.lv-section{display:flex;flex-direction:column;flex:1;min-height:0;min-width:0}
.lv-tabs{flex:none;display:flex;gap:2px;padding:8px 12px;border-bottom:1px solid var(--tok-color-border);background:var(--tok-color-surface)}
.lv-tab{min-height:28px;padding:0 14px;border:0;border-radius:6px;background:none;color:var(--tok-color-text-muted);font:inherit;font-weight:600;cursor:pointer}
.lv-tab:hover{color:var(--tok-color-text)}
.lv-tab[aria-selected="true"]{background:color-mix(in srgb,var(--tok-color-accent) 18%,var(--tok-color-surface2));color:var(--tok-color-text)}
.lv-panel{flex:1;min-height:0;min-width:0;overflow:auto}
.lv-loading{margin:16px;color:var(--tok-color-text-muted)}
```

Do not give `.lv-panel` a `display` value: the `hidden` attribute must keep hiding it.

- [ ] **Step 4: Help and changelog**

(a) In `ui/screens/welcome/help.ts`, in the `live` topic of `HELP_TOPICS` only, replace its `what` text

```
Capture and follow a live meeting. Captions become notes and action items.
```

with

```
Two kinds of meeting. Online: capture and follow a live meeting; captions become notes and action items. Agent: a status meeting in which the Docs, Code, Graph and Self-Heal agents report on the open project.
```

and add one more string at the end of that topic's `steps` array: `"For a status meeting, open the Agent tab and click Start meeting."`. Change nothing else in the file.

(b) In `CHANGELOG.md`, in the `## [Unreleased]` entry that begins `- **Status meeting:**`, replace its first sentence

```
a new Meeting screen in the toolbar holds a short meeting about the open project.
```

with

```
Live now has two tabs: Online is the capture of a live online meeting, as before, and Agent holds a short meeting about the open project.
```

Re-wrap that entry's lines to at most 120 characters, keeping the two-space continuation indent. Change nothing else in the file.

- [ ] **Step 5: Run the tests, the type check and the lint**

From the repo root:

```bash
node --test --experimental-strip-types ui/screens/live/tests/*.test.* ui/screens/meeting/tests/*.test.mjs ui/screens/shell/tests/*.test.mjs ui/screens/welcome/tests/*.test.mjs
make typecheck-desktop
make lint-ui
```

Expected: every test passes, and the type check and the lint exit 0. A shell test that needs a local port fails in the sandbox with `listen EPERM`: rerun that command outside the sandbox and say so.

### Review of Task 7 (Sonnet 5.5, 2026-12-05)

Verdict: approve, no High or Medium finding and nothing to fix. Confirmed by reading the code: the restored shell files and `notify.rs` equal their state before Task 5; a stored "meeting" section id is ignored on the next launch (`readStoredSection` accepts only selectable ids); the new `live-capture` subscriber only switches the tab and never takes the pending event, so a capture still starts; the capture screen keeps its `active` flag, polls while hidden and is correct when shown again; the meeting code stays out of the always-loaded Live chunk. Not tested by the render tests: clicking between the tabs.

---

## Follow-up 4 (2026-12-05): add an agent, remove an agent

User: "i want to have options of new agent and remove agent too."

**Design.** The meeting's attendee list becomes the user's, per project:

| Action | What it does |
|---|---|
| Remove | Takes any agent out of the meeting. A removed built-in agent (Docs, Code, Graph, Self-Heal) can be added back. The last agent cannot be removed |
| New agent | Adds a **folder agent**: a name and a folder of the project (for example "Tests" and `extension/tests`). It reports what git says about that folder: tracked files, uncommitted work there, its last change, and how many commits landed elsewhere since. Its status is a warning when the folder has uncommitted work. At most 6 |

A new agent is a folder agent, not a free-text persona, because every status in the meeting comes from a check the core runs; an agent without evidence could only repeat what the model invents.

How it travels: the Agent tab keeps the list in the webview's storage, one key per project. Each run sends it as the task's args: `agents` (the built-in ids that attend: `docs`, `code`, `graph`, `selfHeal`) and `custom` (folder agents, each `"Name=folder"`). A run that names no `agents` holds the meeting with all four, so the phone and older callers keep working. Auto Tasks and the scheduler send the same stored list. The core checks every value again: a folder stays inside the repository (no absolute path, no `..`) and reaches git only as a literal pathspec after `--`.

No API-version bump: the route and its shapes are unchanged; the task gains optional args in the registry.

Shared names (Tasks 8 and 9 run in parallel and must agree on these):

- Task args: `{ agents?: string[]; custom?: string[] }`. `custom` entries are `"<name>=<folder>"`.
- A folder agent's report in `result.reports`: `{ area: "folder", name: string, folder: string, status, facts }`.
- Name rule (both sides): `/^[\p{L}\p{N}][\p{L}\p{N} _-]{0,29}$/u`. Folder rule: at most 160 characters, relative, `/` separators, no `..` segment, no control character, does not start with `/`, `~`, `:` or `-`, is not a Windows drive path. An empty folder means the whole repository (`.`).

### Task 8: The core holds the meeting with the agents it is given

**Files:**
- Modify: `schema/tasks/registry.json` (args of `meeting.repo_status`), then regenerate
- Modify: `extension/agents/repo-status.mjs`, `extension/agents/tasks/status-meeting.mjs`, `extension/agents/task-runner.mjs`, `schema/prompts/status-meeting.md`
- Test: `extension/tests/repo-status.test.mjs`, `extension/tests/status-meeting.test.mjs`, `extension/tests/task-runner-status-meeting.test.mjs`, `extension/tests/tasks-status-meeting-route.test.mjs`

- [ ] **Step 1: The collectors' failing tests**

In `extension/tests/repo-status.test.mjs`, add `collectFolder` and `parseCustomAgent` to the import list from `'../agents/repo-status.mjs'`, and add these tests at the end of the file:

```js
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
```

Run (from `extension/`): `node --test --experimental-strip-types --import ./tests/isolate-addons.mjs tests/repo-status.test.mjs`
Expected: FAIL, `collectFolder` and `parseCustomAgent` are not exported.

- [ ] **Step 2: The folder agent's collector**

In `extension/agents/repo-status.mjs`:

(a) Directly below the line `const OPEN = ['new', 'fixing', 'proposed', 'needsHuman'];` add:

```js
/** The built-in agents, in meeting order. */
export const BUILTIN_AREAS = Object.freeze(['docs', 'code', 'graph', 'selfHeal']);
export const MAX_CUSTOM_AGENTS = 6;
const AGENT_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} _-]{0,29}$/u;
```

(b) Directly above the comment line `/** All four reports for one project, in meeting order. ...` add:

```js
/**
 * A folder agent from its "Name=folder" form, or null when it is not valid. The folder is relative to the repository
 * and stays inside it: no absolute path, no `..`, and no leading `:` or `-` (git would read those as pathspec magic
 * or an option). An empty folder is the whole repository.
 */
export function parseCustomAgent(entry) {
  if (typeof entry !== 'string') return null;
  const at = entry.indexOf('=');
  if (at < 1) return null;
  const name = entry.slice(0, at).trim();
  const folder = entry.slice(at + 1).trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '') || '.';
  if (!AGENT_NAME_RE.test(name)) return null;
  const bad = folder.length > 160 || /^[/~:-]/.test(folder) || /^[A-Za-z]:/.test(folder)
    || folder.split('/').includes('..') || [...folder].some((c) => c.charCodeAt(0) < 32);
  return bad ? null : { name, folder };
}

/** A folder agent's evidence: what git says about one folder. `git` is bound to the repository: (args) => Promise<string | null>. */
export async function collectFolder({ name, folder }, git) {
  const base = { area: 'folder', name, folder };
  const where = folder === '.' ? 'the repository' : folder;
  // A literal pathspec after `--`: no glob, no magic, never an option.
  const spec = `:(literal)${folder}`;
  const listed = await git(['ls-files', '-z', '--', spec]);
  if (listed === null) return { ...base, status: 'unknown', facts: ['No git repository was found, so this folder could not be read.'] };
  const files = listed.split('\0').filter(Boolean).length;
  if (files === 0) return { ...base, status: 'unknown', facts: [`The repository tracks no file under ${where}.`] };
  const changed = rows(await git(['status', '--porcelain', '--', spec])).length;
  const last = /^([0-9a-f]{7,40})\t([\s\S]*)$/.exec((await git(['log', '-1', '--format=%h%x09%s', '--', spec])) ?? '');
  const since = last ? Number((await git(['rev-list', '--count', `${last[1]}..HEAD`])) ?? NaN) : NaN;
  const facts = [
    `${n(files, 'file')} tracked under ${where}.`,
    changed === 0 ? 'Nothing there is uncommitted.' : `${n(changed, 'file')} there changed and not committed.`,
  ];
  if (last) facts.push(`It last changed in commit ${last[1]}: "${last[2].slice(0, 120)}".`);
  if (Number.isFinite(since) && since > 0) facts.push(`${n(since, 'commit')} landed elsewhere since.`);
  return { ...base, status: changed > 0 ? 'warn' : 'ok', facts };
}
```

(c) Replace the whole `collectRepoStatus` function (and its comment line) with:

```js
/**
 * The reports for one project, in meeting order: the built-in agents named in `agents` (all four by default), then the
 * folder agents in `custom`. `git` is (cwd, args) => Promise<string | null>.
 */
export async function collectRepoStatus({ projectRoot, git, incidents = [], selfHealOn = false, agents = BUILTIN_AREAS, custom = [] }) {
  const repo = findRepo(projectRoot);
  const inRepo = (args) => (repo ? git(repo.root, args) : Promise.resolve(null));
  const name = basename(projectRoot);
  const builtin = {
    docs: () => collectDocs(repo?.root ?? projectRoot, inRepo),
    code: () => collectCode(inRepo),
    graph: () => collectGraph(projectRoot, inRepo),
    selfHeal: () => collectSelfHeal(incidents, selfHealOn),
  };
  const reports = [];
  for (const area of BUILTIN_AREAS) if (agents.includes(area)) reports.push(await builtin[area]());
  for (const agent of custom) reports.push(await collectFolder(agent, inRepo));
  return { repo: repo && repo.label !== '.' ? `${name}/${repo.label}` : name, reports };
}
```

Run the test from Step 1 again. Expected: PASS for the whole file (14 tests).

- [ ] **Step 3: The meeting's failing tests**

In `extension/tests/status-meeting.test.mjs`:

(a) Add `attendeesOf` to the names destructured from `await import('../agents/tasks/status-meeting.mjs')`.

(b) Replace the `OPENING` constant with:

```js
const OPENING = '[Moderator] Status meeting for demo. Attending: Docs agent, Code agent, Graph agent, Self-Heal agent.';
```

(c) Replace the line `  assert.ok(h.seen.prompts[0].includes(JSON.stringify(reports)));` with:

```js
  // The model is given each agent under the name it speaks with, never an internal id.
  assert.ok(h.seen.prompts[0].includes(JSON.stringify(reports.map((r, i) => ({ speaker: AGENTS[i], status: r.status, facts: r.facts })))));
  assert.ok(h.seen.prompts[0].includes('These agents attend: Docs agent, Code agent, Graph agent, Self-Heal agent.'));
  assert.deepEqual([h.seen.collect.agents, h.seen.collect.custom], [['docs', 'code', 'graph', 'selfHeal'], []]);
```

(d) `minutesOf` now takes the attendee names as its second argument. Change the three calls in this file: `minutesOf(partial)` → `minutesOf(partial, AGENTS)`, `minutesOf('not json')` → `minutesOf('not json', AGENTS)`, and in the test `minutesOf caps the turns, the lists and the length of a turn` add `, AGENTS` as the second argument of its `minutesOf(JSON.stringify({ ... }))` call.

(e) Add these two tests directly after the test `the meeting runs on the model Settings names for it, and on that model only`:

```js
test('attendeesOf: all four by default, only the kept ones when named, plus folder agents with free names', () => {
  assert.deepEqual(attendeesOf(), { agents: ['docs', 'code', 'graph', 'selfHeal'], custom: [] });
  assert.deepEqual(attendeesOf({ agents: ['graph', 'docs', 'nonsense'], custom: ['Tests=extension/tests'] }), {
    agents: ['docs', 'graph'], custom: [{ name: 'Tests', folder: 'extension/tests' }],
  });
  assert.deepEqual(attendeesOf({ agents: [], custom: ['Tests=tests'] }), { agents: [], custom: [{ name: 'Tests', folder: 'tests' }] });
  const refused = [{ agents: [] }, { custom: ['Tests=../x'] }, { custom: ['Moderator=src'] }, { custom: ['code agent=src'] }, { custom: ['Tests=a', 'tests=b'] }];
  for (const args of refused) assert.throws(() => attendeesOf(args), { code: 'TASK_BAD_ARG' }, JSON.stringify(args));
});

test('a meeting with an agent removed and a folder agent added: they attend, speak and get a status under their own names', async () => {
  const picked = [
    { area: 'code', status: 'warn', facts: ['3 files changed and not committed (1 untracked).'] },
    { area: 'folder', name: 'Tests', folder: 'extension/tests', status: 'ok', facts: ['2 files tracked under extension/tests.'] },
  ];
  const said = JSON.stringify({
    turns: [{ speaker: 'Code agent', text: '3 files wait.' }, { speaker: 'Tests', text: '2 files tracked.' }, { speaker: 'Docs agent', text: 'I am not in this meeting.' }],
    summary: '', conflicts: [], actions: [],
  });
  const h = harness({ runClaude: async () => said });
  h.deps.collect = async (input) => { h.seen.collect = input; return { repo: 'demo', reports: picked }; };
  const out = await h.run({ args: { agents: ['code'], custom: ['Tests=extension/tests'] } });
  assert.deepEqual([h.seen.collect.agents, h.seen.collect.custom], [['code'], [{ name: 'Tests', folder: 'extension/tests' }]]);
  assert.ok(h.seen.prompts[0].includes('These agents attend: Code agent, Tests.'));
  assert.ok(h.seen.prompts[0].includes(JSON.stringify([
    { speaker: 'Code agent', status: 'warn', facts: picked[0].facts },
    { speaker: 'Tests', status: 'ok', facts: picked[1].facts },
  ])));
  assert.deepEqual(out.output.split('\n'), [
    '[Moderator] Status meeting for demo. Attending: Code agent, Tests.',
    '[Code agent] Warning. 3 files wait.',
    '[Tests] OK. 2 files tracked.',
    '[Moderator] Overall status: Warning. Code agent: Warning. Tests: OK. These statuses come from the checks, not from the discussion.',
  ]);
  // A meeting nobody attends is refused before anything is collected or filed.
  h.seen.collect = null;
  await assert.rejects(h.run({ args: { agents: [] } }), { code: 'TASK_BAD_ARG' });
  assert.equal(h.seen.collect, null);
  assert.equal(h.seen.finalized.length, 1);
});
```

Run (from `extension/`): `node --test --experimental-strip-types --import ./tests/isolate-addons.mjs tests/status-meeting.test.mjs`
Expected: FAIL (`attendeesOf` is not exported; the opening line and the evidence differ).

- [ ] **Step 4: The meeting with its attendee list**

In `extension/agents/tasks/status-meeting.mjs`:

(a) Replace the import line `import { collectRepoStatus, overallOf } from '../repo-status.mjs';` with:

```js
import { BUILTIN_AREAS, MAX_CUSTOM_AGENTS, collectRepoStatus, overallOf, parseCustomAgent } from '../repo-status.mjs';
```

(b) Delete the line `const NAMES = Object.values(SPEAKERS);`, and replace the line `const MAX_TURNS = 8;     // four reports and at most four replies (the prompt's rule)` with:

```js
const MAX_REPLIES = 4;   // each agent reports once, then at most four replies (the prompt's rule)
```

(c) Move the line `const fail = (code, message) => Object.assign(new Error(message), { code });` from where it is now to directly below the line `const list = (v) => (Array.isArray(v) ? v : []);`, and directly below it add:

```js
/** The name an agent speaks under: a built-in area's fixed name, or the name the user gave a folder agent. */
const speakerOf = (report) => (report.area === 'folder' ? report.name : SPEAKERS[report.area]);

/**
 * Who attends, from the task's args: the built-in agents the caller kept (all four when it names none) and its folder
 * agents ("Name=folder"). A name is used once: no two agents, and no agent and the Moderator or the Note taker, speak
 * under the same name.
 */
export function attendeesOf(args = {}) {
  const agents = Array.isArray(args.agents) ? BUILTIN_AREAS.filter((area) => args.agents.includes(area)) : [...BUILTIN_AREAS];
  const taken = new Set([MODERATOR, NOTE_TAKER, ...Object.values(SPEAKERS)].map((name) => name.toLowerCase()));
  const custom = [];
  for (const entry of Array.isArray(args.custom) ? args.custom.slice(0, MAX_CUSTOM_AGENTS) : []) {
    const agent = parseCustomAgent(entry);
    if (!agent || taken.has(agent.name.toLowerCase())) {
      throw fail('TASK_BAD_ARG', `"${String(entry).slice(0, 60)}" is not a usable agent. Give it a name no other agent has (letters, digits, spaces) and a folder inside the project.`);
    }
    taken.add(agent.name.toLowerCase());
    custom.push(agent);
  }
  if (agents.length + custom.length === 0) throw fail('TASK_BAD_ARG', 'The meeting needs at least one agent.');
  return { agents, custom };
}
```

(d) Replace the whole `minutesOf` function (with its comment) with:

```js
/** The model's reply as minutes, or null when it is not a usable meeting (every attending agent must have spoken). */
export function minutesOf(reply, names) {
  const parsed = tryParseJSON(reply);
  if (!parsed || !Array.isArray(parsed.turns)) return null;
  const turns = parsed.turns
    .map((t) => ({ speaker: t?.speaker, text: text(t?.text) }))
    .filter((t) => names.includes(t.speaker) && t.text)
    .slice(0, names.length + MAX_REPLIES);
  if (!names.every((name) => turns.some((t) => t.speaker === name))) return null;
  return {
    turns,
    summary: text(parsed.summary),
    conflicts: list(parsed.conflicts).map(text).filter(Boolean).slice(0, MAX_LIST),
    actions: list(parsed.actions).map((a) => ({ owner: text(a?.owner), text: text(a?.text) })).filter((a) => a.text).slice(0, MAX_LIST),
  };
}
```

(e) In `scripted`, replace `speaker: SPEAKERS[r.area]` with `speaker: speakerOf(r)`. In `withStatus`, replace `reports.find((r) => SPEAKERS[r.area] === turn.speaker)` with `reports.find((r) => speakerOf(r) === turn.speaker)`.

(f) In `runStatusMeeting`:
- change the signature to `export async function runStatusMeeting({ userId, projectRoot, args = {}, signal, deps = {} }) {`;
- directly after the two guard lines (`PROJECT_REQUIRED`, `TASK_NOT_IMPLEMENTED`) add `const attending = attendeesOf(args);`;
- in the object passed to `collectRepoStatus`, after the `incidents:` line, add the two lines `agents: attending.agents,` and `custom: attending.custom,`;
- directly after that call (before `const overall`), add `const names = reports.map(speakerOf);`;
- replace `PROMPT.render({ repo, evidence: JSON.stringify(reports) }),` with:

```js
        // Each agent under the name it speaks with: the model never sees an internal area id.
        PROMPT.render({
          repo,
          agents: names.join(', '),
          evidence: JSON.stringify(reports.map((r) => ({ speaker: speakerOf(r), status: r.status, facts: r.facts }))),
        }),
```

- replace `minutes = minutesOf(reply);` with `minutes = minutesOf(reply, names);`;
- in the `verdict` line replace `${SPEAKERS[r.area]}` with `${speakerOf(r)}`;
- replace the opening line's text `` `Status meeting for ${repo}. On the agenda: documentation, code, graph and Self-Heal.` `` with `` `Status meeting for ${repo}. Attending: ${names.join(', ')}.` ``;
- replace `participants: [MODERATOR, ...NAMES, NOTE_TAKER],` with `participants: [MODERATOR, ...names, NOTE_TAKER],`.

(g) In the file's header comment, replace `Four agents (Docs, Code,` + newline + `// Graph, Self-Heal) each bring` with wording that says the agents are the built-in four (Docs, Code, Graph, Self-Heal) the caller kept plus its folder agents; keep each comment line at most 120 characters.

(h) Replace the whole of `schema/prompts/status-meeting.md` with (the version goes from 1 to 2 because the text changes; the file ends with one newline after `{{evidence}}`):

```
---
id: status-meeting
version: 2
---
You write the transcript of a short status meeting about one software repository. These agents attend: {{agents}}. Each agent knows only its own evidence, given below as JSON: the name it speaks under (speaker), a status the system already decided (ok, warn, fail or unknown) and its facts.

Rules:
- Use only the facts given. Never add a number, a file name, a cause or a result that is not in the evidence.
- Never contradict a status. An agent whose status is unknown says what it could not check.
- A speaker is always one of the names above, written exactly as given.
- Round 1: each agent speaks once, in the order the names are given above. The system prints the agent's status in front of this turn, so the agent does not repeat the status word: it states its facts in 1 to 3 sentences.
- Round 2: an agent speaks again only when another agent's facts bear on its own area (for example, the graph is older than commits another agent reported). At most 4 more turns; none when nothing connects.
- summary: 2 to 4 sentences a busy person can act on. The overall state first, then what needs attention.
- conflicts: one sentence for each place where two agents' facts disagree or one area lags behind another. An empty list when there is none.
- actions: concrete next steps, most important first, at most 5, each owned by one of the names above. An empty list when every status is ok.
- Write in English.

Reply with one JSON object and nothing else, in this shape:
{"turns":[{"speaker":"<one of the names>","text":"..."}],"summary":"...","conflicts":["..."],"actions":[{"owner":"<one of the names>","text":"..."}]}

Repository: {{repo}}
Evidence:
{{evidence}}
```

Run the test from Step 3 again. Expected: PASS, 12 tests.

- [ ] **Step 5: Args through the registry, the runner and the route**

(a) In `schema/tasks/registry.json`, in the task whose `"id"` is `"meeting.repo_status"`, inside its `"runner"` object, add this member directly after the `"needs"` array (keep the file's two-space indentation):

```json
        "args": {
          "agents": {
            "type": "string[]",
            "maxLength": 16,
            "maxItems": 8
          },
          "custom": {
            "type": "string[]",
            "maxLength": 200,
            "maxItems": 6
          }
        },
```

Then, from the repo root: `node scripts/gen-task-registry.mjs && node scripts/gen-task-registry.mjs --check && node scripts/conformance-tasks.mjs`. Expected: all exit 0. Never hand-edit the generated files.

(b) In `extension/agents/task-runner.mjs`, in the `status-meeting` branch, replace `({ userId, projectRoot, signal, deps })` with `({ userId, projectRoot, args, signal, deps })`.

(c) In `extension/tests/task-runner-status-meeting.test.mjs`, in the first test, change the `runCoreTask` call's `args: {}` to `args: { agents: ['code'] }` and add after the line `assert.equal(seen.projectRoot, '/p');`:

```js
  assert.deepEqual(seen.args, { agents: ['code'] });
```

(d) In `extension/tests/tasks-status-meeting-route.test.mjs`, in the first test, directly before the line that starts `const refused = await post(`, add:

```js
  const picked = await post(member, { projectId: 'p1', args: { agents: ['code'], custom: ['Tests=extension/tests'] } }, ports);
  assert.equal(picked.status, 200);
  assert.deepEqual(seen.args, { agents: ['code'], custom: ['Tests=extension/tests'] });
  for (const args of [{ custom: ['x'.repeat(201)] }, { agents: Array.from({ length: 9 }, () => 'code') }, { other: 'x' }]) {
    const bad = await post(member, { projectId: 'p1', args }, ports);
    assert.deepEqual([bad.status, bad.body.error.code], [400, 'VALIDATION_FAILED'], JSON.stringify(args).slice(0, 60));
  }
```

- [ ] **Step 6: Run everything this task touches**

From `extension/`:

```bash
node --test --experimental-strip-types --import ./tests/isolate-addons.mjs tests/repo-status.test.mjs tests/status-meeting.test.mjs tests/task-runner-status-meeting.test.mjs tests/tasks-status-meeting-route.test.mjs tests/task-routes.test.mjs tests/tier-routing.test.mjs tests/prompts.test.mjs
npx eslint --max-warnings 0 agents/repo-status.mjs agents/tasks/status-meeting.mjs agents/task-runner.mjs tests/repo-status.test.mjs tests/status-meeting.test.mjs tests/task-runner-status-meeting.test.mjs tests/tasks-status-meeting-route.test.mjs
```

and from the repo root: `node --test --experimental-strip-types ui/screens/tasks/tests/*.test.*`

Expected: every test passes and the linter prints nothing.

### Task 9: New agent and Remove in the Agent tab

**Files:**
- Create: `ui/screens/meeting/agents.ts`, `ui/screens/meeting/tests/agents.test.mjs`
- Modify: `ui/screens/meeting/meeting-model.ts`, `ui/screens/meeting/MeetingScreen.tsx`, `ui/screens/meeting/index.tsx`, `ui/screens/meeting/meeting.css`, `ui/screens/meeting/tests/entry.ts`, `ui/screens/meeting/tests/meeting-model.test.mjs`, `ui/screens/meeting/tests/components.test.mjs`
- Modify: `ui/screens/tasks/run-registered.ts`

- [ ] **Step 1: The attendee list's failing test**

Create `ui/screens/meeting/tests/agents.test.mjs`:

```js
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_AGENTS, addFolderAgent, attendees, meetingArgs, normalizeFolder, readAgents, removeAgent, removedBuiltins, restoreBuiltin, writeAgents,
} from "../agents.ts";

function memoryStorage() {
  const map = new Map();
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => { map.set(k, String(v)); }, removeItem: (k) => { map.delete(k); }, map };
}

test("by default the four built-in agents attend and the args name them", () => {
  assert.deepEqual(attendees(DEFAULT_AGENTS).map((a) => a.label), ["Docs agent", "Code agent", "Graph agent", "Self-Heal agent"]);
  assert.deepEqual(meetingArgs(DEFAULT_AGENTS), { agents: ["docs", "code", "graph", "selfHeal"], custom: [] });
  assert.deepEqual(removedBuiltins(DEFAULT_AGENTS), []);
});

test("removing and adding back a built-in agent; the last agent cannot be removed", () => {
  let a = removeAgent(DEFAULT_AGENTS, "builtin:selfHeal");
  assert.deepEqual(meetingArgs(a).agents, ["docs", "code", "graph"]);
  assert.deepEqual(removedBuiltins(a).map((b) => b.id), ["selfHeal"]);
  a = restoreBuiltin(a, "selfHeal");
  assert.deepEqual(a, DEFAULT_AGENTS);
  let one = DEFAULT_AGENTS;
  for (const id of ["docs", "code", "graph"]) one = removeAgent(one, `builtin:${id}`);
  assert.deepEqual(attendees(one).map((x) => x.label), ["Self-Heal agent"]);
  assert.equal(removeAgent(one, "builtin:selfHeal"), one, "a meeting needs at least one agent");
  assert.equal(removeAgent(one, "builtin:nope"), one);
});

test("a new agent is a name and a folder of the project; both are checked", () => {
  const added = addFolderAgent(DEFAULT_AGENTS, "  Tests ", "./extension/tests/");
  assert.equal(added.ok, true);
  assert.deepEqual(added.agents.custom, [{ name: "Tests", folder: "extension/tests" }]);
  assert.deepEqual(attendees(added.agents).at(-1), { key: "folder:Tests", label: "Tests", detail: "extension/tests", builtin: false });
  assert.deepEqual(meetingArgs(added.agents).custom, ["Tests=extension/tests"]);
  assert.deepEqual(addFolderAgent(DEFAULT_AGENTS, "All", "").agents.custom, [{ name: "All", folder: "." }]);
  const refused = [["", "src"], ["Bad/name", "src"], ["x".repeat(31), "src"], ["Tests", "/etc"], ["Tests", "../x"], ["Tests", "~/x"], ["Tests", "C:/x"], ["Tests", ":(top)x"], ["Tests", "-rf"],
    ["Moderator", "src"], ["note taker", "src"], ["code agent", "src"]];
  for (const [name, folder] of refused) {
    const r = addFolderAgent(DEFAULT_AGENTS, name, folder);
    assert.equal(r.ok, false, `${name} / ${folder}`);
    assert.ok(r.error.length > 10);
  }
  assert.equal(addFolderAgent(added.agents, "tests", "other").ok, false, "a name is used once, whatever its case");
  let full = DEFAULT_AGENTS;
  for (let i = 0; i < 6; i += 1) full = addFolderAgent(full, `Agent ${i}`, `f${i}`).agents;
  assert.equal(addFolderAgent(full, "Seventh", "f7").ok, false, "at most 6 folder agents");
  assert.equal(removeAgent(added.agents, "folder:Tests").custom.length, 0);
});

test("normalizeFolder keeps a folder inside the project", () => {
  assert.equal(normalizeFolder(" a\\b/ "), "a/b");
  assert.equal(normalizeFolder(""), ".");
  for (const bad of ["/a", "~/a", "a/../b", "..", "C:\\a", ":x", "-x", "a\nb", "f".repeat(161)]) assert.equal(normalizeFolder(bad), null, bad);
});

test("the list is kept per project, and a damaged record falls back to the default", () => {
  const storage = memoryStorage();
  const mine = addFolderAgent(removeAgent(DEFAULT_AGENTS, "builtin:graph"), "Tests", "tests").agents;
  writeAgents("/p/one", mine, storage);
  assert.deepEqual(readAgents("/p/one", storage), mine);
  assert.deepEqual(readAgents("/p/two", storage), DEFAULT_AGENTS);
  storage.setItem("llmide.meeting.agents.v1:/p/bad", "{not json");
  assert.deepEqual(readAgents("/p/bad", storage), DEFAULT_AGENTS);
  storage.setItem("llmide.meeting.agents.v1:/p/odd", JSON.stringify({ off: ["docs", "nope", 7], custom: [{ name: "Ok", folder: "src" }, { name: "Bad", folder: "../x" }, "x"] }));
  assert.deepEqual(readAgents("/p/odd", storage), { off: ["docs"], custom: [{ name: "Ok", folder: "src" }] });
  storage.setItem("llmide.meeting.agents.v1:/p/none", JSON.stringify({ off: ["docs", "code", "graph", "selfHeal"], custom: [] }));
  assert.deepEqual(readAgents("/p/none", storage), DEFAULT_AGENTS, "a stored list with nobody in it is not kept");
});
```

Run (from the repo root): `node --test --experimental-strip-types ui/screens/meeting/tests/agents.test.mjs`
Expected: FAIL, the module `../agents.ts` is not found.

- [ ] **Step 2: The attendee list**

Create `ui/screens/meeting/agents.ts`:

```ts
// Who attends the status meeting, per project. A built-in agent can be removed and added back; a folder agent has a
// name and a folder of the project and reports what git says about that folder (extension/agents/repo-status.mjs
// collectFolder). The list lives in the webview's storage, one key per project root. The core checks every value again.
import { isRecord } from "../../kit/src/decode.ts";

export interface BuiltinAgent { id: string; label: string; about: string }
export const BUILTIN_AGENTS: readonly BuiltinAgent[] = [
  { id: "docs", label: "Docs agent", about: "Dead documentation links, and how far the code moved since the docs changed" },
  { id: "code", label: "Code agent", about: "Uncommitted and unpushed work, merge conflicts" },
  { id: "graph", label: "Graph agent", about: "Whether the code graph is older than the code" },
  { id: "selfHeal", label: "Self-Heal agent", about: "Open Self-Heal incidents of the app" },
];
export const MAX_CUSTOM_AGENTS = 6;

export interface FolderAgent { name: string; folder: string }
export interface MeetingAgents {
  /** Ids of the built-in agents the user removed. */
  off: string[];
  custom: FolderAgent[];
}
export interface MeetingArgs { agents: string[]; custom: string[] }
export const DEFAULT_AGENTS: MeetingAgents = Object.freeze({ off: [], custom: [] }) as MeetingAgents;

const PREFIX = "llmide.meeting.agents.v1:";
// The same rules as the core's parseCustomAgent (extension/agents/repo-status.mjs).
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} _-]{0,29}$/u;
const RESERVED = new Set(["moderator", "note taker", ...BUILTIN_AGENTS.map((a) => a.label.toLowerCase())]);

/** A folder as the core accepts it: relative to the project and inside it. "" is the whole project ("."). Null when refused. */
export function normalizeFolder(input: string): string | null {
  const folder = input.trim().replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "") || ".";
  const bad = folder.length > 160 || /^[/~:-]/.test(folder) || /^[A-Za-z]:/.test(folder)
    || folder.split("/").includes("..") || [...folder].some((c) => c.charCodeAt(0) < 32);
  return bad ? null : folder;
}

export interface Attendee { key: string; label: string; detail: string; builtin: boolean }

/** The agents that attend, in meeting order: the built-in ones that are not removed, then the folder agents. */
export function attendees(a: MeetingAgents): Attendee[] {
  return [
    ...BUILTIN_AGENTS.filter((b) => !a.off.includes(b.id)).map((b) => ({ key: `builtin:${b.id}`, label: b.label, detail: b.about, builtin: true })),
    ...a.custom.map((c) => ({ key: `folder:${c.name}`, label: c.name, detail: c.folder === "." ? "the whole project" : c.folder, builtin: false })),
  ];
}

/** The built-in agents the user removed, which New agent offers to add back. */
export function removedBuiltins(a: MeetingAgents): BuiltinAgent[] {
  return BUILTIN_AGENTS.filter((b) => a.off.includes(b.id));
}

/** Without the agent `key` names. The same list comes back when the key is unknown or it is the last agent. */
export function removeAgent(a: MeetingAgents, key: string): MeetingAgents {
  const list = attendees(a);
  if (list.length <= 1 || !list.some((x) => x.key === key)) return a;
  if (key.startsWith("builtin:")) return { ...a, off: [...a.off, key.slice("builtin:".length)] };
  return { ...a, custom: a.custom.filter((c) => `folder:${c.name}` !== key) };
}

export function restoreBuiltin(a: MeetingAgents, id: string): MeetingAgents {
  return a.off.includes(id) ? { ...a, off: a.off.filter((x) => x !== id) } : a;
}

export type AddResult = { ok: true; agents: MeetingAgents } | { ok: false; error: string };

/** A new folder agent, or why it cannot be added. */
export function addFolderAgent(a: MeetingAgents, nameInput: string, folderInput: string): AddResult {
  const name = nameInput.trim();
  if (!NAME_RE.test(name)) return { ok: false, error: "Give the agent a name of 1 to 30 letters, digits or spaces, starting with a letter or digit." };
  const lower = name.toLowerCase();
  if (RESERVED.has(lower) || a.custom.some((c) => c.name.toLowerCase() === lower)) return { ok: false, error: `Another speaker in the meeting is already called ${name}.` };
  const folder = normalizeFolder(folderInput);
  if (folder === null) return { ok: false, error: "The folder must be inside the project: a relative path such as extension/tests, without .. in it." };
  if (a.custom.length >= MAX_CUSTOM_AGENTS) return { ok: false, error: `A meeting has at most ${MAX_CUSTOM_AGENTS} agents of your own.` };
  return { ok: true, agents: { ...a, custom: [...a.custom, { name, folder }] } };
}

/** The task's args for this list (schema/tasks/registry.json `meeting.repo_status`: agents, custom). */
export function meetingArgs(a: MeetingAgents): MeetingArgs {
  return { agents: BUILTIN_AGENTS.filter((b) => !a.off.includes(b.id)).map((b) => b.id), custom: a.custom.map((c) => `${c.name}=${c.folder}`) };
}

/** The stored list for a project; anything unreadable, and a list nobody attends, is the default. */
export function readAgents(projectRoot: string, storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage): MeetingAgents {
  try {
    const raw: unknown = JSON.parse(storage?.getItem(PREFIX + projectRoot) ?? "null");
    if (!isRecord(raw)) return DEFAULT_AGENTS;
    const off = (Array.isArray(raw.off) ? raw.off : []).filter((x): x is string => typeof x === "string" && BUILTIN_AGENTS.some((b) => b.id === x));
    let agents: MeetingAgents = { off: [...new Set(off)], custom: [] };
    for (const c of Array.isArray(raw.custom) ? raw.custom : []) {
      if (!isRecord(c) || typeof c.name !== "string" || typeof c.folder !== "string") continue;
      const added = addFolderAgent(agents, c.name, c.folder);
      if (added.ok) agents = added.agents;
    }
    return attendees(agents).length === 0 ? DEFAULT_AGENTS : agents;
  } catch {
    return DEFAULT_AGENTS;
  }
}

export function writeAgents(projectRoot: string, agents: MeetingAgents, storage: Pick<Storage, "setItem"> | undefined = globalThis.localStorage): void {
  try { storage?.setItem(PREFIX + projectRoot, JSON.stringify(agents)); } catch { /* this session only */ }
}
```

Run the test from Step 1 again. Expected: PASS, 5 tests.

- [ ] **Step 3: The run sends the list, and a folder agent has its own name in the result**

In `ui/screens/meeting/meeting-model.ts`:

(a) Add this import below the existing imports: `import type { MeetingArgs } from "./agents.ts";`

(b) In `decodeMeeting`, replace the line

```ts
    return { area, label: AREA_LABEL[area] ?? area, status: statusOf(r.status), facts: strings(r.facts, 10, 600) };
```

with

```ts
    // A folder agent (area "folder") is shown under the name the user gave it.
    const label = area === "folder" ? strClip(r.name, 40) || "Agent" : AREA_LABEL[area] ?? area;
    return { area, label, status: statusOf(r.status), facts: strings(r.facts, 10, 600) };
```

(c) Replace the `runMeeting` function (with its comment) with:

```ts
/** One meeting on the open project with the given attendee list. The signal cancels it; the core then files nothing. */
export async function runMeeting(deps: MeetingRunDeps, projectRoot: string, signal?: AbortSignal, args?: MeetingArgs): Promise<MeetingView> {
  const projectId = await deps.projectId(projectRoot);
  const answer = await deps.core.request<unknown>(`/kb/tasks/${encodeURIComponent(MEETING_TASK_ID)}/run`, {
    method: "POST",
    // No args: the core holds the meeting with its four built-in agents.
    body: { projectId, args: args ?? {} },
    timeoutMs: MEETING_TIMEOUT_MS,
    ...(signal ? { signal } : {}),
  });
  return decodeMeeting(answer);
}
```

In `ui/screens/meeting/tests/meeting-model.test.mjs`:

(d) In the `answer` object's `result.reports` array, add a fourth report after the `other` one: `{ area: "folder", name: "Tests", folder: "extension/tests", status: "ok", facts: ["2 files tracked under extension/tests."] },` and in the test `decodeMeeting shows the statuses the core decided and who wrote the discussion` replace the `assert.deepEqual(v.areas.map(...` line with:

```js
  assert.deepEqual(v.areas.map((a) => [a.label, a.status]), [["Docs", "ok"], ["Code", "warn"], ["other", "unknown"], ["Tests", "ok"]]);
```

(e) In the test `runMeeting posts the task for the registered project with the task's own time limit`, add at the end:

```js
  await runMeeting({ core, projectId: async () => "p" }, "/p", undefined, { agents: ["code"], custom: ["Tests=extension/tests"] });
  assert.deepEqual(calls[1].init.body, { projectId: "p", args: { agents: ["code"], custom: ["Tests=extension/tests"] } });
```

Run: `node --test --experimental-strip-types ui/screens/meeting/tests/meeting-model.test.mjs`. Expected: PASS, 4 tests.

- [ ] **Step 4: The Agents block on the screen**

In `ui/screens/meeting/MeetingScreen.tsx`:

(a) Replace the two import lines

```tsx
import { Button, StatusBanner } from "@llmide/ui-kit";
import { STATUS_LABEL, type MeetingView } from "./meeting-model.ts";
```

with

```tsx
import { Button, ErrorText, Field, StatusBanner } from "@llmide/ui-kit";
import { STATUS_LABEL, type MeetingView } from "./meeting-model.ts";
import { DEFAULT_AGENTS, addFolderAgent, attendees, meetingArgs, removeAgent, removedBuiltins, restoreBuiltin, type MeetingAgents, type MeetingArgs } from "./agents.ts";
```

(b) Replace the `MeetingDeps` interface with:

```tsx
export interface MeetingDeps {
  run(projectRoot: string, signal: AbortSignal, args: MeetingArgs): Promise<MeetingView>;
  openLibrary(): void;
  openModelSettings(): void;
  /** The project's attendee list (agents.ts readAgents / writeAgents). */
  readAgents(projectRoot: string): MeetingAgents;
  writeAgents(projectRoot: string, agents: MeetingAgents): void;
}
```

(c) In `MeetingResult`, the status list uses `key={a.area}`; two folder agents share that area. Replace `<li key={a.area} className="mt-area"` with `` <li key={`${a.area}:${a.label}`} className="mt-area" ``.

(d) Directly above the line `export function MeetingScreen(` add this component:

```tsx
/** Who attends: every agent with its Remove button, and New agent (a name and a folder of the project). */
function AgentsPanel({ agents, disabled, onChange, initialAdding = false }: { agents: MeetingAgents; disabled: boolean; onChange(next: MeetingAgents): void; initialAdding?: boolean }) {
  const [adding, setAdding] = useState(initialAdding);
  const [name, setName] = useState("");
  const [folder, setFolder] = useState("");
  const [error, setError] = useState<string | null>(null);
  const list = attendees(agents);
  const removed = removedBuiltins(agents);
  const close = () => {
    setAdding(false);
    setName("");
    setFolder("");
    setError(null);
  };
  const add = () => {
    const result = addFolderAgent(agents, name, folder);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    onChange(result.agents);
    close();
  };
  return (
    <section className="mt-agents" aria-label="Agents in this meeting">
      <h3 className="mt-subtitle">Agents in this meeting</h3>
      <ul className="mt-agent-list">
        {list.map((a) => (
          <li key={a.key} className="mt-agent">
            <span className="mt-agent-name">{a.label}</span>
            <span className="mt-agent-detail">{a.detail}</span>
            <Button onClick={() => onChange(removeAgent(agents, a.key))} disabled={disabled || list.length === 1} label={list.length === 1 ? "A meeting needs at least one agent" : `Remove ${a.label} from the meeting`}>Remove</Button>
          </li>
        ))}
      </ul>
      {!adding && <div className="mt-actions"><Button onClick={() => setAdding(true)} disabled={disabled}>New agent</Button></div>}
      {adding && (
        <div className="mt-new">
          {removed.length > 0 && (
            <div className="mt-actions">
              <span className="mt-hint">Add back:</span>
              {removed.map((b) => <Button key={b.id} onClick={() => onChange(restoreBuiltin(agents, b.id))}>{b.label}</Button>)}
            </div>
          )}
          <Field label="Name" hint="For example: Tests"><input className="st-input" value={name} maxLength={30} onChange={(e) => setName(e.target.value)} /></Field>
          <Field label="Folder in the project" hint="For example: extension/tests. The agent reports what git says about this folder: uncommitted work there, its last change, and how far the rest of the code moved since.">
            <input className="st-input" value={folder} maxLength={160} onChange={(e) => setFolder(e.target.value)} />
          </Field>
          <ErrorText text={error} />
          <div className="mt-actions">
            <Button tone="primary" onClick={add}>Add agent</Button>
            <Button onClick={close}>Cancel</Button>
          </div>
        </div>
      )}
    </section>
  );
}
```

(e) Change the `MeetingScreen` signature to accept one more optional prop used by tests, `initialAdding`: replace

```tsx
export function MeetingScreen({ projectRoot, deps, initial = null }: { active: boolean; projectRoot: string | null; deps: MeetingDeps; initial?: MeetingView | null }) {
```

with

```tsx
export function MeetingScreen({ projectRoot, deps, initial = null, initialAdding = false }: { active: boolean; projectRoot: string | null; deps: MeetingDeps; initial?: MeetingView | null; initialAdding?: boolean }) {
```

(f) Inside `MeetingScreen`, directly below the line `const abortRef = useRef<AbortController | null>(null);`, add:

```tsx
  // The screen is mounted once per project (the shell keys a section by project), so reading the list once is enough.
  const [agents, setAgents] = useState<MeetingAgents>(() => (projectRoot ? deps.readAgents(projectRoot) : DEFAULT_AGENTS));
  const changeAgents = (next: MeetingAgents) => {
    setAgents(next);
    if (projectRoot) deps.writeAgents(projectRoot, next);
  };
```

(g) Replace `deps.run(projectRoot, abort.signal).then(` with `deps.run(projectRoot, abort.signal, meetingArgs(agents)).then(`.

(h) In the JSX, directly below the closing `</header>` tag, add:

```tsx
      {projectRoot && <AgentsPanel agents={agents} disabled={phase === "running"} onChange={changeAgents} initialAdding={initialAdding} />}
```

(i) In the header's hint paragraph, replace the text `The Docs, Code, Graph and Self-Heal agents report the current state of the open project.` with `The agents below report the current state of the open project.`

In `ui/screens/meeting/index.tsx`:

(j) Add the import `import { readAgents, writeAgents } from "./agents.ts";` below the other local imports, replace the `run:` line with

```tsx
    run: (root, signal, args) => runMeeting({ core, projectId: (r) => registeredProjectId(core, r) }, root, signal, args),
```

and add these two members to the `deps` object after `openModelSettings`:

```tsx
    readAgents: (root) => readAgents(root),
    writeAgents: (root, agents) => writeAgents(root, agents),
```

In `ui/screens/meeting/meeting.css`, add at the end:

```css
.mt-agents { display: flex; flex-direction: column; gap: 8px; }
.mt-subtitle { margin: 0; font-size: 13px; font-weight: 600; }
.mt-agent-list { display: flex; flex-direction: column; list-style: none; margin: 0; padding: 0; border: 1px solid var(--tok-color-border); border-radius: 8px; background: var(--tok-color-surface); }
.mt-agent { display: grid; grid-template-columns: 140px minmax(0, 1fr) auto; gap: 12px; align-items: center; padding: 6px 12px; border-top: 1px solid var(--tok-color-border); font-size: 13px; }
.mt-agent:first-child { border-top: 0; }
.mt-agent-name { font-weight: 600; overflow-wrap: anywhere; }
.mt-agent-detail { color: var(--tok-color-text-muted); overflow-wrap: anywhere; }
.mt-new { display: flex; flex-direction: column; gap: 8px; max-width: 520px; padding: 12px; border: 1px solid var(--tok-color-border); border-radius: 8px; background: var(--tok-color-surface); }
.mt-actions { align-items: center; }
```

- [ ] **Step 5: The screen's render tests**

In `ui/screens/meeting/tests/entry.ts`, add the line `export * from "../agents.ts";`.

In `ui/screens/meeting/tests/components.test.mjs`:

(a) Replace the `deps` constant with:

```js
const deps = {
  run: async () => { throw new Error("not used when rendering"); },
  openLibrary: noop,
  openModelSettings: noop,
  readAgents: () => M.DEFAULT_AGENTS,
  writeAgents: noop,
};
```

(Because `M` is set in `before`, turn `deps` into a function `const deps = () => ({ ... })` and call `deps()` at each use, or define it inside each test.)

(b) Add these tests at the end:

```js
test("the agents of the meeting are listed, each with a Remove button, and New agent is offered", () => {
  const out = html(h(M.MeetingScreen, { active: true, projectRoot: "/p", deps: deps() }));
  assert.match(out, /Agents in this meeting/);
  for (const name of ["Docs agent", "Code agent", "Graph agent", "Self-Heal agent"]) {
    assert.match(out, new RegExp(`aria-label="Remove ${name} from the meeting"`));
  }
  assert.equal((out.match(/class="mt-agent"/g) ?? []).length, 4);
  assert.match(out, />New agent</);
  assert.doesNotMatch(out, /Folder in the project/);
});

test("a folder agent is listed with its folder; the last agent cannot be removed", () => {
  const only = { off: ["docs", "code", "graph", "selfHeal"], custom: [{ name: "Tests", folder: "extension/tests" }] };
  const out = html(h(M.MeetingScreen, { active: true, projectRoot: "/p", deps: { ...deps(), readAgents: () => only } }));
  assert.equal((out.match(/class="mt-agent"/g) ?? []).length, 1);
  assert.match(out, /Tests<\/span><span class="mt-agent-detail">extension\/tests/);
  assert.match(out, /<button[^>]*disabled[^>]*aria-label="A meeting needs at least one agent"/);
});

test("New agent asks for a name and a folder, and offers removed built-in agents back", () => {
  const some = { off: ["graph"], custom: [] };
  const out = html(h(M.MeetingScreen, { active: true, projectRoot: "/p", deps: { ...deps(), readAgents: () => some }, initialAdding: true }));
  assert.match(out, /Add back:/);
  assert.match(out, />Graph agent<\/button>/);
  assert.match(out, /Name/);
  assert.match(out, /Folder in the project/);
  assert.match(out, />Add agent</);
});

test("without a project there is no agents block", () => {
  const out = html(h(M.MeetingScreen, { active: true, projectRoot: null, deps: deps() }));
  assert.doesNotMatch(out, /Agents in this meeting/);
});
```

Run: `node --test --experimental-strip-types ui/screens/meeting/tests/*.test.mjs`. Expected: PASS, 16 tests. If React writes an attribute in another order or escaping than a regular expression expects, adjust only that spelling in the expression, never what is asserted, and report it.

- [ ] **Step 6: Auto Tasks and the scheduler send the same list**

In `ui/screens/tasks/run-registered.ts`:

(a) Add the import `import { meetingArgs, readAgents } from "../meeting/agents.ts";` below the import of `./project.ts`.

(b) Directly below the line `if (tracked && !tracker) return refuse("Make a saved repository active in Settings → Repositories first.", "NO_REPOSITORY");` add:

```ts
  // The status meeting runs with the attendee list the Live → Agent tab keeps for this project.
  const meeting = task.runner.kind === "core-route" && task.runner.route === "status-meeting" ? meetingArgs(readAgents(projectRoot)) : null;
```

(c) Replace `args: tracker ?? agentArgs }` with `args: tracker ?? meeting ?? agentArgs }`.

- [ ] **Step 7: Run everything this task touches**

From the repo root:

```bash
node --test --experimental-strip-types ui/screens/meeting/tests/*.test.mjs ui/screens/live/tests/*.test.* ui/screens/tasks/tests/*.test.* ui/screens/autotasks/tests/*.test.*
make typecheck-desktop
make lint-ui
```

Expected: every test passes, and the type check and the lint exit 0.


---

## Follow-up 5 (2026-12-05): the agents speak, with a sound control, and captions at the side

User: "also add a agents sound control and that can te text in the side likre CC in the meet."

**Design.**

| Part | What it does |
|---|---|
| Voice | When a meeting finishes, its lines are read aloud in order with the webview's own speech synthesis (no network, no model). Each speaker keeps one of the available English voices |
| Sound control | A **Sound** switch (on by default), a **Volume** slider, and **Stop voice** / **Read aloud** on a finished meeting. Turning Sound off stops the voice at once. The choice is kept |
| Captions (CC) | The meeting's lines move to a panel at the side, like captions in Meet. While the voice reads, the panel shows the lines spoken so far, marks the one being spoken and keeps it in view. A **CC** switch hides or shows the panel |
| No voice in this window | The Sound switch is replaced by a note, and the meeting is shown as captions only |

The reading is local playback of text the core already returned: it changes nothing in the core, the task or the filed meeting. A long line is spoken in sentence-sized pieces, because some speech engines cut a long utterance short. The voice is unlocked inside the Start click, because some webviews only speak after a user gesture and the answer arrives seconds later.

### Task 10: Voices, the sound control and the captions panel

**Files:**
- Create: `ui/screens/meeting/speech.ts`, `ui/screens/meeting/tests/speech.test.mjs`
- Replace: `ui/screens/meeting/MeetingScreen.tsx` (whole file)
- Modify: `ui/screens/meeting/index.tsx`, `ui/screens/meeting/meeting.css`, `ui/screens/meeting/tests/entry.ts`, `ui/screens/meeting/tests/components.test.mjs`, `CHANGELOG.md`

**Interfaces:**
- Produces (in `speech.ts`): `SoundPrefs` `{ on, volume, captions }`, `DEFAULT_SOUND`, `readSound(storage?)`, `writeSound(prefs, storage?)`, `speechChunks(text, max?)`, `voiceIndexFor(speaker, speakers, voiceCount)`, `Voice` `{ available, voiceCount(), unlock(), speak(text, { voice, volume }), cancel() }`, `createVoice(synth?, Utterance?)`, `readLines(voice, lines, volume, onLine)` → a stop function.
- `MeetingDeps` gains `voice: Voice`, `readSound(): SoundPrefs`, `writeSound(prefs: SoundPrefs): void`. `MeetingScreen.tsx` also exports `Captions`.

- [ ] **Step 1: The voice's failing test**

Create `ui/screens/meeting/tests/speech.test.mjs`:

```js
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DEFAULT_SOUND, PIECE_GRACE_MS, PIECE_PER_CHAR_MS, createVoice, readLines, readSound, speechChunks, voiceIndexFor, writeSound } from "../speech.ts";

function memoryStorage() {
  const map = new Map();
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => { map.set(k, String(v)); } };
}

// A speech engine that records what it is asked to say and finishes an utterance only when told to.
function fakeSynth(voices = [{ lang: "en-US", name: "A" }, { lang: "ja-JP", name: "J" }, { lang: "en-GB", name: "B" }]) {
  const spoken = [];
  let pending = null;
  const synth = {
    cancelled: 0,
    getVoices: () => voices,
    speak(u) { spoken.push(u); pending = u; },
    cancel() { synth.cancelled += 1; const u = pending; pending = null; u?.onend?.(); },
    finish() { const u = pending; pending = null; u?.onend?.(); },
    fail() { const u = pending; pending = null; u?.onerror?.(); },
  };
  class Utterance { constructor(text) { this.text = text; this.voice = null; this.lang = ""; this.volume = 1; this.onend = null; this.onerror = null; } }
  return { synth, Utterance, spoken };
}
const tick = () => new Promise((r) => setImmediate(r));

test("the sound choice is kept, and anything unreadable is the default (sound on, captions on)", () => {
  const s = memoryStorage();
  assert.deepEqual(readSound(s), DEFAULT_SOUND);
  writeSound({ on: false, volume: 35, captions: false }, s);
  assert.deepEqual(readSound(s), { on: false, volume: 35, captions: false });
  s.setItem("llmide.meeting.sound.v1", "{broken");
  assert.deepEqual(readSound(s), DEFAULT_SOUND);
  s.setItem("llmide.meeting.sound.v1", JSON.stringify({ on: "yes", volume: 900, captions: 1 }));
  assert.deepEqual(readSound(s), { on: true, volume: 100, captions: true });
});

test("speechChunks splits at sentence ends and keeps every piece within the limit", () => {
  assert.deepEqual(speechChunks("Warning. 3 files changed! Is it pushed? Yes."), ["Warning.", "3 files changed!", "Is it pushed?", "Yes."]);
  const long = `${"word ".repeat(100).trim()}.`;
  const parts = speechChunks(long, 50);
  assert.ok(parts.length > 5 && parts.every((p) => p.length <= 50));
  assert.equal(parts.join(" "), long);
  assert.deepEqual(speechChunks("   "), []);
  assert.deepEqual(speechChunks("x".repeat(25), 10), ["x".repeat(10), "x".repeat(10), "x".repeat(5)]);
});

test("each speaker keeps one voice; with no voice everyone takes the default", () => {
  const speakers = ["Moderator", "Docs agent", "Code agent"];
  assert.deepEqual(speakers.map((s) => voiceIndexFor(s, speakers, 2)), [0, 1, 0]);
  assert.equal(voiceIndexFor("Docs agent", speakers, 2), 1);
  assert.equal(voiceIndexFor("Unknown", speakers, 2), 0);
  assert.equal(voiceIndexFor("Docs agent", speakers, 0), -1);
});

test("a line is spoken piece by piece in an English voice at the chosen volume", async () => {
  const f = fakeSynth();
  const voice = createVoice(f.synth, f.Utterance);
  assert.equal(voice.available, true);
  assert.equal(voice.voiceCount(), 2, "only the English voices are handed out");
  let done = false;
  const p = voice.speak("First. Second.", { voice: 1, volume: 50 }).then(() => { done = true; });
  assert.deepEqual(f.spoken.map((u) => u.text), ["First."]);
  assert.equal(f.spoken[0].voice.name, "B");
  assert.equal(f.spoken[0].volume, 0.5);
  f.synth.finish();
  assert.deepEqual(f.spoken.map((u) => u.text), ["First.", "Second."]);
  await tick();
  assert.equal(done, false);
  f.synth.fail();
  await p;
  assert.equal(done, true, "a piece that fails still ends the line");
});

test("cancel stops the rest of the line, and a later line is not held back by it", async () => {
  const f = fakeSynth();
  const voice = createVoice(f.synth, f.Utterance);
  const first = voice.speak("One. Two. Three.", { voice: 0, volume: 100 });
  voice.cancel();
  await first;
  assert.deepEqual(f.spoken.map((u) => u.text), ["One."], "nothing after the cancelled piece is spoken");
  const second = voice.speak("Next.", { voice: -1, volume: 100 });
  assert.equal(f.spoken.at(-1).text, "Next.");
  assert.equal(f.spoken.at(-1).voice, null, "-1 keeps the engine's default voice");
  f.synth.finish();
  await second;
});

test("without speech synthesis the voice is unavailable and speaking is a no-op", async () => {
  const voice = createVoice(undefined, undefined);
  assert.equal(voice.available, false);
  assert.equal(voice.voiceCount(), 0);
  voice.unlock();
  voice.cancel();
  await voice.speak("anything", { voice: 0, volume: 100 });
});

test("unlock speaks one silent, empty utterance inside the user's click", () => {
  const f = fakeSynth();
  createVoice(f.synth, f.Utterance).unlock();
  assert.deepEqual(f.spoken.map((u) => [u.text, u.volume]), [["", 0]]);
});

test("readLines speaks the meeting in order, one voice per speaker, and reports each line before it is spoken", async () => {
  const f = fakeSynth([{ lang: "en-US", name: "A" }, { lang: "en-GB", name: "B" }]);
  const voice = createVoice(f.synth, f.Utterance);
  const lines = [{ speaker: "Moderator", text: "Welcome." }, { speaker: "Docs agent", text: "All fine." }, { speaker: "Moderator", text: "Thanks." }];
  const seen = [];
  let volume = 40;
  readLines(voice, lines, () => volume, (i) => seen.push(i));
  assert.deepEqual(seen, [0]);
  assert.deepEqual(f.spoken.map((u) => [u.text, u.voice.name, u.volume]), [["Welcome.", "A", 0.4]]);
  volume = 90;
  f.synth.finish();
  await tick();
  assert.deepEqual(seen, [0, 1]);
  assert.deepEqual([f.spoken[1].text, f.spoken[1].voice.name, f.spoken[1].volume], ["All fine.", "B", 0.9], "the volume is read for each line");
  f.synth.finish();
  await tick();
  assert.equal(f.spoken[2].voice.name, "A", "a speaker keeps its voice");
  f.synth.finish();
  await tick();
  assert.deepEqual(seen, [0, 1, 2, null], "null once the last line was spoken");
});

test("stopping a reading speaks nothing more and reports nothing more", async () => {
  const f = fakeSynth();
  const voice = createVoice(f.synth, f.Utterance);
  const seen = [];
  const stop = readLines(voice, [{ speaker: "A", text: "One." }, { speaker: "B", text: "Two." }], () => 100, (i) => seen.push(i));
  stop();
  stop();
  await tick();
  assert.deepEqual(seen, [0]);
  assert.deepEqual(f.spoken.map((u) => u.text), ["One."]);
  assert.equal(f.synth.cancelled, 1, "the engine is cancelled once");
});

test("with no voice available a reading still walks every line (captions only)", async () => {
  const seen = [];
  readLines(createVoice(undefined, undefined), [{ speaker: "A", text: "One." }, { speaker: "B", text: "Two." }], () => 100, (i) => seen.push(i));
  await tick();
  await tick();
  await tick();
  assert.deepEqual(seen, [0, 1, null]);
});

test("the voice module parses on an older webview: no regex lookbehind", () => {
  const source = readFileSync(new URL("../speech.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source.replace(/\/\/.*$/gm, ""), /\(\?<[=!]/);
  assert.deepEqual(speechChunks("See README.md and v1.2 now. Done."), ["See README.md and v1.2 now.", "Done."], "a dot inside a word does not end a sentence");
});

test("a piece that never reports its end is given up after the grace time, so the reading goes on", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fakeSynth();
  const voice = createVoice(f.synth, f.Utterance);
  let done = false;
  const p = voice.speak("First. Second.", { voice: 0, volume: 100 }).then(() => { done = true; });
  assert.deepEqual(f.spoken.map((u) => u.text), ["First."]);
  t.mock.timers.tick(PIECE_GRACE_MS + "First.".length * PIECE_PER_CHAR_MS - 1);
  assert.equal(f.spoken.length, 1, "not before the grace time");
  t.mock.timers.tick(1);
  assert.deepEqual(f.spoken.map((u) => u.text), ["First.", "Second."]);
  f.spoken[0].onend();
  assert.equal(f.spoken.length, 2, "a late end of the given-up piece does not skip the next one");
  f.synth.finish();
  await p;
  assert.equal(done, true);
});

test("a speaker's voice is fixed for the whole reading, even when more voices load meanwhile", async () => {
  const voices = [{ lang: "en-US", name: "A" }];
  const f = fakeSynth(voices);
  const voice = createVoice(f.synth, f.Utterance);
  readLines(voice, [{ speaker: "X", text: "One." }, { speaker: "Y", text: "Two." }], () => 100, () => {});
  voices.push({ lang: "en-GB", name: "B" });
  f.synth.finish();
  await tick();
  assert.deepEqual(f.spoken.map((u) => u.voice.name), ["A", "A"]);
});
```

Run (from the repo root): `node --test --experimental-strip-types ui/screens/meeting/tests/speech.test.mjs`
Expected: FAIL, the module `../speech.ts` is not found.

- [ ] **Step 2: The voice**

Create `ui/screens/meeting/speech.ts`:

```ts
// The agents' voices and the captions choice. The voice is the webview's own speech synthesis: no network and no
// model. Pure helpers plus one thin wrapper, so the screen and its tests never touch `speechSynthesis` themselves.

export interface SoundPrefs {
  /** Read the meeting aloud. */
  on: boolean;
  /** 0 to 100. */
  volume: number;
  /** Show the captions panel at the side. */
  captions: boolean;
}
export const DEFAULT_SOUND: SoundPrefs = Object.freeze({ on: true, volume: 80, captions: true }) as SoundPrefs;
const KEY = "llmide.meeting.sound.v1";

export function readSound(storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage): SoundPrefs {
  try {
    const raw: unknown = JSON.parse(storage?.getItem(KEY) ?? "null");
    if (typeof raw !== "object" || raw === null) return DEFAULT_SOUND;
    const r = raw as { on?: unknown; volume?: unknown; captions?: unknown };
    const volume = typeof r.volume === "number" && Number.isFinite(r.volume) ? Math.max(0, Math.min(100, Math.round(r.volume))) : DEFAULT_SOUND.volume;
    return { on: typeof r.on === "boolean" ? r.on : DEFAULT_SOUND.on, volume, captions: typeof r.captions === "boolean" ? r.captions : DEFAULT_SOUND.captions };
  } catch {
    return DEFAULT_SOUND;
  }
}

export function writeSound(prefs: SoundPrefs, storage: Pick<Storage, "setItem"> | undefined = globalThis.localStorage): void {
  try { storage?.setItem(KEY, JSON.stringify(prefs)); } catch { /* this session only */ }
}

/** Some speech engines cut a long utterance short, so a line is spoken as pieces of at most `max` characters, split at sentence ends, then at spaces. */
export function speechChunks(text: string, max = 220): string[] {
  // Sentence ends are found with matchAll, not a lookbehind: WebKit before 16.4 cannot parse a lookbehind at all,
  // and that would stop this whole module from loading.
  const sentences: string[] = [];
  let start = 0;
  for (const m of text.matchAll(/[.!?]+\s+/g)) {
    const end = (m.index ?? 0) + m[0].length;
    sentences.push(text.slice(start, end));
    start = end;
  }
  sentences.push(text.slice(start));
  const out: string[] = [];
  for (const sentence of sentences.map((s) => s.trim()).filter(Boolean)) {
    let rest = sentence;
    while (rest.length > max) {
      const cut = rest.lastIndexOf(" ", max);
      const at = cut > 0 ? cut : max;
      out.push(rest.slice(0, at).trim());
      rest = rest.slice(at).trim();
    }
    if (rest) out.push(rest);
  }
  return out;
}

/** The voice a speaker gets: speakers take the available voices in turn, so an agent keeps one voice through the meeting. -1 = the default voice. */
export function voiceIndexFor(speaker: string, speakers: readonly string[], voiceCount: number): number {
  if (voiceCount <= 0) return -1;
  const i = speakers.indexOf(speaker);
  return (i < 0 ? 0 : i) % voiceCount;
}

/** A piece that reports neither its end nor an error is given up after this long, so a reading never hangs on one line. */
export const PIECE_GRACE_MS = 15_000;
export const PIECE_PER_CHAR_MS = 100;

export interface Voice {
  /** False when this webview has no speech synthesis: the meeting is then captions only. */
  readonly available: boolean;
  /** How many English voices there are to hand out. */
  voiceCount(): number;
  /** Call inside the click that starts a meeting: some webviews only speak after a user gesture. */
  unlock(): void;
  /** Speaks one line. Resolves when it was spoken, failed, or was cancelled. Never rejects. */
  speak(text: string, opts: { voice: number; volume: number }): Promise<void>;
  /** Stops speaking now. */
  cancel(): void;
}

interface SynthLike {
  getVoices(): { lang: string }[];
  speak(utterance: object): void;
  cancel(): void;
}
interface UtteranceLike { voice: unknown; lang: string; volume: number; onend: (() => void) | null; onerror: (() => void) | null }

type UtteranceCtor = new (text: string) => UtteranceLike;

/** The webview's speech synthesis, when it has one (read through `unknown`: this module names only the few members it uses). */
function browserSpeech(): { synth: SynthLike | undefined; Utterance: UtteranceCtor | undefined } {
  const g = globalThis as unknown as { speechSynthesis?: SynthLike; SpeechSynthesisUtterance?: UtteranceCtor };
  return { synth: g.speechSynthesis, Utterance: g.SpeechSynthesisUtterance };
}

export function createVoice(synth: SynthLike | undefined = browserSpeech().synth, Utterance: UtteranceCtor | undefined = browserSpeech().Utterance): Voice {
  const ready = synth !== undefined && typeof Utterance === "function";
  const english = () => (ready ? synth.getVoices().filter((v) => /^en([-_]|$)/i.test(v.lang)) : []);
  // Every speak and every cancel takes a new token; a piece that belongs to an older token is never spoken.
  let token = 0;
  return {
    available: ready,
    voiceCount: () => english().length,
    unlock() {
      if (!ready) return;
      try {
        const u = new Utterance("");
        u.volume = 0;
        synth.speak(u);
      } catch { /* the webview will ask again on the next gesture */ }
    },
    cancel() {
      token += 1;
      if (!ready) return;
      try { synth.cancel(); } catch { /* nothing was speaking */ }
    },
    speak(text, { voice, volume }) {
      if (!ready) return Promise.resolve();
      token += 1;
      const mine = token;
      const voices = english();
      const parts = speechChunks(text);
      return new Promise<void>((resolve) => {
        const next = (i: number) => {
          const part = parts[i];
          if (mine !== token || part === undefined) { resolve(); return; }
          try {
            const u = new Utterance(part);
            const chosen = voice >= 0 ? voices[voice] : undefined;
            if (chosen) u.voice = chosen;
            u.lang = "en-US";
            u.volume = Math.max(0, Math.min(1, volume / 100));
            // The engine's end or error moves on, and so does the watchdog: whichever comes first, once.
            let settled = false;
            const advance = () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              next(i + 1);
            };
            const timer = setTimeout(advance, PIECE_GRACE_MS + part.length * PIECE_PER_CHAR_MS);
            u.onend = advance;
            u.onerror = advance;
            synth.speak(u);
          } catch { resolve(); }
        };
        next(0);
      });
    },
  };
}

/**
 * Reads the lines aloud in order, each speaker in its own voice. `onLine(i)` is called just before line `i` is spoken,
 * and `onLine(null)` once, when the reading ends by itself. Returns a function that stops the reading: after it,
 * `onLine` is not called again.
 */
export function readLines(
  voice: Voice,
  lines: readonly { speaker: string; text: string }[],
  volume: () => number,
  onLine: (index: number | null) => void,
): () => void {
  let stopped = false;
  const speakers = [...new Set(lines.map((l) => l.speaker))];
  // Counted once: voices that load during the reading must not move a speaker to another voice.
  const voices = voice.voiceCount();
  const step = (i: number): void => {
    if (stopped) return;
    const line = lines[i];
    if (!line) { onLine(null); return; }
    onLine(i);
    void voice.speak(line.text, { voice: voiceIndexFor(line.speaker, speakers, voices), volume: volume() }).then(() => step(i + 1));
  };
  step(0);
  return () => {
    if (stopped) return;
    stopped = true;
    voice.cancel();
  };
}
```

Run the test from Step 1 again. Expected: PASS, 10 tests.

- [ ] **Step 3: The screen**

Replace the whole of `ui/screens/meeting/MeetingScreen.tsx` with the file below. Compared with the current file it adds the sound state, the reading, the `Captions` component and the sound controls, and moves the transcript list out of `MeetingResult` into `Captions`; the `AgentsPanel` component is unchanged.

```tsx
// The Meeting screen (the Agent tab of Live): start the Repo Status Meeting, hear it and read it. The core decides
// every status and files the meeting (extension/agents/tasks/status-meeting.mjs). This screen starts the task, reads
// the lines aloud with the webview's own voices (speech.ts) and shows them at the side as captions.
import { useEffect, useRef, useState } from "react";
import { Button, Chip, ErrorText, Field, StatusBanner } from "@llmide/ui-kit";
import { STATUS_LABEL, needsFolderAllowed, type MeetingLine, type MeetingView } from "./meeting-model.ts";
import { DEFAULT_AGENTS, addFolderAgent, attendees, meetingArgs, removeAgent, removedBuiltins, restoreBuiltin, type MeetingAgents, type MeetingArgs } from "./agents.ts";
import { readLines, type SoundPrefs, type Voice } from "./speech.ts";

export interface MeetingDeps {
  run(projectRoot: string, signal: AbortSignal, args: MeetingArgs): Promise<MeetingView>;
  openLibrary(): void;
  openModelSettings(): void;
  /** Puts the project folder on the account's allowed list (meeting-model.ts allowProjectFolder). */
  allowProject(projectRoot: string): Promise<void>;
  /** The project's attendee list (agents.ts readAgents / writeAgents). */
  readAgents(projectRoot: string): MeetingAgents;
  writeAgents(projectRoot: string, agents: MeetingAgents): void;
  /** The agents' voices (speech.ts createVoice), and the user's sound and captions choice. */
  voice: Voice;
  readSound(): SoundPrefs;
  writeSound(prefs: SoundPrefs): void;
}

type Phase = "idle" | "running" | "done" | "failed";

const speakerKind = (speaker: string): string => (speaker === "Moderator" ? "moderator" : speaker === "Note taker" ? "notes" : "agent");

/** The meeting's lines at the side, like captions: the lines spoken so far, with the one being spoken marked. */
export function Captions({ lines, revealed, spoken }: { lines: readonly MeetingLine[]; revealed: number; spoken: number | null }) {
  const current = useRef<HTMLLIElement | null>(null);
  // Follow the reading: the line being spoken (or the newest one) stays in view. Only the captions list scrolls
  // (it is the line's offset parent, meeting.css): the page stays where the user left it.
  useEffect(() => {
    const line = current.current;
    const box = line?.parentElement;
    if (line && box) box.scrollTop = Math.max(0, line.offsetTop + line.offsetHeight - box.clientHeight);
  }, [spoken, revealed]);
  const shown = lines.slice(0, revealed);
  const follow = spoken ?? shown.length - 1;
  return (
    <aside className="mt-cc" aria-label="Captions">
      <h3 className="mt-subtitle">Captions</h3>
      {shown.length === 0
        ? <p className="mt-hint">The captions appear here as the agents speak.</p>
        : (
          <ol className="mt-lines">
            {shown.map((line, i) => (
              <li key={i} ref={i === follow ? current : undefined} className="mt-line" data-speaker={speakerKind(line.speaker)} aria-current={i === spoken ? "true" : undefined}>
                <span className="mt-speaker">{line.speaker}</span>
                <span className="mt-text">{line.text}</span>
              </li>
            ))}
          </ol>
        )}
    </aside>
  );
}

function MeetingResult({ view, captions, onOpenLibrary }: { view: MeetingView; captions: boolean; onOpenLibrary: () => void }) {
  return (
    <div className="mt-main">
      <ul className="mt-areas" aria-label="Status of each area">
        <li className="mt-area" data-status={view.overall}>
          <span className="mt-dot" aria-hidden="true" /><span className="mt-area-name">Overall</span><span className="mt-area-status">{STATUS_LABEL[view.overall]}</span>
        </li>
        {view.areas.map((a) => (
          <li key={`${a.area}:${a.label}`} className="mt-area" data-status={a.status} title={a.facts.join(" ")}>
            <span className="mt-dot" aria-hidden="true" /><span className="mt-area-name">{a.label}</span><span className="mt-area-status">{STATUS_LABEL[a.status]}</span>
          </li>
        ))}
      </ul>
      {view.warnings.map((w) => <StatusBanner key={w} severity="warning" message={w} />)}
      {!captions && <p className="mt-hint">Captions are off. Turn on CC to read what the agents said.</p>}
      <footer className="mt-foot">
        <span className="mt-hint">{view.model ? `Written by ${view.model}.` : "No model wrote this meeting: each agent read out its facts."}</span>
        <Button onClick={onOpenLibrary}>Open Library</Button>
      </footer>
    </div>
  );
}

/** Who attends: every agent with its Remove button, and New agent (a name and a folder of the project). */
function AgentsPanel({ agents, disabled, onChange, initialAdding = false }: { agents: MeetingAgents; disabled: boolean; onChange(next: MeetingAgents): void; initialAdding?: boolean }) {
  const [adding, setAdding] = useState(initialAdding);
  const [name, setName] = useState("");
  const [folder, setFolder] = useState("");
  const [error, setError] = useState<string | null>(null);
  const list = attendees(agents);
  const removed = removedBuiltins(agents);
  const close = () => {
    setAdding(false);
    setName("");
    setFolder("");
    setError(null);
  };
  const add = () => {
    const result = addFolderAgent(agents, name, folder);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    onChange(result.agents);
    close();
  };
  return (
    <section className="mt-agents" aria-label="Agents in this meeting">
      <h3 className="mt-subtitle">Agents in this meeting</h3>
      <ul className="mt-agent-list">
        {list.map((a) => (
          <li key={a.key} className="mt-agent">
            <span className="mt-agent-name">{a.label}</span>
            <span className="mt-agent-detail">{a.detail}</span>
            <Button onClick={() => onChange(removeAgent(agents, a.key))} disabled={disabled || list.length === 1} label={list.length === 1 ? "A meeting needs at least one agent" : `Remove ${a.label} from the meeting`}>Remove</Button>
          </li>
        ))}
      </ul>
      {!adding && <div className="mt-actions"><Button onClick={() => setAdding(true)} disabled={disabled}>New agent</Button></div>}
      {adding && (
        <div className="mt-new">
          {removed.length > 0 && (
            <div className="mt-actions">
              <span className="mt-hint">Add back:</span>
              {removed.map((b) => <Button key={b.id} onClick={() => onChange(restoreBuiltin(agents, b.id))} disabled={disabled} label={`Add ${b.label} back to the meeting`}>{b.label}</Button>)}
            </div>
          )}
          <Field label="Name" hint="For example: Tests"><input className="st-input" value={name} maxLength={30} onChange={(e) => setName(e.target.value)} /></Field>
          <Field label="Folder in the project" hint="For example: extension/tests. The agent reports what git says about this folder: uncommitted work there, its last change, and how far the rest of the code moved since.">
            <input className="st-input" value={folder} maxLength={160} onChange={(e) => setFolder(e.target.value)} />
          </Field>
          <ErrorText text={error} />
          <div className="mt-actions">
            <Button tone="primary" onClick={add} disabled={disabled}>Add agent</Button>
            <Button onClick={close}>Cancel</Button>
          </div>
        </div>
      )}
    </section>
  );
}

export function MeetingScreen({ active, projectRoot, deps, initial = null, initialAdding = false, initialNeedsAllow = false }: { active: boolean; projectRoot: string | null; deps: MeetingDeps; initial?: MeetingView | null; initialAdding?: boolean; initialNeedsAllow?: boolean }) {
  const [phase, setPhase] = useState<Phase>(initial ? "done" : "idle");
  const [view, setView] = useState<MeetingView | null>(initial);
  const [error, setError] = useState<string | null>(null);
  // The core refused the project folder: it is not on the account's allowed list yet. The screen then offers to allow it.
  const [needsAllow, setNeedsAllow] = useState(initialNeedsAllow);
  const abortRef = useRef<AbortController | null>(null);
  // The screen is mounted once per project (the shell keys a section by project), so reading the list once is enough.
  const [agents, setAgents] = useState<MeetingAgents>(() => (projectRoot ? deps.readAgents(projectRoot) : DEFAULT_AGENTS));
  const changeAgents = (next: MeetingAgents) => {
    setAgents(next);
    if (projectRoot) deps.writeAgents(projectRoot, next);
  };

  // Sound and captions. `spoken` is the line being read aloud (null when nothing is); `revealed` is how many lines
  // the captions show: they follow the voice, and show everything at once when the meeting is not read aloud.
  const [sound, setSound] = useState<SoundPrefs>(() => deps.readSound());
  // The newest choice, for the reading that is under way: it asks for the volume before each line.
  const soundRef = useRef(sound);
  const [spoken, setSpoken] = useState<number | null>(null);
  const [revealed, setRevealed] = useState(initial ? initial.lines.length : 0);
  const stopReading = useRef<(() => void) | null>(null);
  const changeSound = (next: SoundPrefs) => {
    soundRef.current = next;
    setSound(next);
    deps.writeSound(next);
  };
  /** Stops the voice, if it is reading, and shows every line. */
  const endReading = (lines: readonly MeetingLine[]) => {
    stopReading.current?.();
    stopReading.current = null;
    setSpoken(null);
    setRevealed(lines.length);
  };
  const readAloud = (lines: readonly MeetingLine[]) => {
    stopReading.current?.();
    setRevealed(0);
    stopReading.current = readLines(deps.voice, lines, () => soundRef.current.volume, (i) => {
      if (i === null) {
        stopReading.current = null;
        setSpoken(null);
        setRevealed(lines.length);
        return;
      }
      setSpoken(i);
      setRevealed(i + 1);
    });
  };
  const canSpeak = deps.voice.available;
  // The voice belongs to the visible meeting: while the Agent tab or the Live section is not shown nothing is read
  // aloud, because the Stop button is then out of reach. The captions keep every line.
  const activeRef = useRef(active);
  useEffect(() => {
    activeRef.current = active;
    if (active || !stopReading.current) return;
    stopReading.current();
    stopReading.current = null;
    setSpoken(null);
    if (view) setRevealed(view.lines.length);
  }, [active, view]);

  // A meeting still running when the screen goes away is cancelled (the core then files nothing), and the voice stops.
  useEffect(() => () => {
    abortRef.current?.abort();
    stopReading.current?.();
  }, []);

  const start = () => {
    if (!projectRoot || phase === "running") return;
    const abort = new AbortController();
    abortRef.current = abort;
    endReading([]);
    // Inside the click: some webviews only speak after a user gesture, and the answer arrives seconds later.
    if (sound.on) deps.voice.unlock();
    setPhase("running");
    setError(null);
    setNeedsAllow(false);
    deps.run(projectRoot, abort.signal, meetingArgs(agents)).then(
      (next) => {
        if (abortRef.current !== abort) return;
        setView(next);
        setPhase("done");
        if (soundRef.current.on && canSpeak && activeRef.current) readAloud(next.lines);
        else endReading(next.lines);
      },
      (e: unknown) => {
        if (abortRef.current !== abort) return;
        if (!abort.signal.aborted && needsFolderAllowed(e)) setNeedsAllow(true);
        else setError(abort.signal.aborted ? "The meeting was stopped. Nothing was filed." : e instanceof Error ? e.message : String(e));
        setPhase("failed");
      },
    );
  };
  const stop = () => abortRef.current?.abort();
  /** The user's own click: allow the folder, then hold the meeting they asked for. */
  const allowAndStart = () => {
    if (!projectRoot) return;
    deps.allowProject(projectRoot).then(start, (e: unknown) => {
      setNeedsAllow(false);
      setError(e instanceof Error ? e.message : String(e));
    });
  };
  const done = view !== null && phase === "done";
  const toggleSound = () => {
    const next = { ...sound, on: !sound.on };
    changeSound(next);
    if (!next.on && view) endReading(view.lines);
  };

  return (
    <section className="mt-screen st-root" aria-label="Status meeting">
      <header className="mt-head">
        <div>
          <h2 className="mt-title">Status meeting</h2>
          <p className="mt-hint">The agents below report the current state of the open project. Each status comes from checks the app runs itself; the model only writes the discussion.</p>
        </div>
        <div className="mt-actions">
          {phase === "running"
            ? <Button onClick={stop} tone="danger">Stop</Button>
            : <Button onClick={start} tone="primary" disabled={!projectRoot}>{view ? "Start a new meeting" : "Start meeting"}</Button>}
          <Button onClick={deps.openModelSettings} label="Choose the meeting's model in Settings, Model routing">Model…</Button>
        </div>
      </header>
      <div className="mt-sound" role="group" aria-label="Sound and captions">
        {canSpeak
          ? (
            <>
              <Chip label="Sound" active={sound.on} onClick={toggleSound} />
              <label className="mt-volume">
                <span className="mt-hint">Volume</span>
                <input type="range" min={0} max={100} step={5} value={sound.volume} disabled={!sound.on} aria-label="Voice volume" onChange={(e) => changeSound({ ...sound, volume: Number(e.target.value) })} />
              </label>
            </>
          )
          : <span className="mt-hint">This window has no voice, so the meeting is shown as captions only.</span>}
        <Chip label="CC" active={sound.captions} onClick={() => changeSound({ ...sound, captions: !sound.captions })} />
        {done && view && canSpeak && sound.on && (spoken !== null
          ? <Button onClick={() => endReading(view.lines)}>Stop voice</Button>
          : <Button onClick={() => readAloud(view.lines)}>Read aloud</Button>)}
      </div>
      {projectRoot && <AgentsPanel agents={agents} disabled={phase === "running"} onChange={changeAgents} initialAdding={initialAdding} />}
      {!projectRoot && <StatusBanner severity="info" message="Open a project to hold a status meeting about it." />}
      {phase === "running" && <p className="mt-running" role="status">The agents are checking the project and meeting now. This usually takes under a minute.</p>}
      {error && <StatusBanner severity="error" message={error} />}
      {needsAllow && projectRoot && (
        <div className="mt-allow">
          <StatusBanner severity="warning" message="This project folder is not on your allowed list yet, so the agents may not read it. Allowing it lets the app's agents and tasks read and edit files in this folder, the same as adding it under Library → Sources → Repositories." />
          <div className="mt-actions"><Button tone="primary" onClick={allowAndStart}>Allow this folder and start</Button></div>
        </div>
      )}
      {/* Only the run that just finished: after a stopped or failed run an older result would read as current. */}
      {done && view && (
        <div className="mt-stage" data-captions={sound.captions}>
          <MeetingResult view={view} captions={sound.captions} onOpenLibrary={deps.openLibrary} />
          {sound.captions && <Captions lines={view.lines} revealed={revealed} spoken={spoken} />}
        </div>
      )}
    </section>
  );
}
```

In `ui/screens/meeting/index.tsx`:

(a) add the import `import { createVoice, readSound, writeSound } from "./speech.ts";` below the import of `./agents.ts`;

(b) add these three members to the `deps` object, after `writeAgents`:

```tsx
    voice: createVoice(),
    readSound: () => readSound(),
    writeSound: (prefs) => writeSound(prefs),
```

In `ui/screens/meeting/meeting.css`:

(c) in the first rule, `.mt-screen`, change `max-width: 920px` to `max-width: 1180px` (the screen now has a side panel);

(d) add at the end:

```css
.mt-sound { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.mt-volume { display: flex; align-items: center; gap: 6px; }
.mt-stage { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; align-items: start; }
.mt-stage[data-captions="true"] { grid-template-columns: minmax(0, 1fr) minmax(260px, 380px); }
.mt-main { display: flex; flex-direction: column; gap: 14px; min-width: 0; }
.mt-cc { display: flex; flex-direction: column; gap: 8px; min-width: 0; position: sticky; top: 0; max-height: 70vh; }
.mt-cc .mt-lines { overflow-y: auto; }
.mt-cc .mt-line { grid-template-columns: minmax(0, 1fr); gap: 2px; }
.mt-line[aria-current="true"] { background: color-mix(in srgb, var(--tok-color-accent) 14%, var(--tok-color-surface)); }
@media (max-width: 760px) { .mt-stage[data-captions="true"] { grid-template-columns: minmax(0, 1fr); } }
```

- [ ] **Step 4: The screen's render tests**

In `ui/screens/meeting/tests/entry.ts`, add the line `export * from "../speech.ts";`.

In `ui/screens/meeting/tests/components.test.mjs`:

(a) Directly above the `deps` function add:

```js
const voice = (available = true) => ({ available, voiceCount: () => 2, unlock: noop, cancel: noop, speak: async () => {} });
```

and add these three members to the object `deps()` returns: `voice: voice(),`, `readSound: () => M.DEFAULT_SOUND,`, `writeSound: noop,`.

(b) Add these tests at the end:

```js
test("sound and captions controls: both on by default, with a volume slider", () => {
  const out = html(h(M.MeetingScreen, { active: true, projectRoot: "/p", deps: deps() }));
  assert.match(out, /aria-label="Sound and captions"/);
  assert.match(out, /aria-pressed="true"[^>]*><span class="ui-chip-label">Sound<\/span>/);
  assert.match(out, /aria-pressed="true"[^>]*><span class="ui-chip-label">CC<\/span>/);
  assert.match(out, /type="range"[^>]*aria-label="Voice volume"/);
  assert.doesNotMatch(out, /Read aloud|Stop voice/, "nothing to read before a meeting");
});

test("a finished meeting can be read aloud again, and its lines are at the side as captions", () => {
  const out = html(h(M.MeetingScreen, { active: true, projectRoot: "/p", deps: deps(), initial: view() }));
  assert.match(out, />Read aloud</);
  assert.match(out, /class="mt-stage" data-captions="true"/);
  assert.match(out, /<aside class="mt-cc" aria-label="Captions">/);
  assert.equal((out.match(/class="mt-line"/g) ?? []).length, 3);
});

test("with captions off the lines are hidden and the screen says how to get them back", () => {
  const off = { ...deps(), readSound: () => ({ on: false, volume: 80, captions: false }) };
  const out = html(h(M.MeetingScreen, { active: true, projectRoot: "/p", deps: off, initial: view() }));
  assert.doesNotMatch(out, /mt-cc|class="mt-line"/);
  assert.match(out, /Captions are off\. Turn on CC to read what the agents said\./);
  assert.match(out, /aria-pressed="false"[^>]*><span class="ui-chip-label">CC<\/span>/);
  assert.doesNotMatch(out, /Read aloud/, "sound is off");
});

test("a window without speech synthesis shows captions only and says so", () => {
  const out = html(h(M.MeetingScreen, { active: true, projectRoot: "/p", deps: { ...deps(), voice: voice(false) }, initial: view() }));
  assert.match(out, /This window has no voice, so the meeting is shown as captions only\./);
  assert.doesNotMatch(out, /ui-chip-label">Sound<|Voice volume|Read aloud/);
  assert.equal((out.match(/class="mt-line"/g) ?? []).length, 3);
});

test("captions show only the lines spoken so far and mark the one being spoken", () => {
  const lines = [{ speaker: "Moderator", text: "Welcome." }, { speaker: "Docs agent", text: "All fine." }, { speaker: "Note taker", text: "Summary: fine." }];
  const out = html(h(M.Captions, { lines, revealed: 2, spoken: 1 }));
  assert.equal((out.match(/class="mt-line"/g) ?? []).length, 2);
  assert.doesNotMatch(out, /Summary: fine\./);
  assert.match(out, /aria-current="true"[^>]*>.*Docs agent/s);
  assert.equal((out.match(/aria-current/g) ?? []).length, 1);
  assert.match(html(h(M.Captions, { lines, revealed: 0, spoken: null })), /The captions appear here as the agents speak\./);
});
```

Run: `node --test --experimental-strip-types ui/screens/meeting/tests/*.test.mjs`. Expected: PASS (31 tests). If React writes an attribute in another order or escaping than a regular expression expects, adjust only that spelling in the expression, never what is asserted, and report it.

- [ ] **Step 5: Changelog**

In `CHANGELOG.md`, in the `## [Unreleased]` entry that begins `- **Status meeting:**`, add these two sentences directly after the sentence that ends `filed in the Library like a captured meeting.`:

```
Choose who attends: remove an agent, or add one of your own for a folder of the project (New agent). The agents read the meeting aloud in their own voices, with a Sound switch and a volume control, and the text shows at the side as captions (CC).
```

Re-wrap that entry's lines to at most 120 characters, keeping the two-space continuation indent. Change nothing else in the file.

- [ ] **Step 6: Run everything this task touches**

From the repo root:

```bash
node --test --experimental-strip-types ui/screens/meeting/tests/*.test.mjs ui/screens/live/tests/*.test.* ui/screens/shell/tests/no-duplicate-helpers.test.mjs
make typecheck-desktop
make lint-ui
```

Expected: every test passes, and the type check and the lint exit 0.


### What the build, a first real use and the review added to Tasks 8 to 10 (2026-12-05)

The three large code blocks of Task 10 above (`speech.ts`, its test, `MeetingScreen.tsx`) show the final files. Differences from the plan text elsewhere:

**Found by using it.** The user's first Start answered "The project is not allowed." The tasks route runs only in a folder on the account's allowed list (`user_repos`, the list Library → Sources → Repositories manages), and the open project was not on it. Two changes:

- The Agent tab recognises that refusal by its code (`project_not_allowed`) and offers **Allow this folder and start**, which posts the folder to `/auth/me/repos` and then holds the meeting. It says what allowing means (agents and tasks may then read and edit files there) and it is the user's own click, never automatic.
- The route's message for every task now says what to do: "This project folder is not on your allowed list. Add it under Library → Sources → Repositories, then run again."
- The screen's buttons looked plain: the kit's `Button`, `Field` and input take their sizes from variables on `.st-root`. The screen's root now carries that class, and `meeting.css` undoes the page layout `.st-root` also sets.

**From Task 9's build.** `MeetingArgs` is a type alias, not an interface, so it is assignable to the runner's `Record<string, unknown>` args.

**Review (Sonnet 5.5): approve with fixes, no High finding.** It confirmed the folder agents' git safety by running the pathspec checks in a throwaway repository (`:(literal)` lists nothing for a glob, does not follow a tracked symlink, and `.git` returns nothing).

| Finding | Fix |
|---|---|
| Medium: `speechChunks` used a regex lookbehind, which WebKit before 16.4 (macOS 12 to 13.2, the app's minimum) cannot parse; the Agent tab's module would not load there | Sentence ends are found with `matchAll`; a test fails if a lookbehind comes back |
| Medium: the voice kept reading after the user left the Agent tab or the Live section, where its Stop button is out of reach | The screen stops the voice when it is not shown, and a meeting that finishes while it is not shown is not read aloud |
| Medium: with the repository as a clone under `code/<name>`, a folder agent's folder was read relative to the clone, while the screen says "Folder in the project" | `collectRepoStatus` maps the project-relative folder into the clone; a folder outside the clone is `unknown` with the reason |
| Low: an utterance that never reports its end would hang the reading on that line | A watchdog per piece (15 s plus 100 ms per character) moves on |
| Low: voices that load during a reading could move a speaker to another voice | The voice count is read once per reading |
| Low: captions followed the voice with `scrollIntoView`, which also scrolled the page | Only the captions list scrolls |
| Low: "Add back" and "Add agent" stayed enabled while a meeting ran | Disabled while running; "Add back" buttons have their own accessible names |

Left as they are: entries beyond 6 folder agents are refused by the route before the task sees them; a phone's task list does not show the list args, so a phone holds the meeting with the four built-in agents.

Not verified anywhere: real speech output. The voice is tested against a stand-in engine only.
