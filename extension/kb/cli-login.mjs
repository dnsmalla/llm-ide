// Which command-line logins the app itself created, per user. Only the host/provider name is stored, never a token.
// A logout runs only when this marker says the app did the login, so a `glab`/`gh` session the user signed in by hand
// is never removed. Stored in `user_flags` (one JSON row per user), so no migration is needed.
import { getDb, requireUser } from './db.mjs';

const FLAG = 'cli.login';

/**
 * @param {string} userId
 * @returns {{ glab?: string, gh?: string }} the logins this app created for the user (empty when none).
 */
export function getCliLoginMarker(userId) {
  requireUser(userId);
  const row = getDb().prepare("SELECT value FROM user_flags WHERE user_id = ? AND flag = ?").get(userId, FLAG);
  if (!row?.value) return {};
  try {
    const parsed = JSON.parse(row.value);
    const out = {};
    if (typeof parsed?.glab === 'string' && parsed.glab) out.glab = parsed.glab;
    if (typeof parsed?.gh === 'string' && parsed.gh) out.gh = parsed.gh;
    return out;
  } catch {
    return {};
  }
}

/**
 * Replaces the user's marker. An empty object deletes the row.
 * @param {string} userId
 * @param {{ glab?: string, gh?: string }} marker
 */
export function setCliLoginMarker(userId, marker) {
  requireUser(userId);
  const db = getDb();
  const clean = {};
  if (marker?.glab) clean.glab = String(marker.glab);
  if (marker?.gh) clean.gh = String(marker.gh);
  if (Object.keys(clean).length === 0) {
    db.prepare("DELETE FROM user_flags WHERE user_id = ? AND flag = ?").run(userId, FLAG);
    return;
  }
  db.prepare(`
    INSERT INTO user_flags (user_id, flag, value) VALUES (?, ?, ?)
    ON CONFLICT(user_id, flag) DO UPDATE SET value = excluded.value, set_at = datetime('now')
  `).run(userId, FLAG, JSON.stringify(clean));
}

/** Real accounts on this core (the synthetic `legacy` user is not one). Two or more share the core's one CLI login. */
export function countAccounts() {
  return getDb().prepare("SELECT COUNT(*) AS n FROM users WHERE id != 'legacy'").get().n;
}

const TOKEN_HOST_FLAG = 'cli.gitlab-token-host';

/**
 * The GitLab host the saved `gitlab.token` belongs to, recorded when the token is saved. The Settings "Set up glab"
 * button signs glab in for THIS host only, never for a host a later request names (it would carry the vault token there).
 * @param {string} userId
 * @returns {string | null}
 */
export function getGitlabTokenHost(userId) {
  requireUser(userId);
  const row = getDb().prepare('SELECT value FROM user_flags WHERE user_id = ? AND flag = ?').get(userId, TOKEN_HOST_FLAG);
  return typeof row?.value === 'string' && row.value ? row.value : null;
}

/** Records (or with null, forgets) the host of the saved GitLab token. */
export function setGitlabTokenHost(userId, host) {
  requireUser(userId);
  const db = getDb();
  if (!host) { db.prepare('DELETE FROM user_flags WHERE user_id = ? AND flag = ?').run(userId, TOKEN_HOST_FLAG); return; }
  db.prepare(`
    INSERT INTO user_flags (user_id, flag, value) VALUES (?, ?, ?)
    ON CONFLICT(user_id, flag) DO UPDATE SET value = excluded.value, set_at = datetime('now')
  `).run(userId, TOKEN_HOST_FLAG, String(host));
}
