// In-memory single-use pairing codes for the Chrome extension (POST /auth/pair-code, POST /auth/pair). A code is 8
// characters from an unambiguous alphabet (shown XXXX-XXXX), lives 10 minutes, is burned on first use and at most one
// is live per user (a new one replaces the old). Never persisted, never logged: a restart drops every code.
import { randomBytes } from 'node:crypto';

export const PAIR_CODE_TTL_MS = 10 * 60_000;
// 32 symbols (no I, O, 0, 1): 5 bits each, so a masked random byte is unbiased.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** Map of normalized code -> { userId, expiresAt }. */
const codes = new Map();
let clock = () => Date.now();

/** Test hook: replace the clock (null restores Date.now). */
export function _setPairCodeClockForTests(fn) {
  clock = typeof fn === 'function' ? fn : () => Date.now();
}

/** Test hook: drop every code. */
export function _resetPairCodesForTests() {
  codes.clear();
}

/** Upper-case and strip spaces and dashes; anything that is not 8 alphabet characters yields ''. */
export function normalizePairCode(raw) {
  const s = String(raw ?? '').toUpperCase().replace(/[\s-]/g, '');
  return s.length === 8 && [...s].every((c) => ALPHABET.includes(c)) ? s : '';
}

/** Issue a code for `userId`, replacing the user's live one. @returns {{ code: string, expiresAt: string }} */
export function issuePairCode(userId) {
  const now = clock();
  for (const [code, e] of codes) if (e.expiresAt <= now || e.userId === userId) codes.delete(code);
  const raw = randomBytes(8);
  const code = Array.from(raw, (b) => ALPHABET[b & 31]).join('');
  const expiresAt = now + PAIR_CODE_TTL_MS;
  codes.set(code, { userId, expiresAt });
  return { code: `${code.slice(0, 4)}-${code.slice(4)}`, expiresAt: new Date(expiresAt).toISOString() };
}

/** Burn a code. @returns {string | null} the user id, or null for a wrong, used or expired code. */
export function redeemPairCode(raw) {
  const code = normalizePairCode(raw);
  const e = code ? codes.get(code) : undefined;
  if (!e) return null;
  codes.delete(code);
  return e.expiresAt > clock() ? e.userId : null;
}
