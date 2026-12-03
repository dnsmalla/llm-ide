// Prompt registry loader. One-shot prompts live in schema/prompts/<id>.md (format: schema/prompts/README.md).
// Loaded once and cached; a bad file throws here, at the agent module's import, not in the middle of a call.
// Core imports only Node built-ins.

import { readFileSync } from 'node:fs';

const ID_RE = /^[a-z0-9-]+$/;
const VAR_RE = /\{\{([A-Za-z0-9_]+)\}\}/g;
const FRONT_RE = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/;
const cache = new Map();

function parse(id, text) {
  const m = FRONT_RE.exec(text);
  if (!m) throw new Error(`prompt ${id}: missing front matter`);
  const meta = {};
  for (const line of m[1].split('\n')) {
    const kv = /^([a-z]+):\s*(.*)$/.exec(line);
    if (kv) meta[kv[1]] = kv[2].trim();
  }
  if (meta.id !== id) throw new Error(`prompt ${id}: front matter id is "${meta.id}"`);
  if (!/^[1-9]\d*$/.test(meta.version ?? '')) throw new Error(`prompt ${id}: version must be a positive integer`);
  // The body is everything after the closing line, minus the file's final newline.
  const body = m[2].endsWith('\n') ? m[2].slice(0, -1) : m[2];
  return { version: Number(meta.version), body };
}

/**
 * Load prompt `id`. `dir` (optional, a URL with a trailing slash) replaces schema/prompts/ for tests.
 * Returns a frozen `{ id, version, ref: 'id@version', render(vars) }`.
 */
export function loadPrompt(id, { dir } = {}) {
  if (typeof id !== 'string' || !ID_RE.test(id)) throw new Error(`prompt id "${id}" must match ${ID_RE}`);
  const key = `${dir ? dir.href : ''}|${id}`;
  if (cache.has(key)) return cache.get(key);
  const file = dir ? new URL(`${id}.md`, dir) : new URL(`../../schema/prompts/${id}.md`, import.meta.url);
  // CRLF (a checkout that ignored .gitattributes) reads as LF, so the prompt text never depends on it.
  const { version, body } = parse(id, readFileSync(file, 'utf8').replace(/\r\n/g, '\n'));
  const ref = `${id}@${version}`;
  const prompt = Object.freeze({
    id,
    version,
    ref,
    render(vars = {}) {
      const used = new Set();
      // One replace with a function: inserted text is never scanned for placeholders.
      const out = body.replace(VAR_RE, (_, name) => {
        if (!Object.hasOwn(vars, name)) throw new Error(`prompt ${ref}: no variable "${name}"`);
        used.add(name);
        return String(vars[name]);
      });
      for (const name of Object.keys(vars)) {
        if (!used.has(name)) throw new Error(`prompt ${ref}: unused variable "${name}"`);
      }
      return out;
    },
  });
  cache.set(key, prompt);
  return prompt;
}
