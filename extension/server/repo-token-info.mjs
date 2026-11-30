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
  const normalized = headerValue.replace(' UTC', 'Z').replace(' ', 'T');
  return normalizeExpiry(normalized);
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
