// User identity: registration, password verification, refresh-token
// rotation.  Wraps better-sqlite3 directly because we need transaction
// support and the prepared statements cache.

import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../core/config.mjs';
import { busHostProof } from '../core/host-approval.mjs';
import { TEAM_YAML_FILENAME, isTeamYamlSafeEmail } from '../kb/team-yaml.mjs';
import { isCloneRedeemServerMode } from './clone-redeem-key.mjs';
import { hashRefreshToken, newRefreshToken, signAccessToken } from './jwt.mjs';
import { AppError, errAuth, errConflict, errForbidden, errValidation, errNotFound } from '../core/errors.mjs';
import { sha256Hex } from '../core/values.mjs';
import { migrateLegacySecrets } from './vault.mjs';
import { ensureMember, ownerCount } from '../kb/members.mjs';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD = 10;
const MAX_PASSWORD = 200;
const MAX_NAME = 80;

// Validate bcrypt cost at module load time so a misconfigured value
// (e.g. cost=1, which allows fast cracking) fails loudly on startup.
const MIN_BCRYPT_COST = 10;
const MAX_BCRYPT_COST = 14;
if (!Number.isInteger(config.bcryptCost) ||
    config.bcryptCost < MIN_BCRYPT_COST ||
    config.bcryptCost > MAX_BCRYPT_COST) {
  throw new Error(
    `Invalid bcryptCost ${JSON.stringify(config.bcryptCost)}: ` +
    `must be an integer between ${MIN_BCRYPT_COST} and ${MAX_BCRYPT_COST}`,
  );
}

// A REAL bcrypt hash (computed at the configured cost) used as the
// comparison target when the user row is missing. It must be a
// well-formed hash: bcrypt.compareSync throws on a malformed string and
// returns early, which would defeat the whole point of comparing against
// a dummy — the fast-path error would leak (via timing) that the account
// does not exist. Hashing a random secret guarantees it never matches a
// real password while keeping the compare cost identical to the real one.
// replaced_by marker for a retry successor revoked unused; matches no token id.
const KILLED_SUCCESSOR = 'killed-successor';

const DUMMY_PASSWORD_HASH = bcrypt.hashSync(
  crypto.randomBytes(32).toString('hex'),
  config.bcryptCost,
);

function userId() {
  return crypto.randomBytes(8).toString('hex');
}

function refreshId() {
  return crypto.randomBytes(8).toString('hex');
}

function normalizeEmail(raw) {
  return String(raw || '').trim().toLowerCase();
}

function validatePassword(pw) {
  if (typeof pw !== 'string') throw errValidation('Password must be a string');
  if (pw.length < MIN_PASSWORD) throw errValidation(`Password must be at least ${MIN_PASSWORD} characters`);
  if (pw.length > MAX_PASSWORD) throw errValidation(`Password too long`);
  // bcrypt silently hashes only the first 72 BYTES, so a longer password would match its own prefix.
  // Checked here (new passwords only), not at login, so existing accounts can still sign in.
  if (Buffer.byteLength(pw, 'utf8') > 72) throw errValidation('Password is too long (72 bytes at most)');
}

function validateEmail(email) {
  const e = normalizeEmail(email);
  if (!EMAIL_RE.test(e)) throw errValidation('Invalid email');
  return e;
}

/**
 * The grant a registration without an invite gets (ADR 0021): the first real account owns the install;
 * later ones get the solo defaults, or the hub defaults (read_only, 20 USD/month) when LLMIDE_HUB=1.
 */
function defaultGrant(db) {
  if (ownerCount(db) === 0) return { teamRole: 'owner', maxMode: 'execute', usdCapMonth: 0 };
  return config.hub
    ? { teamRole: 'member', maxMode: 'read_only', usdCapMonth: 20 }
    : { teamRole: 'member', maxMode: 'execute', usdCapMonth: 0 };
}

