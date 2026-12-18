// LLM-source registry: a list of registered LLM-resource repos (builtin
// .skills + user-added git clones / local paths). Discovery-only, read in
// place — never copied into plugins/. The builtin source points at
// resolveCentralSkillsRepo(). Each source may contribute any mix of four
// discoverable kinds: skills (skills/, runtime/ families — SKILL.md), agents
// (agents/*.md subagent definitions), hooks (either Claude Code convention —
// .claude-plugin/hooks/hooks.json / hooks/hooks.json for plugins, or a `hooks`
// block in settings.json for project/user settings; see
// hookManifestCandidates), and MCP
// servers (.mcp.json or .claude-plugin/.mcp.json, the Claude Code MCP-server
// manifest shape).
//
// SAFETY: every non-builtin source is discovery-only, for ALL FOUR kinds —
// skills surface as chat "/" menu attachable context (unchanged); agents,
// hooks, and MCP servers are catalogued/listable ONLY, never wired into the
// runtime. A registered third-party repo's hooks.json commands are never
// executed and its .mcp.json servers are never spawned/connected to — either
// would let anyone who can register a source run arbitrary code (a spawned
// MCP server is a live process with real capabilities, not just a one-shot
// command) inside or alongside this server. Only the `builtin` source's own
// hardcoded handlers (in route.mjs) are ever invoked; see the design doc's
// Safety section.
//
// Registry file: <sourcesDir>/../llm-sources.json  (atomic writes)
// Cloned sources: <sourcesDir>/<id>/  (siblings to plugins/)

import { existsSync, readFileSync, renameSync, mkdirSync, readdirSync, rmSync, statSync, lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as yaml from 'js-yaml';
import { resolveCentralSkillsRepo } from '../core/skills-repo.mjs';
import { scrubbedChildEnv } from '../core/child-env.mjs';
import { writeJsonFile, readJsonListFile } from '../core/json-state.mjs';
import { slugifyId } from '../core/values.mjs';
import { listEnabled, pruneOrphans, migrateLegacyDefaultSources, listDisabledItems, itemKey, pruneMissingItems } from './state.mjs';

// Git operations (clone/fetch/checkout/submodule-update) run async — the
// server is single-threaded Node, so a *Sync spawn here would freeze every
// other request (captions, chat, everything) for however long the network
// op takes, up to each call's own timeout below. Mirrors the async pattern
// `llm_agent/tools/handlers/run-bash.mjs` already uses.
const execFileAsync = promisify(execFile);
// Mutable so tests can simulate a slow/failing clone deterministically
// without touching the network (see __setGitRunner). Every git op below goes
// through _runGit rather than the promisified binding directly.
let _runGit = execFileAsync;
/** Test-only: override the git runner used by clone/fetch/checkout/submodule.
 *  Pass `null` to restore the real one. */
export function __setGitRunner(fn) { _runGit = fn ?? execFileAsync; }

export const BUILTIN_ID = 'builtin';

// This file lives at <repoRoot>/extension/llm-sources/registry.mjs, so two
// directories up from here is always the repo root regardless of cwd. Used
// by syncBuiltin() to locate the .skills submodule for `git submodule update`.
function repoRootFallback() {
  return fileURLToPath(new URL('../..', import.meta.url));
}

const AGENTS_FAMILY = 'agents';
const COMMANDS_FAMILY = 'commands';
const TEMPLATES_FAMILY = 'templates';
const MAX_DESC = 200;
// Bounds so one admin-registered hostile/huge source can't OOM or stall the
// single-threaded server for every tenant via the list/discovery endpoints
// (which re-read every source's manifests on each call). A manifest bigger
// than 1 MB is almost certainly junk; listings cap at 1000 entries per kind.
const MAX_MANIFEST_BYTES = 1_000_000;
const MAX_DISCOVERY_ENTRIES = 1000;

// MUST keep identical to Task 1 stub — state.mjs imports and depends on this.
function dirnameOf(p) { return p.split('/').slice(0, -1).join('/') || '/'; }

export function defaultSourcesDir() {
  const base = process.env.LLMIDE_PLUGIN_DIR
    || (process.platform === 'darwin'
        ? join(homedir(), 'Library', 'Application Support', 'llm-ide', 'plugins')
        : join(homedir(), '.local', 'share', 'llm-ide', 'plugins'));
  return join(dirnameOf(base), 'llm-sources');
}

function registryFilePath() {
  return join(dirname(defaultSourcesDir()), 'llm-sources.json');
}

export function readRegistry() {
  return readJsonListFile(registryFilePath(), 'sources');
}

export function writeRegistry(list) {
  writeJsonFile(registryFilePath(), { sources: list });
  _resetSkillScanCache(); // every add, update, remove and builtin sync writes here, so the skill scans start over
}

// A directory is a valid LLM source if it has registry.yaml OR
// (.claude-plugin/plugin.json + a skills/ directory) OR an agents/,
// commands/, templates/, hooks, or MCP manifest of its own — i.e. it
// contributes at least one discoverable kind.
export function isValidLlmSource(dir) {
  try {
    if (!existsSync(dir)) return false;
    if (existsSync(join(dir, 'registry.yaml'))) return true;
    if (existsSync(join(dir, '.claude-plugin', 'plugin.json')) && existsSync(join(dir, 'skills'))) return true;
    if (existsSync(join(dir, AGENTS_FAMILY))) return true;
    if (existsSync(join(dir, COMMANDS_FAMILY))) return true;
    if (existsSync(join(dir, TEMPLATES_FAMILY))) return true;
    // Any hook declaration counts, in either convention — but a settings.json
    // must actually CONTAIN hooks to make a directory a source. Accepting the
    // mere presence of settings.json would make almost any project directory
    // "valid", so this asks the reader instead of the filesystem.
    if (existsSync(join(dir, '.claude-plugin', 'hooks', 'hooks.json')) || existsSync(join(dir, 'hooks', 'hooks.json'))) return true;
    if (listDiscoveryHooks(dir).length > 0) return true;
    if (existsSync(join(dir, '.mcp.json')) || existsSync(join(dir, '.claude-plugin', '.mcp.json'))) return true;
    return findSkills(dir).length > 0; // skills anywhere in the repo; the costliest check, so last
  } catch { return false; }
}

// Stat-bounded readers: skip anything larger than MAX_MANIFEST_BYTES before
// readFileSync/JSON.parse so a giant manifest can't be pulled into memory
// wholesale on every list/discovery call. Null on miss/oversize/parse error.
function readBoundedText(p) {
  try {
    if (statSync(p).size > MAX_MANIFEST_BYTES) return null;
  } catch { return null; }
  try { return readFileSync(p, 'utf8'); } catch { return null; }
}
function readBoundedJson(p) {
  const raw = readBoundedText(p);
  if (raw == null) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

// Read version string from registry.yaml or .claude-plugin/plugin.json, if present.
function readVersion(dir) {
  try {
    const yamlP = join(dir, 'registry.yaml');
    if (existsSync(yamlP)) {
      const raw = readBoundedText(yamlP);
      if (raw != null) {
        const m = raw.match(/^registryVersion:\s*"?([^"\n]+)"?/m);
        if (m) return m[1].trim();
      }
    }
    const plugP = join(dir, '.claude-plugin', 'plugin.json');
    if (existsSync(plugP)) {
      const j = readBoundedJson(plugP);
      if (j && typeof j.version === 'string') return j.version;
    }
  } catch { /* best-effort */ }
  return undefined;
}

// Pull name + description from a markdown frontmatter block (SKILL.md or an
// agents/*.md subagent definition — same shape, both are just "name +
// description + body"). Uses js-yaml so a folded/quoted description parses
// the same way the skill-library reader and the agent-loader do.
export function readFrontmatterNameDesc(file) {
  try {
    const raw = readBoundedText(file);
    if (raw == null) return null;
    const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n^---\s*$/m);
    if (!m) return null;
    // json: a repeated key keeps its last value instead of hiding the skill (published kits repeat metadata keys).
    const fm = yaml.load(m[1], { json: true });
    if (!fm || typeof fm !== 'object') return null;
    const name = typeof fm.name === 'string' ? fm.name.trim() : '';
    if (!name) return null;
    const description = typeof fm.description === 'string'
      ? fm.description.trim().slice(0, MAX_DESC)
      : '';
    return { name, description };
  } catch {
    return null;
  }
}

