// Evidence for the repo status meeting (agents/tasks/status-meeting.mjs): four read-only collectors, one per meeting
// agent. Each answers { area, status, facts }: status is ok | warn | fail | unknown, and every fact is one plain
// sentence read from git, the file system or the incident list. No model call. A collector that cannot read its
// source answers `unknown` and says why; it never guesses. `git` is injected (the tasks route passes the hardened
// runner, routes/bus/git-safe.mjs): it resolves stdout without trailing whitespace, or null when git fails.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { readFile, realpath, stat as statFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';

/** More commits than this since the documentation last changed is a warning. */
export const STALE_DOC_COMMITS = 50;
const MAX_DOC_FILES = 400;
const MAX_DOC_BYTES = 512 * 1024;
const MAX_GRAPH_BYTES = 16 * 1024 * 1024;
// What the desktop's graph generator writes (extension/graph_generation/README.md).
const GRAPH_FILES = ['graph-all.json', 'graph-code.json', 'graph-memory.json'];
const OPEN = ['new', 'fixing', 'proposed', 'needsHuman'];
/** The built-in agents, in meeting order. */
export const BUILTIN_AREAS = Object.freeze(['docs', 'code', 'graph', 'selfHeal']);
export const MAX_CUSTOM_AGENTS = 6;
const AGENT_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} _-]{0,29}$/u;

const report = (area, status, facts) => ({ area, status, facts });
/**
 * True when a real (symlink-resolved) path lies at or under the real root. A tracked folder can be a symlink to
 * somewhere else (docs -> /etc), so every read is checked against the resolved path, never the name it was listed by.
 */