/**
 * Whether a registration WITHOUT an invite is accepted right now. This is the one place that answers it:
 * `registerUser` enforces it and `auth-routes` reports it on `/auth/well-known` and in the closed-invite
 * answer, so the sign-in screen never offers a sign-up the server would refuse.
 *
 * Single-owner mode (`LLMIDE_REGISTRATION_SINGLE_OWNER`, a server core owned by one person) closes it once an
 * owner exists. "Owner" is the same definition the bootstrap rule and `defaultGrant` use: a `members` row with
 * `team_role = 'owner'` (`ownerCount`). Invites are not affected by this function; callers accept an invite
 * separately.
 *
 * @param db An open database handle.
 * @returns {boolean} True when a no-invite registration would be accepted.
 */
export function selfRegistrationOpen(db) {
  if (!config.registrationOpen) return false;
  // Short-circuit keeps the flag-off path free of any query: behaviour is unchanged when the flag is unset.
  return !(config.registrationSingleOwner && ownerCount(db) > 0);
}

// `invite` is a plaintext invite token: its presence lets a registration through while registration is
// closed (ADR 0021). The route validates and burns it in the same transaction, so a bad token rolls the
// account back — this function never trusts it for anything else.
export function registerUser(db, { email, password, displayName, invite = null, grant = null, bootstrap = null }) {
  // P2.6: a one-time bootstrap token opens exactly one registration while no real account exists.
  const bootstrapOk = typeof bootstrap === 'string' && bootstrap.length > 0
    && typeof config.bootstrapToken === 'string' && config.bootstrapToken.length > 0
    && bootstrap === config.bootstrapToken
    && ownerCount(db) === 0;
  if (!selfRegistrationOpen(db) && !invite && !bootstrapOk) throw errForbidden('Registration is disabled');
  const e = validateEmail(email);
  // An address team.yaml cannot hold would make every later boot fail, so only new accounts are refused.
  if (!isTeamYamlSafeEmail(e)) throw errValidation('Invalid email');
  validatePassword(password);
  const name = String(displayName || '').trim().slice(0, MAX_NAME) || e.split('@')[0];

  const exists = db.prepare('SELECT id FROM users WHERE email = ?').get(e);
  if (exists) throw errConflict('Email is already registered');

  const hash = bcrypt.hashSync(password, config.bcryptCost);
  const id = userId();

  // Promote the very first registered user to admin so a fresh deploy
  // is bootstrappable without manual SQL.  We do the count-and-insert
  // inside a transaction so two concurrent registrations can't both
  // see "0 existing users" and both become admin.  better-sqlite3
  // serializes writers, so the transaction acts as a critical section.
  db.transaction(() => {
    const userCount = db.prepare(
      "SELECT COUNT(*) AS n FROM users WHERE id != 'legacy'",
    ).get().n;
    const role = userCount === 0 ? 'admin' : 'user';
    db.prepare(`
      INSERT INTO users (id, email, display_name, password_hash, role)
      VALUES (?, ?, ?, ?, ?)
    `).run(id, e, name, hash, role);
    // ADR 0021 / plan H1.2: every account gets its authority row in the same transaction, so no code
    // path can create an account the route policy would have to guess about.
    ensureMember(db, id, grant ?? defaultGrant(db));
    return role;
  })();

  return findUserById(db, id);
}

export function findUserById(db, id) {
  const row = db.prepare(
    'SELECT id, email, display_name, role, status, created_at, last_login_at FROM users WHERE id = ?',
  ).get(String(id));
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    status: row.status,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
  };
}

function findUserByEmail(db, email) {
  const row = db.prepare(
    'SELECT * FROM users WHERE email = ? AND status = \'active\'',
  ).get(normalizeEmail(email));
  return row || null;
}

