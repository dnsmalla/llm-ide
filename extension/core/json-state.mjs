// Shared read/write for the small per-user JSON state files (plugins, connectors, LLM sources, extensions).
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { writeFileAtomic } from './atomic-write.mjs';

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Lenient read: a missing, unreadable or non-object file is `{}` (the next write replaces it cleanly). */
export function readJsonObjectFile(path) {
  if (!existsSync(path)) return {};
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    return (data && typeof data === 'object') ? data : {};
  } catch {
    return {};
  }
}

/** Strict read of `{ version, users: {…} }`: a file that is unreadable or has the wrong shape is `corrupt` (callers fail closed). */
export function readUsersFile(path) {
  if (!existsSync(path)) return { corrupt: false, users: Object.create(null) };
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data) || !data.users || typeof data.users !== 'object' || Array.isArray(data.users)) {
      return { corrupt: true, users: Object.create(null) };
    }
    const users = Object.create(null);
    for (const [k, v] of Object.entries(data.users)) if (!UNSAFE_KEYS.has(k)) users[k] = v;
    return { corrupt: false, users };
  } catch {
    return { corrupt: true, users: Object.create(null) };
  }
}

/** Pretty JSON, atomically; `mode` (e.g. 0o600) applies to the new file. */
export function writeJsonFile(path, data, mode) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomic(path, JSON.stringify(data, null, 2), { mode, tmp: `${path}.tmp` });
}

/** The array under `data[key]` (non-object entries dropped); a missing, unreadable or wrong-shape file is []. */
export function readJsonListFile(path, key) {
  if (!existsSync(path)) return [];
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    return Array.isArray(data?.[key]) ? data[key].filter((s) => s && typeof s === 'object') : [];
  } catch { return []; }
}

/** Parsed JSON of a file, or null when it is missing or unparsable. */
export function readJsonOrNull(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}
