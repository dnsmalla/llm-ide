// Tiny pure helpers that several modules used to define for themselves.
import { createHash } from 'node:crypto';

export const nowIso = () => new Date().toISOString();

export const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Non-empty string cut to `n` chars, else null. */
export const clampStr = (v, n) => (typeof v === 'string' && v ? v.slice(0, n) : null);

/** Clamp to [0, 1]; a non-finite value is 0. */
export function clamp01(n) {
  if (!Number.isFinite(n)) return 0;
  if (n < 0) return 0;
  if (n > 1) return 1;
  return n;
}

export const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');

export const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export const SLUG_RE = /^[a-z][a-z0-9-]{1,40}$/;

/**
 * A lowercase id from a free-form name, unique within `existing` (a Set), at most 40 chars and always SLUG_RE-valid.
 * The base is cut to 40 before the collision suffix, and the suffix case re-cuts the base so the id never overflows.
 */
export function slugifyId(name, existing, fallbackPrefix) {
  let base = String(name || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!/^[a-z]/.test(base)) base = `s-${base}`;
  base = base.slice(0, 40);
  if (!SLUG_RE.test(base)) base = `${fallbackPrefix}-${Date.now().toString(36)}`;
  let id = base, i = 2;
  while (existing.has(id)) {
    const suffix = `-${i++}`;
    id = `${base.slice(0, 40 - suffix.length)}${suffix}`;
  }
  if (!SLUG_RE.test(id)) id = `${fallbackPrefix}-${Date.now().toString(36)}`;
  return id;
}