export function login(db, { email, password, userAgent }) {
  // We always bcrypt.compare even if the user doesn't exist, against
  // a known invalid hash, so the response time doesn't reveal whether
  // an email is registered.  The pseudo-hash is the same legacy-user
  // sentinel that's deliberately impossible to match.
  const row = findUserByEmail(db, email);
  const hash = row?.password_hash || DUMMY_PASSWORD_HASH;
  const ok = bcrypt.compareSync(String(password || ''), hash);
  if (!row || !ok) throw errAuth('Invalid credentials');
  if (row.status !== 'active') throw errForbidden('Account disabled');

  return issueSession(db, row, userAgent);
}

/** The session body `/auth/login` answers (also host-session and pair): stamps last login, issues the token pair. */
function issueSession(db, row, userAgent) {
  db.prepare("UPDATE users SET last_login_at = datetime('now') WHERE id = ?").run(row.id);

  // Best-effort legacy-vault migration: re-encrypt any pre-AAD secrets
  // at login so they gain the stronger AAD binding. Never blocks login.
  try { migrateLegacySecrets(db, row.id); } catch { /* non-fatal */ }

  const access = signAccessToken({ userId: row.id, role: row.role });
  const refresh = newRefreshToken();
  storeRefreshToken(db, row.id, refresh, userAgent);

  return {
    user: findUserById(db, row.id),
    accessToken: access,
    refreshToken: refresh,
    accessTokenTTLSec: config.accessTokenTTLSec,
  };
}

/** Session for an active user id (pair code redeem). Throws 401 when the account is gone or disabled. */
export function sessionForUserId(db, id, { userAgent } = {}) {
  const row = db.prepare("SELECT * FROM users WHERE id = ? AND status = 'active'").get(String(id));
  if (!row) throw errAuth('Invalid credentials');
  return issueSession(db, row, userAgent);
}

/** The owner a host session signs in: the oldest active user with members.team_role = 'owner', never `legacy`. */
export function ownerForHostSession(db) {
  return db.prepare(`
    SELECT u.* FROM users u JOIN members m ON m.user_id = u.id
    WHERE m.team_role = 'owner' AND u.status = 'active' AND u.id != 'legacy'
    ORDER BY u.created_at, u.rowid LIMIT 1
  `).get() ?? null;
}

/** The one owner a fresh install gets (random unusable password, first-account grant). Call only when no real user exists. */
export function createLocalOwner(db) {
  const id = userId();
  const hash = bcrypt.hashSync(crypto.randomBytes(32).toString('hex'), config.bcryptCost);
  db.prepare("INSERT INTO users (id, email, display_name, password_hash, role) VALUES (?, 'owner@llm-ide.local', 'Owner', ?, 'admin')").run(id, hash);
  ensureMember(db, id, { teamRole: 'owner', maxMode: 'execute', usdCapMonth: 0 });
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id);
}

/**
 * Create the local owner before the core starts listening, when the app (or the SSH user) started this core.
 *
 * Without this, a fresh install's owner is created by the first `/auth/host-session` call. Until the desktop makes
 * that call, a local process could take the open `/auth/register` slot and become the owner the app later signs in
 * as (ADR 0023). Creating the owner at boot closes single-owner registration from the first connection.
 *
 * Creates the owner only when all hold: this is not a hub; the core was started by the app (the bus host proof is
 * configured) or as an SSH server core; no real account exists yet; and no `team.yaml` exists. The file check is
 * there because a file that names accounts means the install was used before. Creating an owner the file does not
 * list would make the next boot's apply demote that account, or refuse the boot for lack of an owner.
 *
 * @param db An open database handle, migrations applied.
 * @param options.hub Whether this core runs in hub mode (never creates an owner).
 * @param options.host The address the core binds.
 * @param options.dataDir The data directory holding `team.yaml`.
 * @param options.env Environment to read the proof and SSH flag from (defaults to process.env).
 * @returns {{ created: boolean, reason: string }} Why the owner was or was not created.
 */
