// The central skills repo (dnsmalla/agent-kit) as a discovery catalog for the
// chat "/" menu. The agent only LOADS the agent-globals/agent-tools families
// (those have handlers it can invoke); but the repo is the center of all
// skills, and the IDE surfaces the rest — the `skills/` library family and the
// `runtime/` app-skill family — for discovery. Picking one in the UI attaches
// its SKILL.md as context so the agent can follow it.
//
// Repo is resolved the SAME way scripts/sync-skills.sh resolves it
// ($SKILLS_REPO → <repo>/.skills → ~/skills → ~/Desktop/skills → cache),
// but READ-ONLY and network-free: if no local clone exists we return an empty
// catalog rather than cloning. All I/O is best-effort and never throws.

import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { REQUIRED_SKILLS } from '../../core/required-skills.mjs';
import { bundledSkillsRepo } from '../../core/skills-repo.mjs';
// Repo location resolution ($SKILLS_REPO → <repo>/.skills → ~/skills → …)
// lives in core/skills-repo.mjs — the LLM-sources registry and
// kb/install-project-skills.mjs need the same resolution, and importing it
// from here made registry.mjs ↔ skill-library.mjs a real import cycle.
import { listSources, snapshotSource, BUILTIN_ID, seedBuiltinOnce, readFrontmatterNameDesc, findSkills, _resetSkillScanCache } from '../../llm-sources/registry.mjs';
import { listEnabled, listDisabledItems, itemKey } from '../../llm-sources/state.mjs';
import { gateFor } from '../extensions/gate.mjs';
import { activeInstalled } from '../extensions/installed-runtime.mjs';

// Families NOT already surfaced via /kb/agent/catalog (which covers
// agent-globals + agent-tools). These are the "all the other skills".

// Keyed by userId (each user's enabled-sources set differs) — a single
// shared slot here would leak one user's catalog (including which private
// sources they've registered) to every other user's next request. The
// no-user/test caller uses '' as its key.
const _cache = new Map();

// { repo: <builtin path|null>, skills: [{ id, family, name, description, path, sourceId, sourceName }] }.
// Iterates the user's ENABLED skills sources (per-user state). Backward-compatible:
// `repo` is the builtin source's resolved path (null if absent); skills gain
// sourceId/sourceName. Cached per process; call _resetSkillLibraryCache() after
// any add/update/remove/toggle.
export function listSkillLibrary(userId, { gate, bundled = bundledSkillsRepo() } = {}) {
  // The catalog's switches (LLMIDE_EXT_ACTIVE_SET; explicit null forces none).
  // The gate is applied INSIDE the build, before the first-wins dedupe, exactly
  // where the legacy per-source unchecked set is, so a same-id skill in a later
  // source can stand in for one the catalog switched off. A gated result is
  // cached under the gate's own signature, never in the legacy slot.
  const g = gate === undefined ? gateFor(userId) : gate;
  // Skills of items installed from the catalog (switched on, consented): read every
  // call, so a switched-off or uninstalled item is gone at once; part of the cache key.
  const installedSkills = g ? activeInstalled(userId, g).skills : [];
  const cacheKey = g ? `${userId || ''}\u0000${g.signature}\u0000${installedSkills.map((k) => k.path).join('|')}` : (userId || '');
  if (_cache.has(cacheKey)) return _cache.get(cacheKey);
  seedBuiltinOnce();
  const enabled = userId
    ? listEnabled(userId)
    : new Set(listSources().map((s) => s.id)); // no user (tests/default) → all enabled

  const skills = [];
  const seenIds = new Set(); // skill ids are source-independent (`<family>/<dir>`) — first enabled source wins
  let builtinRepo = null;
  for (const src of listSources()) {
    if (!enabled.has(src.id)) continue;
    const snap = snapshotSource(src);
    if (src.id === BUILTIN_ID) builtinRepo = src.location || null;
    if (!snap.installed) continue;
    if (g && !g.llmSourceActive(src.id)) continue;
    // Items this user unchecked inside the source (Library → LLM Sources).
    // Skipped BEFORE the first-wins dedupe, so a same-id skill in a later
    // enabled source can stand in for the one the user turned off.
    const disabled = userId ? listDisabledItems(userId, src.id) : new Set();
    for (const { family, name: dirName, file: skillMd } of findSkills(src.location)) {
      const id = `${family}/${dirName}`;
      if (seenIds.has(id)) continue; // duplicate across enabled sources — first enabled source wins
      const fm = readFrontmatterNameDesc(skillMd);
      if (!fm) continue;
      if (disabled.has(itemKey('skill', fm.name))) continue;
      if (g && !g.librarySkillActive(src.id, fm.name)) continue;
      seenIds.add(id);
      skills.push({
        id,
        family,
        name: fm.name,
        description: fm.description,
        path: skillMd,
        sourceId: src.id,
        sourceName: src.name,
      });
    }
  }
  // A stale ~/skills clone outranks the kit the app ships, so a skill the app needs can be absent from every source:
  // take that one from the shipped kit. The user's own switches still apply.
  if (bundled && enabled.has(BUILTIN_ID) && (!g || g.llmSourceActive(BUILTIN_ID))) {
    const disabled = userId ? listDisabledItems(userId, BUILTIN_ID) : new Set();
    for (const id of REQUIRED_SKILLS) {
      if (seenIds.has(id)) continue;
      const file = join(bundled, id, 'SKILL.md');
      const fm = readFrontmatterNameDesc(file);
      if (!fm || disabled.has(itemKey('skill', fm.name)) || (g && !g.librarySkillActive(BUILTIN_ID, fm.name))) continue;
      seenIds.add(id);
      skills.push({ id, family: 'skills', name: fm.name, description: fm.description, path: file, sourceId: BUILTIN_ID, sourceName: 'Central Skills' });
    }
  }
  // After every legacy source, so a legacy skill keeps its id.
  for (const k of installedSkills) {
    if (seenIds.has(k.id)) continue;
    seenIds.add(k.id);
    skills.push(k);
  }
  skills.sort((a, b) => a.family.localeCompare(b.family) || a.name.localeCompare(b.name));
  const result = { repo: builtinRepo, skills };
  _cache.set(cacheKey, result);
  return result;
}