const isInside = (real, rootReal) => real === rootReal || real.startsWith(rootReal + sep);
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
  // Resolved once: a file is read only when its real path is inside the real repository.
  let rootReal;
  try { rootReal = realpathSync(repoRoot); } catch { return report('docs', 'unknown', ['The repository folder could not be read.']); }
  const dead = new Set();
  // NOTE: read synchronously. At most MAX_DOC_FILES files of at most MAX_DOC_BYTES each, so the loop is bounded.
  for (const rel of files.slice(0, MAX_DOC_FILES)) {
    const abs = join(repoRoot, rel);
    let text;
    try {
      const real = realpathSync(abs);
      if (!isInside(real, rootReal)) continue;
      const stat = statSync(real);
      if (!stat.isFile() || stat.size > MAX_DOC_BYTES) continue;
      text = readFileSync(real, 'utf8');
    } catch { continue; }
    for (const target of linkTargets(text)) {
      let path = target;
      try { path = decodeURIComponent(target); } catch { /* keep the raw target */ }
      const to = path.startsWith('/') ? join(repoRoot, path) : resolve(dirname(abs), path);
      // A link that leaves the repository (a site-relative link) cannot be checked here.
      if (to !== repoRoot && !to.startsWith(repoRoot + sep)) continue;
      let toReal = null;
      try { toReal = realpathSync(to); } catch { /* missing or a dangling link: dead below */ }
      // A link whose target resolves outside the repository is not ours to check either.
      if (toReal !== null && !isInside(toReal, rootReal)) continue;
      if (toReal === null) dead.add(`${rel} → ${target}`);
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
  // A graph is read only from a real path inside the real project: a symlink to a file elsewhere is not the project's graph.
  let rootReal = null;
  try { rootReal = await realpath(projectRoot); } catch { /* no project folder: no graph */ }
  const found = [];
  for (const name of GRAPH_FILES) {
    try {
      const real = await realpath(join(dir, name));
      if (rootReal === null || !isInside(real, rootReal)) continue;
      found.push({ name, real, stat: await statFile(real) });
    } catch { /* absent */ }
  }
  found.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
  if (found.length === 0) return report('graph', 'warn', ['No code graph has been generated for this project (system/graph/ holds none).']);
  const { name, real, stat } = found[0];
  const facts = [`The newest graph is ${name}, generated at ${new Date(stat.mtimeMs).toISOString()}.`];
  let empty = false;
  // The read is async so a large graph does not hold the event loop. NOTE: JSON.parse itself is synchronous; the
  // MAX_GRAPH_BYTES cap is what bounds that parse, so an oversized graph is reported by size and never parsed.
  if (stat.size <= MAX_GRAPH_BYTES) {
    try {
      const graph = JSON.parse(await readFile(real, 'utf8'));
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

/** The evidence sources an agent can be built on. `folder` is the generic one; the rest are the collectors below. */
export const AGENT_SOURCES = Object.freeze(['docs', 'code', 'graph', 'selfHeal', 'folder']);
const SKILL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,299}$/;
const MAX_TEMPLATE_CHARS = 4000;

/** The role skill an agent gets when the caller names none. */
export function defaultSkillFor(source) {
  return source === 'selfHeal' ? 'skills/meeting-self-heal' : source === 'folder' ? 'skills/meeting-folder' : `skills/meeting-${source}`;
}

/**
 * One agent definition from the desktop: `{ name, source, folder?, skillId?, template? }`.
 * Accepts the object or its JSON string (task args are strings). Null when it is not usable.
 */
export function parseAgentProfile(raw) {
  let v = raw;
  if (typeof v === 'string') {
    try { v = JSON.parse(v); } catch { return null; }
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const name = typeof v.name === 'string' ? v.name.trim() : '';
  if (!AGENT_NAME_RE.test(name)) return null;
  const source = AGENT_SOURCES.includes(v.source) ? v.source : null;
  if (!source) return null;
  let folder = '';
  if (source === 'folder') {
    folder = typeof v.folder === 'string' ? v.folder.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '') || '.' : '.';
    const bad = folder.length > 160 || /^[/~:-]/.test(folder) || /^[A-Za-z]:/.test(folder)
      || folder.split('/').includes('..') || [...folder].some((c) => c.charCodeAt(0) < 32);
    if (bad) return null;
  }
  const skillId = typeof v.skillId === 'string' && v.skillId.trim() ? v.skillId.trim() : defaultSkillFor(source);
  if (!SKILL_ID_RE.test(skillId)) return null;
  const template = typeof v.template === 'string' ? v.template.slice(0, MAX_TEMPLATE_CHARS) : '';
  return { name, source, folder, skillId, template };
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

/**
 * The reports for one project, in meeting order: the built-in agents named in `agents` (all four by default), then the
 * folder agents in `custom`. `git` is (cwd, args) => Promise<string | null>.
 */
export async function collectRepoStatus({ projectRoot, git, incidents = [], selfHealOn = false, agents = BUILTIN_AREAS, custom = [], profiles = null }) {
  const repo = findRepo(projectRoot);
  const inRepo = (args) => (repo ? git(repo.root, args) : Promise.resolve(null));
  const name = basename(projectRoot);
  const builtin = {
    docs: () => collectDocs(repo?.root ?? projectRoot, inRepo),
    code: () => collectCode(inRepo),
    graph: () => collectGraph(projectRoot, inRepo),
    selfHeal: () => collectSelfHeal(incidents, selfHealOn),
  };
  // A folder agent's folder is relative to the PROJECT (what the user sees); git runs in the repository, which can be
  // a clone under code/. A folder outside that clone is not git's to describe.
  const inClone = (folder) => {
    if (!repo || repo.label === '.' || folder === '.') return folder;
    if (folder === repo.label) return '.';
    return folder.startsWith(`${repo.label}/`) ? folder.slice(repo.label.length + 1) : null;
  };
  const reports = [];
  if (Array.isArray(profiles)) {
    const cache = new Map();
    for (const profile of profiles) {
      if (profile.source === 'folder') {
        const folder = inClone(profile.folder);
        const report = folder === null
          ? { area: 'folder', name: profile.name, folder: profile.folder, status: 'unknown', facts: [`${profile.folder} is outside the repository ${repo?.label ?? ''}, so git has nothing to say about it.`] }
          : { ...(await collectFolder({ name: profile.name, folder }, inRepo)), folder: profile.folder };
        reports.push({ ...report, name: profile.name, skillId: profile.skillId, template: profile.template });
        continue;
      }
      if (!cache.has(profile.source)) cache.set(profile.source, await builtin[profile.source]());
      reports.push({ ...cache.get(profile.source), name: profile.name, skillId: profile.skillId, template: profile.template });
    }
    return { repo: repo && repo.label !== '.' ? `${name}/${repo.label}` : name, reports };
  }
  for (const area of BUILTIN_AREAS) if (agents.includes(area)) reports.push(await builtin[area]());
  for (const agent of custom) {
    const folder = inClone(agent.folder);
    reports.push(folder === null
      ? { area: 'folder', name: agent.name, folder: agent.folder, status: 'unknown', facts: [`${agent.folder} is outside the repository ${repo.label}, so git has nothing to say about it.`] }
      : { ...(await collectFolder({ name: agent.name, folder }, inRepo)), folder: agent.folder });
  }
  return { repo: repo && repo.label !== '.' ? `${name}/${repo.label}` : name, reports };
}

/** The worst known status; `unknown` only when no area could be read. */
export function overallOf(reports) {
  return ['fail', 'warn', 'ok'].find((s) => reports.some((r) => r.status === s)) ?? 'unknown';
}