export function ensureLocalOwnerAtBoot(db, { hub, host, dataDir, env = process.env }) {
  if (hub) return { created: false, reason: 'hub' };
  const appStarted = Boolean(busHostProof(env)) || isCloneRedeemServerMode({ env, hub, host });
  if (!appStarted) return { created: false, reason: 'not_app_started' };
  if (dataDir && fs.existsSync(path.join(dataDir, TEAM_YAML_FILENAME))) {
    return { created: false, reason: 'team_file_present' };
  }
  // Count and insert in one transaction, as hostSession does: a concurrent registration cannot slip in between.
  return db.transaction(() => {
    const realUsers = db.prepare("SELECT COUNT(*) AS n FROM users WHERE id != 'legacy'").get().n;
    if (realUsers > 0) return { created: false, reason: 'users_exist' };
    createLocalOwner(db);
    return { created: true, reason: 'created' };
  })();
}

/**
 * Session for the local owner (POST /auth/host-session, after the route proved the caller is the app or the SSH user).
 * One transaction picks or creates the owner, so two concurrent calls on a fresh install still make one owner.
 * Real users but no owner: 409 NO_OWNER.
 */
export function hostSession(db, { userAgent } = {}) {
  const row = db.transaction(() => {
    const owner = ownerForHostSession(db);
    if (owner) return owner;
    if (db.prepare("SELECT COUNT(*) AS n FROM users WHERE id != 'legacy'").get().n > 0) {
      throw new AppError('NO_OWNER', 'No owner account exists; sign in with an email and password', { status: 409 });
    }
    return createLocalOwner(db);
  })();
  return issueSession(db, row, userAgent);
}

function storeRefreshToken(db, userId, token, userAgent, id = refreshId()) {
  const expiresAt = new Date(Date.now() + config.refreshTokenTTLSec * 1000).toISOString();
  db.prepare(`
    INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at, user_agent)
    VALUES (?, ?, ?, ?, ?)
  `).run(id, String(userId), hashRefreshToken(token), expiresAt, userAgent || null);
  return id;
}

// How long after a rotation the OLD token may still be presented as a retry.
// A client whose /auth/refresh response was lost (request timeout, Mac sleep
// mid-request, server event loop blocked) keeps the old token and presents it
// again on its next attempt. Without this window that retry looked exactly
// like theft and logged the user out on every device. The window is measured
// from the ORIGINAL rotation (revoked_at is never moved forward), so a
// stolen old token cannot keep itself alive by being replayed.
export const REFRESH_RETRY_GRACE_SEC = 60;

// Mint a fresh token in place of `row`. Runs inside the caller's transaction.
// Returns the raw token, or null when the presentation must be treated as
// theft.
function rotateRefreshToken(db, row, userAgent) {
  const freshId = refreshId();
  const fresh = newRefreshToken();
  // The revoke UPDATE is guarded by `revoked_at IS NULL` so it is the atomic
  // arbiter: exactly one presentation of a live token rotates it normally.
  const res = db.prepare(
    `UPDATE refresh_tokens SET revoked_at = datetime('now'), replaced_by = ?
     WHERE id = ? AND revoked_at IS NULL`,
  ).run(freshId, row.id);
  if (res.changes === 1) {
    storeRefreshToken(db, row.user_id, fresh, userAgent, freshId);
    return fresh;
  }
  // Already rotated. A retry is allowed only when (a) this row was revoked BY
  // ROTATION (replaced_by set; logout/logoutAll leave it NULL), (b) within the
  // grace window, (c) the account is active, and (d) the successor has never
  // been used — i.e. it is still live. If the successor was used, two parties
  // hold this token family: theft.
  const prior = db.prepare(`
    SELECT replaced_by,
           revoked_at >= datetime('now', ?) AS in_window
    FROM refresh_tokens WHERE id = ?
  `).get(`-${REFRESH_RETRY_GRACE_SEC} seconds`, row.id);
  if (!prior?.replaced_by || !prior.in_window || row.status !== 'active') return null;
  const successorId = prior.replaced_by;
  // Revoke the unused successor. Its replaced_by is KILLED_SUCCESSOR, a sentinel that matches no
  // row: a killed successor is NOT retry-eligible (the retry's kill UPDATE
  // finds nothing), so two holders cannot ping-pong the window forever, and
  // the next presentation of it is theft → logoutAll (while NULL means an
  // explicit logout, which refreshSession answers with a plain 401).
  const killed = db.prepare(
    `UPDATE refresh_tokens SET revoked_at = datetime('now'), replaced_by = ?
     WHERE id = ? AND user_id = ? AND revoked_at IS NULL`,
  ).run(KILLED_SUCCESSOR, successorId, row.user_id);
  if (killed.changes !== 1) return null; // successor already used/revoked
  storeRefreshToken(db, row.user_id, fresh, userAgent, freshId);
  // Only the originally presented row is re-pointed; its window still counts
  // from its first rotation (revoked_at is untouched).
  db.prepare('UPDATE refresh_tokens SET replaced_by = ? WHERE id = ? AND user_id = ?')
    .run(freshId, row.id, row.user_id);
  // "Successor unused" cannot tell a lost response from one delivered to an
  // attacker who refreshed first. Kill every access token minted before now —
  // including any issued with that successor — so a stolen response yields
  // nothing. The caller signs the new access token AFTER this, and
  // authenticate() rejects only `iat < cutoff`, so a same-second token
  // survives. Other devices just refresh. MAX() never moves the cutoff back.
  db.prepare('UPDATE users SET tokens_valid_after = MAX(COALESCE(tokens_valid_after, 0), ?) WHERE id = ?')
    .run(Math.floor(Date.now() / 1000), String(row.user_id));
  return fresh;
}