// Skill search from a source's root: a folder holding SKILL.md is one skill, wherever the repo keeps it (skills/,
// .claude/skills/, plugins/<p>/skills/, a single-skill repo's root, ...). Bounded, since list calls re-read every source.
const SKILL_SCAN_DEPTH = 6;
const SKILL_SCAN_MAX_DIRS = 5000;
const SKILL_SCAN_MAX_ENTRIES = 2000;
// agent-tools/ holds the builtin kit's agent-tool definitions, surfaced by /kb/agent/catalog, never as skills.
const SKILL_SCAN_SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'target', 'vendor', '.next', '.venv', 'venv', '__pycache__', 'coverage', 'agent-tools']);

function hasSkillFile(dir) {
  try { return lstatSync(join(dir, 'SKILL.md')).isFile(); } catch { return false; }
}

/**
 * Every skill in a source, searched breadth-first from its root so the shallowest copy of a name wins (skills/x
 * before .claude/skills/x; .claude/ before .cursor/ for a kit that ships both). Symbolic links are never followed,
 * and a skill's own folders (references/, scripts/) are not searched. `family` is `runtime` for runtime/<name>
 * (the builtin kit's ids), else `skills`. Every reader of a source's skills uses this one list.
 */
export function findSkills(root) {
  const hit = _skillScans.get(root);
  if (hit && Date.now() - hit.at < SKILL_SCAN_TTL_MS) return hit.found.slice();
  const found = scanSkills(root);
  _skillScans.set(root, { at: Date.now(), found });
  return found.slice();
}

// Memoised per root for a few seconds: every list call walks the same tree. Cleared by writeRegistry (every source change).
const SKILL_SCAN_TTL_MS = 5_000;
const _skillScans = new Map(); // root -> { at, found }
export function _resetSkillScanCache() { _skillScans.clear(); }

