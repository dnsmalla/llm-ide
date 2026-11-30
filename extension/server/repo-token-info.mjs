// Parsers for what a provider says about a personal access token: granted scopes and expiry.
// Pure functions only (no network), so the route can be tested with canned provider answers.

/**
 * Read GitHub's X-OAuth-Scopes header. Classic tokens always send it (possibly empty); fine-grained tokens never do,
 * and their permissions cannot be listed through the API, so the caller must not infer a scope list for them.
 *
 * @param {string | null} headerValue The raw header, or null when the header is absent.
 * @returns {{ kind: 'classic', scopes: string[] } | { kind: 'fine-grained' }}
 */
export function parseGithubScopes(headerValue) {
  if (typeof headerValue !== 'string') return { kind: 'fine-grained' };
  const scopes = headerValue.split(',').map((x) => x.trim()).filter(Boolean);
  return { kind: 'classic', scopes };
}

/**
 * Read GitHub's github-authentication-token-expiration header ("2026-12-31 23:59:59 UTC").
 *
 * @param {string | null} headerValue The raw header, or null when absent.
 * @returns {string | null} ISO timestamp, or null when the header is absent or unparseable.
 */
export function parseGithubExpiry(headerValue) {
  if (typeof headerValue !== 'string') return null;
  // Matched by an explicit pattern: V8's Date parser accepts many shapes, and an unexpected one should read as "no
  // expiry stated" rather than a wrong date. The offset is ±HHMM (no colon), and UTC is the same as +0000.
  const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) (UTC|[+-]\d{4})$/.exec(headerValue.trim());
  if (!match) return null;
  const offset = match[3] === 'UTC' ? '+0000' : match[3];
  const sign = offset[0] === '-' ? '-' : '+';
  const hours = Number(offset.slice(1, 3));
  const minutes = Number(offset.slice(3, 5));
  if (hours > 23 || minutes > 59) return null;
  return normalizeExpiry(`${match[1]}T${match[2]}${sign}${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`);
}

/**
 * Turn a provider expiry value into an ISO timestamp. GitLab sends a date only ("2026-06-30"), which is taken as
 * UTC midnight so the UI can show the calendar date it was set to.
 *
 * @param {unknown} value Any expiry string the provider sent.
 * @returns {string | null} ISO timestamp, or null when empty or not a valid date.
 */
export function normalizeExpiry(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const text = /^\d{4}-\d{2}-\d{2}$/.test(value.trim()) ? `${value.trim()}T00:00:00Z` : value.trim();
  const when = new Date(text);
  return Number.isNaN(when.getTime()) ? null : when.toISOString();
}

/**
 * Read GitLab's GET /api/v4/personal_access_tokens/self answer.
 *
 * @param {unknown} data The parsed JSON body.
 * @returns {{ scopes: string[], expiresAt: string | null } | null} null when the answer has no usable scope list,
 *   so the caller falls back silently (older instances do not have this endpoint).
 */
export function parseGitlabTokenInfo(data) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.scopes)) return null;
  const scopes = data.scopes.filter((x) => typeof x === 'string');
  return { scopes, expiresAt: normalizeExpiry(data.expires_at) };
}