export function refreshSession(db, { refreshToken, userAgent }) {
  if (typeof refreshToken !== 'string' || !refreshToken) throw errAuth('Missing refresh token');
  const tokenHash = hashRefreshToken(refreshToken);
  const row = db.prepare(`
    SELECT rt.id, rt.user_id, rt.expires_at, rt.revoked_at, u.role, u.status
    FROM refresh_tokens rt JOIN users u ON u.id = rt.user_id
    WHERE rt.token_hash = ?
  `).get(tokenHash);

  if (!row) throw errAuth('Invalid refresh token');
  if (!row.revoked_at) {
    if (new Date(row.expires_at) < new Date()) throw errAuth('Refresh token expired');
    if (row.status !== 'active') throw errForbidden('Account disabled');
  }

  // Rotate: revoke the presented token and mint a fresh one, so a refresh
  // leak only works once. Presenting an already-rotated token is a retry if
  // it falls inside the grace window with an unused successor (see
  // rotateRefreshToken); otherwise it is a strong theft signal — the
  // legitimate client already exchanged it — so every session for the user
  // is revoked and the request rejected.
  const newToken = db.transaction(() => rotateRefreshToken(db, row, userAgent))();
  if (newToken === null) {
    // A row revoked by explicit logout has replaced_by NULL: a plain 401, not
    // theft — don't sign out the user's other devices. A rotated row
    // (replaced_by = successor id) or a killed retry successor
    // (replaced_by = KILLED_SUCCESSOR) is a token-family reuse → logoutAll.
    const fam = db.prepare('SELECT replaced_by FROM refresh_tokens WHERE id = ?').get(row.id);
    const loggedOut = row.revoked_at && !fam?.replaced_by;
    if (!loggedOut) {
      try { logoutAll(db, row.user_id); } catch { /* never block the 401 */ }
    }
    throw errAuth('Refresh token revoked');
  }
  const access = signAccessToken({ userId: row.user_id, role: row.role });
  return {
    // `user` is part of the session contract: the Mac app decodes this
    // response with the same required-`user` shape as /auth/login. Omitting
    // it made every refresh fail decoding client-side AFTER rotation had
    // committed, so the client replayed the old token and the reuse
    // heuristic revoked the whole session family (silent logout).
    user: findUserById(db, row.user_id),
    accessToken: access,
    refreshToken: newToken,
    accessTokenTTLSec: config.accessTokenTTLSec,
  };
}