function scanSkills(root) {
  const found = [];
  const ids = new Set();
  // Same-basename skills seen so far: a later one with an identical SKILL.md is a copy of an earlier one, not a new skill.
  const byBase = new Map(); // family/basename -> [file]
  const add = (dir, base) => {
    if (found.length >= MAX_DISCOVERY_ENTRIES) return;
    const family = relative(root, dir).split(sep)[0] === 'runtime' ? 'runtime' : 'skills';
    const file = join(dir, 'SKILL.md');
    const key = `${family}/${base}`;
    const seen = byBase.get(key) ?? [];
    if (seen.length > 0) {
      const mine = readBoundedText(file);
      if (mine !== null && seen.some((other) => readBoundedText(other) === mine)) return;
    }
    // The shallowest skill of a name keeps the bare id; a different one with the same folder name gets its path.
    const name = seen.length === 0 ? base : relative(root, dir).split(sep).join('/').replace(/^runtime\//, '');
    const id = `${family}/${name}`;
    if (ids.has(id)) return;
    ids.add(id);
    byBase.set(key, [...seen, file]);
    found.push({ family, name, dir, file });
  };
  if (hasSkillFile(root)) add(root, basename(root));
  const queue = [{ dir: root, depth: 0 }];
  let visited = 0;
  while (queue.length > 0 && visited < SKILL_SCAN_MAX_DIRS && found.length < MAX_DISCOVERY_ENTRIES) {
    const { dir, depth } = queue.shift();
    visited += 1;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    // A directory with more entries than this is not a skill library; the first ones in name order are kept.
    entries = entries.slice(0, SKILL_SCAN_MAX_ENTRIES);
    for (const e of entries) {
      if (!e.isDirectory() || SKILL_SCAN_SKIP.has(e.name)) continue; // a symlink is not isDirectory(): never followed
      const child = join(dir, e.name);
      if (hasSkillFile(child)) add(child, e.name);
      else if (depth + 1 < SKILL_SCAN_DEPTH) queue.push({ dir: child, depth: depth + 1 });
    }
  }
  return found;
}

export function countDiscoverySkills(dir) {
  return findSkills(dir).length;
}

// skills/<name>/SKILL.md (and runtime/ — same families the count above
// walks): name + description from frontmatter, falling back to the directory
// name when the frontmatter is missing/invalid so a malformed skill is still
// VISIBLE in the detail list rather than silently absent (the count already
// includes it — a list that omitted it would contradict its own count).
function listDiscoverySkills(dir) {
  return findSkills(dir).map(({ name, file }) => {
    const fm = readFrontmatterNameDesc(file);
    return { name: fm?.name || name, description: fm?.description || '', path: file };
  });
}

/** Relative paths of skill files whose frontmatter cannot be read (listDiscoverySkills still shows them under their folder name). */
export function invalidDiscoverySkills(dir) {
  return findSkills(dir).filter(({ file }) => !readFrontmatterNameDesc(file)).map(({ file }) => relative(dir, file).split(sep).join('/'));
}

// agents/*.md — one file per subagent, same frontmatter shape as SKILL.md
// (Claude Code's convention for standalone subagent definitions).
export function listDiscoveryAgents(dir) {
  const d = join(dir, AGENTS_FAMILY);
  if (!existsSync(d)) return [];
  let entries;
  try { entries = readdirSync(d, { withFileTypes: true }); } catch { return []; }
  const agents = [];
  for (const e of entries) {
    if (agents.length >= MAX_DISCOVERY_ENTRIES) break;
    if (!e.isFile() || !e.name.endsWith('.md')) continue;
    const fm = readFrontmatterNameDesc(join(d, e.name));
    if (!fm) continue;
    agents.push({ name: fm.name, description: fm.description, path: join(d, e.name) });
  }
  return agents;
}

export function countDiscoveryAgents(dir) {
  return listDiscoveryAgents(dir).length;
}

// commands/*.md — one file per named command, same frontmatter shape as
// SKILL.md/agents' *.md. Discovery-only, like agents/: the IDE surfaces these
// for the Library UI; a plugin's OWN commands/ (extension/plugins/loader.mjs's
// expandSlashCommand) is a separate, unrelated mechanism keyed on that
// plugin's enabled-command state, not this generic per-source catalog.
//
// Scans the family root AND one level of subdirectory. The kit groups both
// families by surface (`commands/doc/`, `commands/vis/` — see
// llm_agent/skills/generation-library.mjs, which reads the same layout for
// the Mac app's menus), so a root-only scan reports zero for a kit that has
// adopted the split. Loose files at the root still count, for a source that
// has not.
function listDiscoveryNamed(dir, family) {
  const d = join(dir, family);
  if (!existsSync(d)) return [];
  let entries;
  try { entries = readdirSync(d, { withFileTypes: true }); } catch { return []; }
  const out = [];
  const take = (parent, e) => {
    if (!e.isFile() || !e.name.endsWith('.md')) return;
    // README.md documents the family for humans. It is skipped by NAME, not
    // by failing to parse: both family READMEs show a worked example entry in
    // a fenced block, and the frontmatter reader finds that block's `---`
    // and reports the README as an extra copy of the example template.
    if (e.name.toLowerCase() === 'readme.md') return;
    const fm = readFrontmatterNameDesc(join(parent, e.name));
    if (!fm) return;
    out.push({ name: fm.name, description: fm.description, path: join(parent, e.name) });
  };
  for (const e of entries) {
    if (out.length >= MAX_DISCOVERY_ENTRIES) break;
    if (e.isDirectory()) {
      // One level only — deep-walking an arbitrary source's tree is neither
      // needed nor safe here.
      let sub;
      try { sub = readdirSync(join(d, e.name), { withFileTypes: true }); } catch { continue; }
      for (const f of sub) {
        if (out.length >= MAX_DISCOVERY_ENTRIES) break;
        take(join(d, e.name), f);
      }
      continue;
    }
    take(d, e);
  }
  return out;
}

export function listDiscoveryCommands(dir) {
  return listDiscoveryNamed(dir, COMMANDS_FAMILY);
}

export function countDiscoveryCommands(dir) {
  return listDiscoveryCommands(dir).length;
}

// templates/*.md — same shape again (named, frontmatter name+description).
// Discovery-only: a template is reference content a user pastes/adapts, never
// auto-injected or executed.
export function listDiscoveryTemplates(dir) {
  return listDiscoveryNamed(dir, TEMPLATES_FAMILY);
}

export function countDiscoveryTemplates(dir) {
  return listDiscoveryTemplates(dir).length;
}

// .claude-plugin/hooks/hooks.json (Claude Code plugin-hook manifest) or a
// top-level hooks/hooks.json fallback — shape:
//   { "<EventName>": [ { "matcher"?: string, "hooks": [{ "type": "command", "command": string }] } ] }
// DISCOVERY ONLY — the commands inside are never executed by this server;
// see the Safety note at the top of this file.
// Where a source may declare hooks. Claude Code has TWO conventions and a
// source can legitimately use either:
//
//   • hooks/hooks.json (optionally nested under .claude-plugin/) — the PLUGIN
//     convention. The file itself IS the event map.
//   • settings.json — the SETTINGS convention (project/user settings). The
//     event map is the `hooks` key; everything else in the file is ignored.
//
// Only the plugin form was scanned before, which is why the central skills kit
// reported ZERO hooks while actually shipping two (a SessionStart memory
// loader and a PreToolUse Write|Edit check): it declares them the settings
// way, under config/tool/claude/settings.json. The inner shape is identical in
// both conventions ({matcher?, hooks: [{type, command}]}), so one reader
// covers them once the outer wrapper is unwrapped.
//
// `key` names the property holding the event map, or null when the document
// itself is the map.
function hookManifestCandidates(dir) {
  return [
    { path: join(dir, '.claude-plugin', 'hooks', 'hooks.json'), key: null },
    { path: join(dir, 'hooks', 'hooks.json'), key: null },
    { path: join(dir, '.claude', 'settings.json'), key: 'hooks' },
    { path: join(dir, 'settings.json'), key: 'hooks' },
    // The kit's own layout: per-tool config grouped under config/tool/<tool>/.
    { path: join(dir, 'config', 'tool', 'claude', 'settings.json'), key: 'hooks' },
  ];
}

// hooks/<name>/hook.json — a NAMED, per-item shape ("same hierarchy as
// skills/commands/templates"): one file per hook, { event, matcher?, command,
// description? }. A THIRD convention alongside the flat-manifest and
// settings-key ones above — same inner fields, so it merges into the same
// output/dedup below. Still DISCOVERY ONLY: reshaping how a hook is named on
// disk changes nothing about whether it runs (it never does).
function listNamedHookFiles(dir) {
  const d = join(dir, 'hooks');
  if (!existsSync(d)) return [];
  let entries;
  try { entries = readdirSync(d, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const e of entries) {
    // Bound the WALK itself, not just the final merged result (#47) — every
    // sibling reader in this file caps inside its loop; without this, a
    // source with many hooks/<name>/ folders costs one bounded-but-still-up-
    // to-1MB synchronous read per folder on every list/discovery call.
    if (out.length >= MAX_DISCOVERY_ENTRIES) break;
    if (!e.isDirectory()) continue;
    const file = join(d, e.name, 'hook.json');
    if (!existsSync(file)) continue;
    const doc = readBoundedJson(file);
    if (doc && typeof doc === 'object') out.push(doc);
  }
  return out;
}

/**
 * Every hook a source declares, across all THREE conventions — DISCOVERY ONLY.
 * Nothing here is ever executed (see the Safety note at the top of this file);
 * the commands are surfaced so the Library UI can show what a source WOULD run
 * if the user wired it into their own Claude Code settings.
 *
 * Reads EVERY candidate that exists rather than stopping at the first, because
 * a source may ship a plugin manifest and settings-declared hooks side by side
 * — taking one and dropping the other is how the count ends up wrong. Results
 * are de-duplicated on (event, matcher, command) so a kit that declares the
 * same hook in two places (any mix of conventions) is still counted once.
 */
export function listDiscoveryHooks(dir) {
  const out = [];
  const seen = new Set();
  for (const { path: p, key } of hookManifestCandidates(dir)) {
    if (!existsSync(p)) continue;
    // Bounded read (#47): a source is third-party content, so cap the bytes
    // parsed rather than trusting the file's size.
    const doc = readBoundedJson(p);
    if (!doc || typeof doc !== 'object') continue;
    const manifest = key ? doc[key] : doc;
    if (!manifest || typeof manifest !== 'object') continue;
    for (const [event, entries] of Object.entries(manifest)) {
      // Non-array values are metadata, not events (`_note`, `generatedAt`, and
      // in a settings.json every other setting once `hooks` is unwrapped).
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        const matcher = typeof entry?.matcher === 'string' ? entry.matcher : undefined;
        const hooks = Array.isArray(entry?.hooks) ? entry.hooks : [];
        for (const h of hooks) {
          if (typeof h?.command !== 'string') continue;
          // Entry cap (#47) — bound the RESULT too, not just each file, since
          // this walks up to five manifests per source (now six, with the
          // per-item hooks/<name>/ folder merged in below).
          if (out.length >= MAX_DISCOVERY_ENTRIES) return out;
          const command = h.command.slice(0, 200);
          const dedupe = `${event}\u0000${matcher ?? ''}\u0000${command}`;
          if (seen.has(dedupe)) continue;
          seen.add(dedupe);
          out.push({ event, matcher, command });
        }
      }
    }
  }

  for (const doc of listNamedHookFiles(dir)) {
    if (typeof doc.event !== 'string' || typeof doc.command !== 'string') continue;
    if (out.length >= MAX_DISCOVERY_ENTRIES) return out;
    const matcher = typeof doc.matcher === 'string' ? doc.matcher : undefined;
    const command = doc.command.slice(0, 200);
    const dedupe = `${doc.event}\u0000${matcher ?? ''}\u0000${command}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    out.push({ event: doc.event, matcher, command });
  }

  return out;
}

export function countDiscoveryHooks(dir) {
  return listDiscoveryHooks(dir).length;
}

// .mcp.json (Claude Code's MCP-server manifest — same file the CLI itself
// reads from a project root) or a nested .claude-plugin/.mcp.json fallback
// (mirrors how plugin.json-based sources nest other manifests) — shape:
//   { "mcpServers": { "<name>": { "command": string, "args"?: string[], "env"?: object } } }
// DISCOVERY ONLY — this server never spawns/connects to a listed MCP
// server. An MCP server is a long-lived process with real capabilities
// (filesystem, network, whatever its tools expose); auto-connecting to one
// from a third-party-registered source would be strictly worse than the
// hooks risk this file already guards against, not just equivalent to it.
// See the Safety note at the top of this file.
function mcpManifestPath(dir) {
  const flat = join(dir, '.mcp.json');
  if (existsSync(flat)) return flat;
  const nested = join(dir, '.claude-plugin', '.mcp.json');
  if (existsSync(nested)) return nested;
  return null;
}

export function listDiscoveryMcpServers(dir) {
  const p = mcpManifestPath(dir);
  if (!p) return [];
  const manifest = readBoundedJson(p);
  if (!manifest) return [];
  const servers = manifest?.mcpServers;
  if (!servers || typeof servers !== 'object') return [];
  const out = [];
  for (const [name, cfg] of Object.entries(servers)) {
    if (out.length >= MAX_DISCOVERY_ENTRIES) break;
    if (typeof cfg?.command !== 'string') continue;
    const args = Array.isArray(cfg.args) ? cfg.args.filter((a) => typeof a === 'string').slice(0, 20) : [];
    out.push({ name, command: cfg.command.slice(0, 200), args });
  }
  return out;
}

export function countDiscoveryMcpServers(dir) {
  return listDiscoveryMcpServers(dir).length;
}

// Ensure the builtin source exists, pointing at the resolved central repo.
// Idempotent. Does NOT throw if the repo isn't present locally — records the
// source with location = null so the UI can offer "Install".
// Registry id of the curated default_sources snapshot that v44 removed. A
// registry persisted before v44 still carries it, pointing at a directory that
// no longer exists, so the Library kept listing a dead "Default Sources" row.
// Dropped at seed time. The per-user enable state is repaired by
// state.mjs's migrateLegacyDefaultSources(), which seedBuiltinOnce() calls
// itself so EVERY seed site (boot, GET /auth/me/llm-sources, the skill-library
// builder) repairs state before anything reads it — a caller that seeded but
// forgot to migrate would compute an empty catalog and cache it.
export const LEGACY_DEFAULT_SOURCES_ID = 'default-sources';

export function seedBuiltinOnce() {
  // State FIRST, then the registry row: removeSource() → pruneOrphans() drops
  // any enabled id that is not in the registry, so if the row went first a
  // DELETE landing in between would strip `default-sources` from a user's set
  // before it was mapped onto builtin — silently and permanently.
  migrateLegacyDefaultSources();
  const persisted = readRegistry();
  const list = persisted.filter((s) => s.id !== LEGACY_DEFAULT_SOURCES_ID);
  let dirty = list.length !== persisted.length;
  if (!list.some((s) => s.id === BUILTIN_ID)) {
    const repo = resolveCentralSkillsRepo();
    list.push({
      id: BUILTIN_ID,
      name: 'Central Skills',
      origin: 'builtin',
      location: repo || null,
      builtin: true,
      version: repo ? readVersion(repo) : undefined,
    });
    dirty = true;
  } else {
    // The row is created once, so it keeps the folder found at the FIRST boot. A core that had no kit then (an SSH
    // server before the bundle shipped one) or whose kit moved (a reinstalled app) would show Central Skills "not
    // installed" forever. Follow the folder the resolver finds now; never drop a stored one it cannot replace.
    const repo = resolveCentralSkillsRepo();
    const row = list.find((s) => s.id === BUILTIN_ID);
    if (repo && row.location !== repo) {
      row.location = repo;
      row.version = readVersion(repo);
      dirty = true;
    }
  }
  if (dirty) writeRegistry(list);
}

export function getSource(id) {
  return readRegistry().find((s) => s.id === id) || null;
}

export function listSources() {
  return readRegistry();
}

// Re-read live metadata (existence + skill/agent/hook/mcp counts + version) for a snapshot.
export function snapshotSource(src) {
  const exists = !!src.location && existsSync(src.location);
  return {
    ...src,
    installed: exists,
    version: exists ? readVersion(src.location) : src.version,
    skillCount: exists ? countDiscoverySkills(src.location) : 0,
    agentCount: exists ? countDiscoveryAgents(src.location) : 0,
    commandCount: exists ? countDiscoveryCommands(src.location) : 0,
    templateCount: exists ? countDiscoveryTemplates(src.location) : 0,
    hookCount: exists ? countDiscoveryHooks(src.location) : 0,
    mcpCount: exists ? countDiscoveryMcpServers(src.location) : 0,
  };
}

// A git ref must be a simple branch/tag name, never an option. Rejects
// anything starting with '-' (arg-injection vector: a single argv element
// like '-cCore.fsMonitor=...' is parsed by git as an option, not a ref) and
// chars outside the standard ref charset. Required by the plan's Global
// Constraints.
const REF_RE = /^[a-zA-Z0-9._/-]{1,100}$/;
function isValidRef(ref) {
  return typeof ref === 'string' && !ref.startsWith('-') && REF_RE.test(ref);
}

// Only public https git URLs are allowed (the rule of the retired Swift app's
// PluginGitInstaller.normalize()).
export function normalizeGitUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, error: 'url is required' };
  let u = raw.trim();
  // `owner/repo` is GitHub's shorthand.
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(u) && !u.split('/').some((p) => p === '.' || p === '..')) u = `https://github.com/${u}`;
  // Reject non-https schemes and local hosts (mirror PluginGitInstaller.normalize).
  if (!/^https:\/\/[a-z0-9.-]+\.[a-z]{2,}(\/|$)/i.test(u)) {
    if (/^(file|ssh|git|ftp|http):/i.test(u) || /\/\/(localhost|127\.0\.0\.1|\.local)\b/i.test(u)) {
      return { ok: false, error: 'only public https URLs are allowed' };
    }
    return { ok: false, error: 'url must be a public https git URL' };
  }
  if (/\/\/(localhost|127\.0\.0\.1|[^/]*\.local)\b/i.test(u)) {
    return { ok: false, error: 'localhost/.local hosts are not allowed' };
  }
  // A page address copied from the browser is not cloneable: keep the repository, and the branch the link names.
  // A branch with a slash (tree/feature/x) cannot be told apart from a folder without the remote, so the ref is taken
  // only when the link ends right after it (…/tree/<ref> or …/tree/<ref>/). Otherwise the default branch is cloned.
  const gh = u.match(/^(https:\/\/github\.com\/[^/?#]+\/[^/?#]+?)(?:\.git)?(?:\/(tree|blob)\/([^?#]*))?\/?(?:[?#].*)?$/i);
  const ghTail = (gh?.[3] ?? '').replace(/\/$/, '');
  if (gh) return { ok: true, url: gh[1], ...(gh[2] === 'tree' && /^[^/]+$/.test(ghTail) ? { ref: ghTail } : {}) };
  const gl = u.match(/^(https:\/\/[^/]+\/[^?#]+?)\/-\/(?:tree|blob)\/([^?#]*?)\/?(?:[?#].*)?$/i);
  if (gl) return { ok: true, url: gl[1], ...(/^[^/]+$/.test(gl[2]) && /\/-\/tree\//i.test(u) ? { ref: gl[2] } : {}) };
  return { ok: true, url: u };
}

// Shallow clone into <sourcesDir>/<id>. Hardened: -- guard, no prompts, detached stdin.
async function cloneShallow(url, ref, dest) {
  const args = ['clone', '--depth', '1', '--single-branch'];
  if (ref) args.push('--branch', ref);
  args.push('--', url, dest);
  try {
    await _runGit('git', args, {
      env: scrubbedChildEnv({ GIT_TERMINAL_PROMPT: '0' }),
      timeout: 60_000,
    });
    return { ok: true };
  } catch (err) {
    const msg = (err.stderr ? String(err.stderr) : err.message || '').slice(0, 200) || 'git clone failed';
    return { error: msg };
  }
}

export async function addSource({ url, path, ref, name } = {}) {
  _resetSkillScanCache(); // an add judges the folder as it is now, never a scan from the last 5 s
  const list = readRegistry();
  const existing = new Set(list.map((s) => s.id));

  if (path) {
    if (!existsSync(path)) return { error: 'path does not exist', status: 400 };
    if (!isValidLlmSource(path)) return { error: 'No skills, agents, commands, hooks or MCP servers were found anywhere in this folder.', status: 400 };
    const id = slugifyId(name || path.split('/').pop(), existing, 'source');
    const src = { id, name: name || id, origin: 'local', location: path, builtin: false, version: readVersion(path),
      knownItems: [...itemKeysOf(path)].sort() };
    list.push(src); writeRegistry(list);
    return { source: src };
  }

  if (url) {
    const n = normalizeGitUrl(url);
    if (!n.ok) return { error: n.error, status: 400 };
    ref = ref || n.ref;
    if (ref && !isValidRef(ref)) return { error: 'invalid ref', status: 400 };
    const nameBase = name || n.url.replace(/\.git$/, '').split('/').pop();
    const provId = slugifyId(nameBase, existing, 'source');
    const dest = join(defaultSourcesDir(), provId);
    mkdirSync(defaultSourcesDir(), { recursive: true });
    const cl = await cloneShallow(n.url, ref, dest);
    if (cl.error) { try { rmSync(dest, { recursive: true, force: true }); } catch { /* */ } return { error: cl.error, status: 400 }; }
    if (!isValidLlmSource(dest)) { try { rmSync(dest, { recursive: true, force: true }); } catch { /* best-effort */ } return { error: 'No skills, agents, commands, hooks or MCP servers were found anywhere in this repository.', status: 400 }; }
    // No branch given: record the one the clone checked out (a repo whose default is `master` must update from it).
    if (!ref) ref = (await gitOut(dest, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '')).trim() || 'main';
    // Re-read immediately before writing (no await below) so an add/remove
    // that landed during the clone isn't clobbered by the snapshot taken
    // above. Re-dedup the id against the fresh list; if a concurrent add
    // claimed the provisional id, move the clone into the deduped name.
    const fresh = readRegistry();
    const id = slugifyId(nameBase, new Set(fresh.map((s) => s.id)), 'source');
    let location = dest;
    if (id !== provId) {
      location = join(defaultSourcesDir(), id);
      try { renameSync(dest, location); } catch { location = dest; }
    }
    const src = { id, name: name || id, origin: 'git', location, ref: ref || 'main', builtin: false, version: readVersion(location) };
    fresh.push(src);
    writeRegistry(fresh);
    return { source: src };
  }

  return { error: 'provide either url or path', status: 400 };
}

// ── Update detection + update-and-repair ─────────────────────────────
//
// Central Skills tracks this branch of its origin. An env override exists for
// a kit fork that publishes from another branch.
const BUILTIN_REMOTE_REF = process.env.LLMIDE_SKILLS_REF || 'main';
const UPDATE_CHECK_TTL_MS = 30 * 60 * 1000;
const _updateChecks = new Map(); // sourceId -> { at, result }
const GIT_ENV = () => scrubbedChildEnv({ GIT_TERMINAL_PROMPT: '0' });

async function gitOut(cwd, args, timeout = 30_000) {
  const { stdout } = await _runGit('git', args, { cwd, env: GIT_ENV(), timeout });
  return String(stdout ?? '').trim();
}
async function isAncestor(cwd, a, b) {
  try { await _runGit('git', ['merge-base', '--is-ancestor', a, b], { cwd, env: GIT_ENV(), timeout: 30_000 }); return true; }
  catch { return false; }
}
function isGitCheckout(dir) { return !!dir && existsSync(join(dir, '.git')); }
const stashRef = (dir) => gitOut(dir, ['rev-parse', '-q', '--verify', 'refs/stash']).catch(() => '');
async function isDirty(dir) { return (await gitOut(dir, ['status', '--porcelain'])).length > 0; }

// Where a source's files live right now. Builtin re-resolves every time (the
// kit can be the .skills submodule, ~/skills, or a cache clone).
function sourceLocation(src) {
  return src.origin === 'builtin' ? (resolveCentralSkillsRepo() || src.location) : src.location;
}
// Central Skills is THIS checkout's .skills submodule — the one case where an
// update has files outside the kit to repair (.skills-lock, synced tool defs).
// Compared by REAL path: SKILLS_REPO or the repo root may reach the same
// .skills through a symlink (or /tmp vs /private/tmp), and a miss here would
// silently skip the lock + tool-def sync.
function isRepoSkillsSubmodule(location) {
  const root = process.env.LLMIDE_REPO_ROOT || repoRootFallback();
  const real = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
  return !!location && real(location) === real(join(root, '.skills'));
}

/**
 * Has this source changed upstream? Never throws: any git/network failure is
 * `status: 'unknown'` with a message, so a flaky network can't break the
 * Library. Statuses: update-available | up-to-date | local | diverged | unknown.
 */
export async function checkSourceUpdate(src) {
  const base = { id: src?.id, checkedAt: new Date().toISOString() };
  try {
    const loc = src ? sourceLocation(src) : null;
    if (!loc || !existsSync(loc)) return { ...base, status: 'unknown', message: 'source directory missing' };
    if (src.origin === 'local' || !isGitCheckout(loc)) return { ...base, status: 'local' };
    const localRev = await gitOut(loc, ['rev-parse', 'HEAD']);
    if (src.origin === 'builtin') {
      // Central Skills is a full clone that may carry the developer's own
      // commits, so a remote sha alone can't tell "behind" from "ahead": fetch,
      // then only a fast-forward counts as an update.
      await _runGit('git', ['fetch', '--quiet', 'origin', BUILTIN_REMOTE_REF], { cwd: loc, env: GIT_ENV(), timeout: 60_000 });
      const remoteRev = await gitOut(loc, ['rev-parse', 'FETCH_HEAD']);
      if (remoteRev === localRev) return { ...base, status: 'up-to-date', localRev, remoteRev };
      if (await isAncestor(loc, localRev, remoteRev)) return { ...base, status: 'update-available', localRev, remoteRev };
      return { ...base, status: 'diverged', localRev, remoteRev,
        message: `Central Skills has commits that are not on origin/${BUILTIN_REMOTE_REF}; update it with git.` };
    }
    const ref = src.ref || 'main';
    if (!isValidRef(ref)) return { ...base, status: 'unknown', message: 'invalid ref' };
    const out = await gitOut(loc, ['ls-remote', 'origin', ref, `${ref}^{}`], 60_000);
    const rows = out.split('\n').map((l) => l.split('\t'));
    const sha = (name) => rows.find(([, r]) => r === name)?.[0];
    // An annotated tag lists the tag OBJECT first and the commit it points at
    // as `^{}` — HEAD is that commit, so the peeled line wins.
    const remoteRev = sha(`refs/heads/${ref}`) || sha(`refs/tags/${ref}^{}`) || sha(`refs/tags/${ref}`) || sha(ref);
    if (!remoteRev) return { ...base, status: 'unknown', localRev, message: `ref '${ref}' not found on origin` };
    return { ...base, status: remoteRev === localRev ? 'up-to-date' : 'update-available', localRev, remoteRev };
  } catch (err) {
    const msg = (err?.stderr ? String(err.stderr) : err?.message || 'git failed').trim().slice(0, 200);
    return { ...base, status: 'unknown', message: msg || 'git failed' };
  }
}

// Even a forced check reuses a result younger than this — so a user clicking
// "Check for updates" repeatedly can't queue up network fetches.
const UPDATE_CHECK_FORCE_FLOOR_MS = 60 * 1000;

/**
 * Every registered source's update status, cached per source for 30 min
 * (1 min when `force`). Sources are checked in parallel — each works in its
 * own directory — so one slow remote doesn't hold up the rest.
 */
export async function checkAllUpdates({ force = false } = {}) {
  const maxAge = force ? UPDATE_CHECK_FORCE_FLOOR_MS : UPDATE_CHECK_TTL_MS;
  return Promise.all(listSources().map(async (src) => {
    const hit = _updateChecks.get(src.id);
    if (hit && Date.now() - hit.at < maxAge) return hit.result;
    const result = await checkSourceUpdate(src);
    _updateChecks.set(src.id, { at: Date.now(), result });
    return result;
  }));
}

const keyToItem = (key) => { const i = key.indexOf(':'); return { kind: key.slice(0, i), name: key.slice(i + 1) }; };

// Re-run the checkout's skills sync after Central Skills moved: it writes
// .skills-lock and re-syncs the agent-tool / agent-global definitions the
// server loads (scripts/sync-skills.sh). Best-effort: failure is reported in
// `corrected`, not fatal — the kit itself already updated.
async function syncCheckoutAfterKitUpdate(kitDir) {
  const root = process.env.LLMIDE_REPO_ROOT || repoRootFallback();
  const script = join(root, 'scripts', 'sync-skills.sh');
  if (!existsSync(script)) return { corrected: [], warnings: ['.skills-lock not refreshed (scripts/sync-skills.sh missing)'] };
  try {
    await execFileAsync('bash', [script], {
      cwd: root, env: scrubbedChildEnv({ SKILLS_REPO: kitDir }), timeout: 120_000,
    });
    return { corrected: ['.skills-lock', 'agent-tool definitions', '.skills pointer (commit it in llm-ide)'], warnings: [] };
  } catch (err) {
    return { corrected: [], warnings: [`sync-skills.sh failed: ${String(err?.stderr || err?.message || '').trim().slice(0, 160)}`] };
  }
}

// The one warning that says the user's edits were set aside; the bell row keys on it, not on other warnings.
export const EDITS_SET_ASIDE_WARNING = 'Your own edits in the Central Skills folder were set aside, not deleted. To bring them back, run "git stash pop" in that folder.';

/**
 * Pull a source to its latest upstream and repair what depends on it.
 *
 * Never discards local work: uncommitted edits refuse (409), except in Central
 * Skills, where they go to a git stash and the answer's `warnings` says so. It
 * only fast-forwards (a clone with its own commits refuses, 409).
 * A managed git clone is moved with `reset --hard FETCH_HEAD` — the old
 * `fetch --depth 1` + `checkout <ref>` left a shallow clone's branch on its
 * previous commit. Returns the item diff (for the Mac summary and the New
 * badge), records it as `lastUpdate`, and prunes unchecks of vanished items.
 */
export function updateSource(id) {
  // One update per source at a time: the app-open repair and the Library button can ask together.
  const running = _updating.get(id);
  if (running) return running;
  const run = updateSourceOnce(id).finally(() => _updating.delete(id));
  _updating.set(id, run);
  return run;
}
const _updating = new Map();

async function updateSourceOnce(id) {
  const src = getSource(id);
  if (!src) return { error: 'source not found', status: 404 };
  const loc = sourceLocation(src);
  if (src.origin === 'builtin' && (!loc || !existsSync(loc))) return syncBuiltin();
  if (!loc || !existsSync(loc)) return { error: 'source directory missing', status: 400 };

  // A git source is diffed against its own tree before the pull. A local
  // folder has no "before" on disk — its files already changed — so it is
  // diffed against the item set recorded by the previous update/add.
  _resetSkillScanCache(); // before/after must each be a fresh scan, never the memo of the other
  const beforeKeys = src.origin === 'local' && Array.isArray(src.knownItems)
    ? new Set(src.knownItems)
    : itemKeysOf(loc);
  const corrected = [];
  const warnings = [];
  let fromRev = null;
  let toRev = null;
  if (isGitCheckout(loc) && src.origin !== 'local') {
    try {
      fromRev = await gitOut(loc, ['rev-parse', 'HEAD']);
      const dirty = await isDirty(loc);
      // Central Skills sets local edits aside below; any other kit is reset to its remote, so it refuses.
      if (dirty && src.origin !== 'builtin') {
        return { error: `${src.name} has uncommitted changes in ${loc}; commit or discard them first`, status: 409, code: 'SOURCE_DIRTY' };
      }
      if (src.origin === 'builtin') {
        await _runGit('git', ['fetch', '--quiet', 'origin', BUILTIN_REMOTE_REF], { cwd: loc, env: GIT_ENV(), timeout: 120_000 });
        const remote = await gitOut(loc, ['rev-parse', 'FETCH_HEAD']);
        if (remote !== fromRev && !(await isAncestor(loc, fromRev, remote))) {
          return { error: `Central Skills has commits that are not on origin/${BUILTIN_REMOTE_REF}; update it with git`, status: 409, code: 'SOURCE_DIVERGED' };
        }
        // Tracked edits only: the user's own untracked skills stay in place and in use. One that collides with an
        // incoming file makes the merge fail, which puts everything back.
        let aside = false;
        if (dirty && remote !== fromRev) {
          const before = await stashRef(loc);
          // An identity is passed because a stash is a commit, and git refuses one without user.name/email.
          await _runGit('git', ['-c', 'user.name=LLM-IDE', '-c', 'user.email=llm-ide@localhost', 'stash', 'push', '--quiet', '-m', 'LLM-IDE: edits set aside by a Central Skills update'], { cwd: loc, env: GIT_ENV(), timeout: 60_000 });
          // With nothing tracked to save, git makes no stash: an older one of the user's must never be popped.
          aside = (await stashRef(loc)) !== before;
        }
        try {
          await _runGit('git', ['merge', '--ff-only', '--quiet', 'FETCH_HEAD'], { cwd: loc, env: GIT_ENV(), timeout: 60_000 });
        } catch (err) {
          // A failed pop keeps the stash; the merge's own error is the one to report.
          if (aside) await _runGit('git', ['stash', 'pop', '--index', '--quiet'], { cwd: loc, env: GIT_ENV(), timeout: 60_000 }).catch(() => undefined);
          throw err;
        }
        if (aside) warnings.push(EDITS_SET_ASIDE_WARNING);
      } else {
        const ref = src.ref || 'main';
        if (!isValidRef(ref)) return { error: 'invalid ref', status: 400 };
        await _runGit('git', ['fetch', '--quiet', '--depth', '1', 'origin', ref], { cwd: loc, env: GIT_ENV(), timeout: 60_000 });
        await _runGit('git', ['reset', '--quiet', '--hard', 'FETCH_HEAD'], { cwd: loc, env: GIT_ENV(), timeout: 30_000 });
      }
      toRev = await gitOut(loc, ['rev-parse', 'HEAD']);
    } catch (err) {
      const msg = (err?.stderr ? String(err.stderr) : err?.message || '').trim().slice(0, 200);
      return { error: `git update failed${msg ? `: ${msg}` : ''}`, status: 400, code: 'GIT_FAILED' };
    }
    if (src.origin === 'builtin' && toRev !== fromRev && isRepoSkillsSubmodule(loc)) {
      const sync = await syncCheckoutAfterKitUpdate(loc);
      corrected.push(...sync.corrected);
      warnings.push(...sync.warnings);
    }
  }

  _resetSkillScanCache();
  const afterKeys = itemKeysOf(loc);
  const added = [...afterKeys].filter((k) => !beforeKeys.has(k)).sort();
  const removed = [...beforeKeys].filter((k) => !afterKeys.has(k)).sort();
  pruneMissingItems(id, afterKeys);
  // Re-read immediately before writing (no await below): an add/remove that
  // landed during the git work must not be clobbered by an older snapshot.
  const fresh = readRegistry();
  const fidx = fresh.findIndex((s) => s.id === id);
  if (fidx >= 0) {
    fresh[fidx].location = loc;
    fresh[fidx].version = readVersion(loc);
    fresh[fidx].lastUpdate = { at: new Date().toISOString(), fromRev, toRev, added, removed };
    fresh[fidx].knownItems = [...afterKeys].sort();
    writeRegistry(fresh);
  }
  _updateChecks.delete(id);
  return {
    ok: true,
    fromRev,
    toRev,
    added: added.map(keyToItem),
    removed: removed.map(keyToItem),
    corrected,
    warnings,
  };
}

export function removeSource(id) {
  if (id === BUILTIN_ID) return { error: 'builtin source cannot be removed', status: 400 };
  const list = readRegistry();
  const idx = list.findIndex((s) => s.id === id);
  if (idx < 0) return { error: 'source not found', status: 404 };
  const src = list[idx];
  if (src.origin === 'git' && src.location && existsSync(src.location)) {
    try { rmSync(src.location, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
  list.splice(idx, 1);
  writeRegistry(list);
  // Drop this id from every user's enable set — otherwise a re-added source
  // that reuses the same slug would inherit a stale "enabled" from before
  // its removal.
  pruneOrphans(new Set(list.map((s) => s.id)));
  return { ok: true };
}

// Builtin update = ensure the .skills submodule is checked out at its pin.
export async function syncBuiltin() {
  let installed;
  try {
    await _runGit('git', ['submodule', 'update', '--init', '.skills'], {
      cwd: process.env.LLMIDE_REPO_ROOT || repoRootFallback(),
      env: scrubbedChildEnv({ GIT_TERMINAL_PROMPT: '0' }),
      timeout: 120_000,
    });
    installed = true;
  } catch {
    installed = false;
  }
  // Refresh the builtin location/version regardless.
  const list = readRegistry();
  const idx = list.findIndex((s) => s.id === BUILTIN_ID);
  const resolved = resolveCentralSkillsRepo();
  if (idx >= 0) {
    list[idx].location = resolved || list[idx].location;
    if (resolved) list[idx].version = readVersion(resolved);
    writeRegistry(list);
  }
  return builtinSyncResult(installed, resolved);
}

/**
 * The answer to an install/update of a missing Central Skills. Nothing installed and nothing found is an error:
 * answering ok made the screen report "Updated: 0 added, 0 removed" while Central Skills stayed missing (a bundled
 * core is no git checkout to install into).
 */
export function builtinSyncResult(installed, resolved) {
  if (!installed && !resolved) {
    return { error: 'Central Skills is not in this core and could not be installed here; update the app (or redeploy the SSH server) to get the bundled kit', status: 409, code: 'SOURCE_MISSING' };
  }
  return { ok: true, installed };
}

export function listSourcesWithState(userId) {
  const enabled = listEnabled(userId);
  return {
    sources: listSources().map((s) => {
      const snap = snapshotSource(s);
      return { ...snap, enabled: enabled.has(s.id), disabledItemCount: listDisabledItems(userId, s.id).size };
    }),
  };
}

// Full discovery detail for one source — used by the Mac detail view to
// actually list what a source contributes, not just show counts. Discovery
// only: agents/hooks are informational, never invoked/executed from here.
//
// The four selectable kinds carry `enabled` (this user's checkbox — absent
// from the unchecked set means on) and `isNew` (added by the source's last
// update). Hooks and MCP servers stay whole-source and carry neither.
export function sourceDiscoveryDetail(id, userId) {
  const src = getSource(id);
  if (!src || !src.location || !existsSync(src.location)) return null;
  const disabled = listDisabledItems(userId, id);
  const added = new Set(Array.isArray(src.lastUpdate?.added) ? src.lastUpdate.added : []);
  const mark = (kind) => (item) => {
    const key = itemKey(kind, item.name);
    return { ...item, enabled: !disabled.has(key), isNew: added.has(key) };
  };
  const items = listSelectableItems(src.location);
  return {
    skills: items.skill.map(mark('skill')),
    agents: items.agent.map(mark('agent')),
    commands: items.command.map(mark('command')),
    templates: items.template.map(mark('template')),
    hooks: listDiscoveryHooks(src.location),
    mcpServers: listDiscoveryMcpServers(src.location),
  };
}

// The per-item-selectable contents of a source directory, by kind.
function listSelectableItems(location) {
  return {
    skill: listDiscoverySkills(location),
    agent: listDiscoveryAgents(location),
    command: listDiscoveryCommands(location),
    template: listDiscoveryTemplates(location),
  };
}

// Every `<kind>:<name>` key a source directory currently offers — what an
// update diffs before/after, and what pruneMissingItems keeps.
export function itemKeysOf(location) {
  const keys = new Set();
  if (!location || !existsSync(location)) return keys;
  for (const [kind, list] of Object.entries(listSelectableItems(location))) {
    for (const item of list) keys.add(itemKey(kind, item.name));
  }
  return keys;
}
