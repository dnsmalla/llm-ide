import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const MANIFEST_RELS = ['.claude-plugin/plugin.json', 'plugin.json'];

// Manifest fields that name no code: display text, and the version stamp the app writes (plugins/claude-adapter.mjs).
const DISPLAY_FIELDS = ['version', 'description', 'author', 'homepage', 'repository', 'license', 'keywords', 'llmideSourceVersion'];

// shortcut: Markdown under skills/, commands/ and agents/ is not hashed, so a trusted hook that runs such a file is not re-asked when it changes; hash it too if a hook is ever found doing that.
// Prompt text, not code: a plugin's skills, commands and agents are Markdown the model reads.
const PROMPT_MARKDOWN = /^(skills|commands|agents)\/.+\.md$/;

// Manifests are not walked as files: hashManifests() hashes them as a whole, minus display fields.
function isHashedFile(rel) {
  return !PROMPT_MARKDOWN.test(rel) && !MANIFEST_RELS.includes(rel);
}

// WHY: a config (.mcp.json, hooks.json) can run ANY file in the plugin, and the update path
// swaps the copy wholesale, so the old exec-bit/extension allowlist let a new server/main.js
// inherit the user's consent. Hashing every regular file closes that. Installed plugins keep
// their trust until their next real change: beginTrustCheck() recomputes the "before" hash of
// the old copy with this same algorithm at update time.
function walk(root, rel, out) {
  let entries;
  try { entries = readdirSync(join(root, rel), { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) continue; // same policy as the loader: never follow links
    if (entry.isDirectory()) {
      // Only the plugin root's .git is VCS metadata; a vendored repo's files can still run.
      if (rel === '' && entry.name === '.git') continue;
      walk(root, childRel, out);
      continue;
    }
    // Finder writes .DS_Store when a folder is opened; it is never code and must not reset trust.
    if (entry.isFile() && entry.name !== '.DS_Store' && isHashedFile(childRel)) out.push(childRel);
  }
}

/** JSON with object keys sorted, so key order alone never changes the hash. */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * Hash each manifest as a whole, minus display fields. WHY whole: any other field can name
 * code (main, entry points, future keys), so an unknown field must move the hash. A manifest
 * that is not a JSON object is hashed as raw bytes.
 */
function hashManifests(dir, hash) {
  for (const rel of MANIFEST_RELS) {
    let raw;
    try { raw = readFileSync(join(dir, rel)); } catch { continue; }
    hash.update(`manifest:${rel}\0`);
    let manifest;
    try { manifest = JSON.parse(raw.toString('utf8')); } catch { manifest = null; }
    if (manifest && typeof manifest === 'object' && !Array.isArray(manifest)) {
      const rest = { ...manifest };
      for (const key of DISPLAY_FIELDS) delete rest[key];
      hash.update(canonicalJson(rest));
    } else {
      hash.update(raw);
    }
    hash.update('\0');
  }
}

/**
 * Hash every regular file of a plugin (except the root `.git/`, `.DS_Store`, and
 * skill/command/agent Markdown), plus its manifests minus display fields. Used to
 * decide when hook/MCP trust must be reset after an update.
 * @param {string} dir - Plugin directory
 * @returns {string} hex sha256 (hash of the empty list when nothing matches)
 */
export function hashExecutables(dir) {
  const files = [];
  walk(dir, '', files);
  files.sort();
  const hash = createHash('sha256');
  for (const rel of files) {
    hash.update(rel);
    hash.update('\0');
    hash.update(readFileSync(join(dir, rel)));
    hash.update('\0');
  }
  hashManifests(dir, hash);
  return hash.digest('hex');
}