export function logout(db, refreshToken) {
  if (typeof refreshToken !== 'string' || !refreshToken) return;
  const h = hashRefreshToken(refreshToken);
  db.prepare(
    `UPDATE refresh_tokens SET revoked_at = datetime('now') WHERE token_hash = ? AND revoked_at IS NULL`
  ).run(h);
}

export function logoutAll(db, userId) {
  db.prepare(
    `UPDATE refresh_tokens SET revoked_at = datetime('now') WHERE user_id = ? AND revoked_at IS NULL`
  ).run(String(userId));
  // Also invalidate outstanding ACCESS tokens: set the per-user cutoff to now
  // so authenticate() rejects any token issued before this point. Without
  // this, a revoked session's bearer token keeps working until its TTL.
  db.prepare('UPDATE users SET tokens_valid_after = ? WHERE id = ?')
    .run(Math.floor(Date.now() / 1000), String(userId));
}

// Sweep expired and revoked refresh token rows. A just-rotated row is kept
// for the retry grace window so a lost-response retry still finds it.  Call at startup and
// periodically (e.g. daily) to prevent unbounded table growth.
export function purgeExpiredRefreshTokens(db) {
  const info = db.prepare(
    `DELETE FROM refresh_tokens WHERE expires_at < datetime('now')
       OR (revoked_at IS NOT NULL AND revoked_at < datetime('now', ?))`
  ).run(`-${REFRESH_RETRY_GRACE_SEC} seconds`);
  return info.changes;
}

export function changePassword(db, userId, { currentPassword, newPassword }) {
  validatePassword(newPassword);
  const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(String(userId));
  if (!row) throw errNotFound('User');
  if (!bcrypt.compareSync(String(currentPassword || ''), row.password_hash)) {
    throw errAuth('Current password is incorrect');
  }
  const hash = bcrypt.hashSync(newPassword, config.bcryptCost);
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, String(userId));
  // Defensive: rotate every active session on password change.
  logoutAll(db, userId);
}

// ---------------------------------------------------------------------------
// Password reset flow
// ---------------------------------------------------------------------------
//
// This is a local-first / self-hosted app — there is no built-in email
// delivery.  The flow stores a time-limited single-use token in the DB and
// exposes it in two ways:
//
//   - In development  (NODE_ENV != 'production'):
//       The raw token is returned in the API response body.
//       Useful for local testing without any external dependencies.
//
//   - In production   (NODE_ENV === 'production'):
//       The raw token is written to the server's structured log at WARN
//       level with the prefix `password_reset_token` and the user's
//       email.  An operator reads the log and delivers the token OOB
//       (email, Slack DM, etc.).  The response body only says "check
//       server logs".
//
// To add real email delivery later, replace the log-and-return block
// below with a call to your preferred SMTP / SES / SendGrid helper.

const RESET_TTL_SEC  = 60 * 60;   // 1 hour
const RESET_TOKEN_BYTES = 32;      // 256 bits of entropy

function hashResetToken(raw) {
  return sha256Hex(raw);
}

function resetId() {
  return crypto.randomBytes(8).toString('hex');
}

/**
 * Generate a password-reset token for `email`.  Returns an object:
 *   { token, email, expiresAt }   — token is the raw value to deliver OOB
 *
 * Throws errValidation for bad email, errNotFound for unknown account.
 * A timing-safe path ensures unknown emails take the same time as known
 * ones (bcrypt-equivalent: we always hash the throwaway token).
 */