/**
 * The REQUIRED_SKILLS that are nowhere on this computer: not in the user's library, the Central Skills folder or the
 * shipped kit. One the user switched off is on disk, so it is their choice and not reported.
 */
export function missingRequiredSkills(userId, { bundled = bundledSkillsRepo() } = {}) {
  const { skills } = listSkillLibrary(userId, { bundled });
  const have = new Set(skills.map((s) => s.id));
  const kits = [listSources().find((s) => s.id === BUILTIN_ID)?.location, bundled].filter(Boolean);
  return REQUIRED_SKILLS.filter((id) => !have.has(id) && !kits.some((kit) => existsSync(join(kit, id, 'SKILL.md'))));
}

// Max SKILL.md chars sent as followable instructions. Generous — a skill is a
// workflow, not a data dump — but bounded so a pathological file can't blow the
// prompt budget.
const MAX_SKILL_CHARS = 24_000;

// Ceiling for a caller that asks for more (the planning pipeline does —
// subagent-driven-development is ~32 KB upstream, and the default cap would
// cut it off partway through the task loop, leaving the model with the
// dispatch instructions but not the review ones). Still bounded: this is a
// cap on a caller's request, not a licence for an unbounded read.
const MAX_PIPELINE_SKILL_CHARS = 48_000;

// Resolve a library skill id ("<family>/<dir>") to its followable instructions
// by reading the SKILL.md from the LOCAL central repo. Returns
// { id, name, description, content, truncated } or null for an unknown id.
// `truncated` is true when the file was longer than the cap and `content` is
// only its head — a caller that must not act on half a workflow (the Loop's
// headless agent run) reports it instead of silently following the part.
//
// SECURITY: the id MUST be one listSkillLibrary() catalogs — we look the path
// up in the catalog and never read a client-supplied path. This is what lets
// the caller frame the content as TRUSTED, followable instructions: it comes
// from the user's own on-disk skills repo, not the wire, so a client can't
// smuggle arbitrary "follow me" text through this channel.
export function readSkillInstructions(id, userId, { maxChars = MAX_SKILL_CHARS, gate } = {}) {
  if (typeof id !== 'string' || !id) return null;
  const { skills } = listSkillLibrary(userId, { gate });
  const entry = skills.find((s) => s.id === id);
  if (!entry) return null;
  try {
    const raw = readFileSync(entry.path, 'utf8');
    const cap = Number.isFinite(maxChars) && maxChars > 0 ? Math.min(maxChars, MAX_PIPELINE_SKILL_CHARS) : MAX_SKILL_CHARS;
    // `description` rides along for the deferred-skill pointer card
    // (core/prompt-framing.mjs): a skill too heavy to inline is announced by
    // name + description + id, and the model pulls the body with load-skill.
    return {
      id: entry.id, name: entry.name, description: entry.description,
      content: raw.slice(0, cap), truncated: raw.length > cap,
    };
  } catch {
    return null;
  }
}

/**
 * readSkillInstructions for a headless Loop step. A skill written for a person at a chat (it asks, commits, runs a shell)
 * may hold a short LOOP.md beside its SKILL.md for this case; without one its SKILL.md is used. The frontmatter only
 * serves the catalog, so it is left out: the text is re-read on every call of the step.
 */
export function readLoopSkillInstructions(id, userId, opts = {}) {
  const skill = readSkillInstructions(id, userId, opts);
  if (!skill) return null;
  let { content, truncated } = skill;
  const entry = listSkillLibrary(userId, { gate: opts.gate }).skills.find((s) => s.id === id);
  try {
    // A plain file in the skill's own folder only, as for SKILL.md: a link could hand any readable file to the model.
    const loop = join(dirname(entry.path), 'LOOP.md');
    if (lstatSync(loop).isFile() && realpathSync(dirname(loop)) === realpathSync(dirname(entry.path))) {
      const raw = readFileSync(loop, 'utf8');
      const cap = Number.isFinite(opts.maxChars) && opts.maxChars > 0 ? Math.min(opts.maxChars, MAX_PIPELINE_SKILL_CHARS) : MAX_SKILL_CHARS;
      if (raw.trim() !== '') { content = raw.slice(0, cap); truncated = raw.length > cap; }
    }
  } catch { /* no Loop version */ }
  // The same closing line the catalog's frontmatter reader accepts.
  return { ...skill, content: content.replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n+|$)/, ''), truncated };
}

// Test hook — drop the cache so a test can point at a different repo via env.
export function _resetSkillLibraryCache() { _cache.clear(); _resetSkillScanCache(); } // callers reset after skill files change on disk
