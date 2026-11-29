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