export function createPasswordResetToken(db, { email }) {
  const e = validateEmail(email);
  const user = db.prepare(
    "SELECT id, status FROM users WHERE email = ? AND id != 'legacy'",
  ).get(e);

  // Always mint and hash a token — same wall-clock cost whether the
  // user exists or not, so timing doesn't reveal registered emails.
  const raw = crypto.randomBytes(RESET_TOKEN_BYTES).toString('base64url');
  hashResetToken(raw); // ensure same crypto path even when we discard it

  if (!user) {
    // Return a fake-success so enumeration isn't possible. Callers
    // MUST NOT distinguish this from a real success.
    // Equalize DB ops with the known-user path: a known user triggers
    // a DELETE + INSERT below; a dummy SELECT 1 approximates that cost
    // so timing doesn't reveal whether the email is registered.
    db.prepare('SELECT 1').get();
    return { email: e, expiresAt: new Date(Date.now() + RESET_TTL_SEC * 1000).toISOString() };
  }
  if (user.status !== 'active') {
    db.prepare('SELECT 1').get();
    return { email: e, expiresAt: new Date(Date.now() + RESET_TTL_SEC * 1000).toISOString() };
  }

  const expiresAt = new Date(Date.now() + RESET_TTL_SEC * 1000).toISOString();
  // Revoke any previous un-used reset tokens for this user — one
  // outstanding token at a time prevents token accumulation.
  db.prepare(
    "DELETE FROM password_reset_tokens WHERE user_id = ? AND used_at IS NULL",
  ).run(user.id);
  db.prepare(
    "INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)",
  ).run(resetId(), user.id, hashResetToken(raw), expiresAt);

  return { token: raw, email: e, expiresAt };
}

/**
 * Consume a reset token and apply the new password.  Single-use —
 * marks the token `used_at` immediately so replayed requests fail.
 * Throws on invalid / expired / already-used tokens.
 */
export function consumePasswordResetToken(db, { token, newPassword }) {
  if (typeof token !== 'string' || !token) throw errValidation('token is required');
  // A real reset token is always >= 32 chars. A shorter one can never match a
  // stored hash, so treat it as invalid (not a distinct validation error) —
  // this avoids leaking token-format details and matches the not-found path.
  if (token.length < 32) throw errAuth('Invalid or expired reset token');
  validatePassword(newPassword);

  const h = hashResetToken(token);
  const row = db.prepare(
    "SELECT id, user_id, expires_at, used_at FROM password_reset_tokens WHERE token_hash = ?",
  ).get(h);

  if (!row)                                    throw errAuth('Invalid or expired reset token');
  if (row.used_at)                             throw errAuth('Reset token has already been used');
  if (new Date(row.expires_at) < new Date())   throw errAuth('Reset token has expired');

  const newHash = bcrypt.hashSync(newPassword, config.bcryptCost);
  db.transaction(() => {
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(newHash, row.user_id);
    db.prepare(
      "UPDATE password_reset_tokens SET used_at = datetime('now') WHERE id = ?",
    ).run(row.id);
    // Revoke every active session — any stolen session is invalidated.
    db.prepare(
      "UPDATE refresh_tokens SET revoked_at = datetime('now') WHERE user_id = ? AND revoked_at IS NULL",
    ).run(row.user_id);
    // Also invalidate outstanding ACCESS tokens (see logoutAll): a stolen
    // bearer token must not survive a password reset until its TTL.
    db.prepare('UPDATE users SET tokens_valid_after = ? WHERE id = ?')
      .run(Math.floor(Date.now() / 1000), String(row.user_id));
  })();
}

/**
 * Purge expired reset tokens.  Call alongside the refresh-token GC.
 */
export function purgeExpiredResetTokens(db) {
  const info = db.prepare(
    "DELETE FROM password_reset_tokens WHERE expires_at < datetime('now') OR used_at IS NOT NULL",
  ).run();
  return info.changes;
}

/**
 * Constant-time password verification used by re-auth confirmation
 * steps (account delete, dangerous settings changes). Always compares
 * against a dummy hash when the user is gone so timing doesn't leak
 * row existence. Returns boolean; callers shape the error envelope.
 */
export async function verifyPassword(db, userId, password) {
  const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(String(userId));
  const hash = row?.password_hash || DUMMY_PASSWORD_HASH;
  try {
    return bcrypt.compareSync(String(password || ''), hash);
  } catch {
    return false;
  }
}
