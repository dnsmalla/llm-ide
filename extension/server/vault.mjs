// Per-user encrypted credential vault.
//
// Threat model: an attacker who reads our SQLite file (operator with
// shell access, backup leak, supply-chain compromise) must NOT be
// able to recover plaintext credentials.  They must additionally
// possess the master `LLMIDE_VAULT_KEY` env var.  The user_id is
// mixed into key derivation so a leak of one user's data doesn't
// trivially compromise another.
//
// Crypto:
//   data_key = HKDF-SHA256(master, salt=user_id, info='llmide-vault-v1', length=32)
//   ciphertext = iv(12) || AES-256-GCM_data_key(plaintext) || tag(16)
//
// Rotation: we store the key version in the first byte of the iv prefix
// (currently always 0x01) so a future rotation can decrypt v1 records
// while writing v2.

import crypto from 'crypto';
import { config } from '../core/config.mjs';

const KEY_VERSION = 0x01;
const VERSION_BYTE_LEN = 1;
const IV_LEN = 12;
const TAG_LEN = 16;

/**
 * Tagged vault error. Carries an operator-facing `message` for logs +
 * a generic `publicMessage` safe to ship to clients. Callers that
 * forward errors to HTTP responses should prefer `publicMessage` so
 * internal state (blob length, key version, decipher failures) can
 * never reach the user.
 */
class VaultError extends Error {
  constructor(message, { publicMessage } = {}) {
    super(message);
    this.name = 'VaultError';
    this.code = 'VAULT_ERROR';
    this.publicMessage = publicMessage || 'Vault operation failed';
    // Mark with a non-enumerable sentinel so cross-realm checks still
    // work if this module is ever loaded twice.
    Object.defineProperty(this, '__isVaultError', { value: true, enumerable: false });
  }
}

export function isVaultError(err) {
  return Boolean(err && (err.__isVaultError || err?.code === 'VAULT_ERROR'));
}

/**
 * The user's stored Claude API key exists but cannot be decrypted (vault key changed, damaged row). Callers stop
 * here: running the call on the operator's key or CLI login instead would bill the operator and bypass the user's
 * own quota without anyone seeing it.
 */
export function claudeKeyUnreadable(cause) {
  return Object.assign(new Error('Your saved Claude API key cannot be read. Save it again in Settings → Models.', { cause }), {
    code: 'KEY_UNREADABLE',
  });
}

function deriveDataKey(userId) {
  const master = Buffer.from(config.vaultKey);
  return crypto.hkdfSync('sha256', master, Buffer.from(String(userId)), Buffer.from('llmide-vault-v1'), 32);
}

export function encrypt(userId, plaintext) {
  if (typeof plaintext !== 'string') throw new VaultError('plaintext must be a string', { publicMessage: 'Invalid secret value' });
  const key = Buffer.from(deriveDataKey(userId));
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const versionByte = Buffer.from([KEY_VERSION]);
  // Bind the key-version byte into the GCM tag as additional authenticated
  // data. Without this an attacker with DB write access could flip the
  // version prefix; once multiple key versions exist this would become a
  // downgrade/confusion vector. AAD makes any tampering fail the tag check.
  cipher.setAAD(versionByte);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([versionByte, iv, ct, tag]);
}

export function decrypt(userId, blob) {
  if (!Buffer.isBuffer(blob)) blob = Buffer.from(blob);
  if (blob.length < VERSION_BYTE_LEN + IV_LEN + TAG_LEN) {
    throw new VaultError('Vault blob too short');
  }
  const version = blob[0];
  if (version !== KEY_VERSION) throw new VaultError(`Unsupported vault version: ${version}`);
  const iv = blob.subarray(1, 1 + IV_LEN);
  const tag = blob.subarray(blob.length - TAG_LEN);
  const ct = blob.subarray(1 + IV_LEN, blob.length - TAG_LEN);
  const key = Buffer.from(deriveDataKey(userId));
  const versionByte = blob.subarray(0, VERSION_BYTE_LEN);
  // Decrypt with the version byte bound as AAD (current format). Blobs
  // written before AAD was introduced have no AAD, so on tag failure we
  // retry once without it. The retry can only ever succeed for a genuine
  // legacy v1 blob (an attacker who flips the version byte is rejected by
  // the `version !== KEY_VERSION` check above), and any such record is
  // re-encrypted with AAD on its next setSecret write.
  const attempt = (useAad) => {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    if (useAad) decipher.setAAD(versionByte);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  };
  try {
    return attempt(true);
  } catch {
    try {
      return attempt(false); // legacy pre-AAD blob
    } catch (err) {
      // GCM auth-tag mismatch reveals nothing useful to clients; map to
      // a generic VaultError so internal cipher state stays private.
      throw new VaultError(`Vault decrypt failed: ${err.message}`);
    }
  }
}

// --- DB-bound helpers.  Take a `db` (better-sqlite3 instance) so the
// caller controls connection lifecycle.

const ALLOWED_KEYS = new Set([
  'github.token',
  // GitLab PAT, stored by the desktop Settings → Repositories card (the Mac keeps it in AppConfig).
  // No server route reads it yet; it is the desktop's secure store for future GitLab workflows.
  'gitlab.token',
  'backlog.apiKey',
  'linear.apiKey',
  'slack.webhookUrl',
  // Slack bot token (xoxb-…) for the Slack input source. The Mac client stores
  // it here via /auth/me/secrets (SlackSourceSheet); the server reads it back in
  // /kb/slack/test and /kb/slack/fetch to read channel messages.
  'slack.botToken',
  // Slack user token (xoxp-…), minted by the hosted OAuth flow
  // (connectors/slack-oauth.mjs, /auth/slack/callback) after the user connects via
  // "Connect Slack". Preferred over slack.botToken when both are present (see
  // routes/router.mjs resolveSlackToken) — reads channels/groups the user already
  // belongs to, no bot-invite step required.
  'slack.userToken',
  // Box Client-Credentials-Grant app client secret for the Box document
  // source. The Mac client stores it here via /auth/me/secrets; the server
  // reads it back in /kb/box/test and /kb/connect-box so the secret never
  // travels on those requests.
  'box.clientSecret',
  // C6 — the rest of the stored Box connection (non-secret ids), beside the secret, so the scheduled
  // `sources.update` can re-index the folder without the client resending it.
  'box.clientId',
  'box.subjectType',
  'box.subjectId',
  'box.folderId',
  'box.lastIndexedAt',
  // IMAP app password for the Email input source. The Mac client stores
  // it here via /auth/me/secrets; the server reads it back when fetching
  // recent messages so the password never travels on the fetch request.
  'email.imapPassword',
  // The IMAP host the saved password is bound to (trust on first use; cleared
  // whenever the password is re-saved). Not a secret, but it must live next to
  // the password it guards — see checkImapHostBinding.
  'email.imapPasswordHost',

  // Encrypted sync (routes/sync/keys.mjs, routes/sync/http-routes.mjs): the per-epoch root key, the desktop ECDSA
  // P-256 signing key (PKCS8), the dedicated MEGA account's email and password for the MEGA adapter, and the own-server
  // adapter's OpenSSH ed25519 private key (sync.sshKey).
  // Server-internal: never client-settable through /kb/vault, never listed, never returned by a route.
  'sync.rootKey',
  'sync.signingKey',
  'sync.megaEmail',
  'sync.megaPassword',
  'sync.sshKey',
  'sync.prevRootKey',
  // Box sync store (SP6): the user's Box app client secret and single-use refresh token.
  'sync.boxClientSecret',
  'sync.boxRefreshToken',
  // Push notifications sent by the desktop: VAPID key and APNs .p8 with ids. Server-internal.
  'push.vapidKey',
  'push.apnsKey',
  'push.apnsKeyId',
  'push.apnsTeamId',
  // Per-user Anthropic API key.  When present, agent calls run with
  // ANTHROPIC_API_KEY=<this> so each user's LLM spend is attributed
  // to their own account instead of the operator's Claude CLI login.
  'claude.apiKey',
  // Per-user keys for the other model providers (see providers/providers.mjs).
  // A configured key routes that provider's models over the fast HTTP API
  // instead of the local CLI subprocess.
  'openai.apiKey',
  'google.apiKey',
  'deepseek.apiKey',
  // Generic OpenAI-compatible "custom" provider (OpenRouter, Ollama, etc.):
  // an API key + the endpoint base URL (the base URL isn't secret, but it
  // rides the same per-user secrets channel for simplicity).
  'custom.apiKey',
  'custom.baseUrl',
  // Jev decision API key (jev-ai.pro). Read only by the decide path
  // (providers/jev.mjs); Jev is decision-only and never answers chat.
  'jev.apiKey',
  'serpapi.apiKey',
  // Gmail Google Sign-In (OAuth2 PKCE, connectors/google-oauth.mjs). clientId/
  // clientSecret come from the user's own Google Cloud "Desktop app" OAuth
  // client; refreshToken is minted by /auth/google/callback after consent
  // and used to mint short-lived XOAUTH2 access tokens for IMAP.
  'google.email.clientId',
  'google.email.clientSecret',
  'google.email.refreshToken',
]);

// Dynamic namespace for user-registered custom LLM providers (Settings →
// Custom Providers). Each provider stores its API key under
// `custom.<id>.apiKey`, where <id> is the provider's stable UUID (lowercased
// → [a-z0-9-]). The generic single-endpoint provider keeps its own fixed
// `custom.apiKey`/`custom.baseUrl` entries above; this namespace is for the
// many named providers (GLM, Ollama, OpenRouter, …). The base URL is NOT
// stored here — it rides the registry sync (custom-providers.mjs) — so only
// the apiKey suffix is allowed.
const CUSTOM_PROVIDER_KEY_RE = /^custom\.[a-z0-9-]+\.apiKey$/;

// MCP server credentials, namespaced `mcp.<server-id>.<field>`. A pattern
// rather than enumeration because the set is driven by mcp/catalog.mjs plus
// whatever the user adds by hand — the same reason the custom-provider keys
// above are a pattern. The token never enters the shared MCP registry file:
// the registry stores only the vault KEY, and mcp-config.mjs reads the value
// through here when it builds --mcp-config. `<server-id>` matches the
// registry's own SLUG_RE shape.
const MCP_CREDENTIAL_KEY_RE = /^mcp\.[a-z][a-z0-9-]{1,40}\.[a-zA-Z]{1,32}$/;

// Google connector credentials, one set per connected Google account:
// `google.acct.<accountId>.{refreshToken,clientId,clientSecret}` where accountId is 12 hex characters derived
// from the Google subject id (connectors/google/google-auth.mjs). Written only by the OAuth flow's completion and
// by the disconnect flow; NOT settable through the generic POST /auth/me/secrets (isUserSettableVaultKey).
const GOOGLE_ACCOUNT_KEY_RE = /^google\.acct\.[a-f0-9]{12}\.(refreshToken|clientId|clientSecret)$/;

// iCal feed connector: `ical.src.<sourceId>.url`, sourceId 12 random hex characters. The value is the feed URL, which for
// Google's "Secret address in iCal format" is itself a bearer secret. Written only by POST /kb/calendar-ical/sources and
// deleted by DELETE /kb/calendar-ical/sources/:id; NOT settable through the generic POST /auth/me/secrets.
const ICAL_SOURCE_KEY_RE = /^ical\.src\.[a-f0-9]{12}\.url$/;

// Server-internal keys: readable/writable through setSecret/getSecret, but never
// settable by a client or listed to one (the IMAP host binding would otherwise
// be defeatable by POSTing a host of the attacker's choosing).
const INTERNAL_KEYS = new Set(['email.imapPasswordHost', 'box.lastIndexedAt', 'box.clientId', 'box.subjectType', 'box.subjectId', 'box.folderId', 'sync.rootKey', 'sync.signingKey', 'sync.megaEmail', 'sync.megaPassword', 'sync.sshKey', 'sync.prevRootKey', 'sync.boxClientSecret', 'sync.boxRefreshToken', 'push.vapidKey', 'push.apnsKey', 'push.apnsKeyId', 'push.apnsTeamId']);

/**
 * Keys a user may set through the generic `POST /auth/me/secrets`: the fixed
 * list plus the per-provider `custom.<id>.apiKey` pattern (the Mac's custom
 * provider sheet). The route checked the fixed list alone, so every custom
 * provider key was refused. MCP credentials stay out: their own connect flow
 * writes them.
 */
export function isUserSettableVaultKey(key) {
  if (typeof key !== 'string' || INTERNAL_KEYS.has(key)) return false;
  return ALLOWED_KEYS.has(key) || CUSTOM_PROVIDER_KEY_RE.test(key);
}

function ensureAllowed(key) {
  // This one stays in the open: callers (auth-routes) already enumerate
  // the allowed keys in the same response when this fires, so the name
  // isn't sensitive. Use a vanilla Error so the existing validation
  // pathway in auth-routes keeps surfacing "Unknown vault key" verbatim.
  if (ALLOWED_KEYS.has(key)) return;
  if (typeof key === 'string' && CUSTOM_PROVIDER_KEY_RE.test(key)) return;
  if (typeof key === 'string' && MCP_CREDENTIAL_KEY_RE.test(key)) return;
  if (typeof key === 'string' && GOOGLE_ACCOUNT_KEY_RE.test(key)) return;
  if (typeof key === 'string' && ICAL_SOURCE_KEY_RE.test(key)) return;
  throw new Error(`Unknown vault key: ${key}`);
}

const normHost = (h) => String(h || '').trim().toLowerCase();

/**
 * The stored IMAP app password may only be sent to the host it was first used
 * with, so a crafted /kb/email/fetch can't exfiltrate it to an arbitrary
 * server. Returns { ok, bound }: ok=false means a different host is bound.
 */
export function checkImapHostBinding(db, userId, host) {
  const bound = getSecret(db, userId, 'email.imapPasswordHost');
  if (!bound) return { ok: true, bound: false };
  return { ok: normHost(bound) === normHost(host), bound: true };
}

export function bindImapHost(db, userId, host) {
  setSecret(db, userId, 'email.imapPasswordHost', normHost(host));
}

export function setSecret(db, userId, key, value) {
  ensureAllowed(key);
  // A new/cleared password rebinds on its next successful use.
  if (key === 'email.imapPassword') {
    db.prepare('DELETE FROM user_secrets WHERE user_id = ? AND secret_key = ?')
      .run(String(userId), 'email.imapPasswordHost');
  }
  if (value == null || value === '') {
    db.prepare('DELETE FROM user_secrets WHERE user_id = ? AND secret_key = ?')
      .run(String(userId), key);
    return;
  }
  const blob = encrypt(userId, String(value));
  db.prepare(`
    INSERT INTO user_secrets (user_id, secret_key, ciphertext)
    VALUES (?, ?, ?)
    ON CONFLICT(user_id, secret_key) DO UPDATE SET
      ciphertext = excluded.ciphertext,
      updated_at = datetime('now')
  `).run(String(userId), key, blob);
}

export function getSecret(db, userId, key) {
  ensureAllowed(key);
  const row = db.prepare(
    'SELECT ciphertext FROM user_secrets WHERE user_id = ? AND secret_key = ?',
  ).get(String(userId), key);
  if (!row) return null;
  return decrypt(userId, row.ciphertext);
}

export function listSecretKeys(db, userId) {
  return db.prepare(
    'SELECT secret_key, updated_at FROM user_secrets WHERE user_id = ?',
  ).all(String(userId)).filter((r) => !INTERNAL_KEYS.has(r.secret_key));
}

// Fetch multiple secrets in one DB round-trip.  Returns a plain object
// keyed by secret_key with decrypted values; missing keys are absent.
// Unknown keys are silently skipped (same policy as getSecret).
/**
 * A `(vaultKey) => string` reader bound to one user, for code that must not
 * import this module directly. `mcp/` is below `server/` in the layer table
 * (see CLAUDE.md "Module Boundaries") yet needs vault-held MCP credentials
 * when it builds --mcp-config, so the callers that CAN import this hand it
 * down instead. Never throws: an unknown key or a decrypt failure reads as
 * "no credential", which the caller renders as a missing-credential warning
 * rather than an exception mid-config-build.
 */
export function makeSecretReader(db, userId) {
  return (key) => {
    if (!userId || typeof key !== 'string' || !key) return '';
    try { return getSecret(db, userId, key) || ''; } catch { return ''; }
  };
}

export function getSecrets(db, userId, keys) {
  const allowed = keys.filter((k) => ALLOWED_KEYS.has(k));
  if (allowed.length === 0) return {};
  const ph = allowed.map(() => '?').join(',');
  const rows = db.prepare(
    `SELECT secret_key, ciphertext FROM user_secrets WHERE user_id = ? AND secret_key IN (${ph})`,
  ).all(String(userId), ...allowed);
  const out = {};
  for (const row of rows) {
    try { out[row.secret_key] = decrypt(userId, row.ciphertext); }
    catch { /* skip corrupt row */ }
  }
  return out;
}

export const VAULT_KEYS = Array.from(ALLOWED_KEYS).filter((k) => !INTERNAL_KEYS.has(k));

/**
 * Re-encrypt any secrets for `userId` that were stored without AAD
 * (legacy pre-AAD blobs).  Call once per user at login — best-effort,
 * never throws so a migration failure never blocks login.
 *
 * A legacy blob succeeds under `attempt(false)` but fails under
 * `attempt(true)`.  We detect it by trying the current-format decrypt
 * first; if that throws and the legacy path succeeds, we immediately
 * re-encrypt with AAD and update the row.
 *
 * Emits a structured info line to stderr for observability:
 *   { level: 'info', msg: 'vault_legacy_migrated', userId, key }
 */
export function migrateLegacySecrets(db, userId) {
  let rows;
  try {
    rows = db.prepare(
      'SELECT secret_key, ciphertext FROM user_secrets WHERE user_id = ?',
    ).all(String(userId));
  } catch {
    return; // DB error — don't block login
  }

  for (const row of rows) {
    try {
      const blob = Buffer.isBuffer(row.ciphertext) ? row.ciphertext : Buffer.from(row.ciphertext);
      if (blob.length < VERSION_BYTE_LEN + IV_LEN + TAG_LEN) continue;
      const version = blob[0];
      if (version !== KEY_VERSION) continue;

      const iv = blob.subarray(1, 1 + IV_LEN);
      const tag = blob.subarray(blob.length - TAG_LEN);
      const ct = blob.subarray(1 + IV_LEN, blob.length - TAG_LEN);
      const key = Buffer.from(deriveDataKey(userId));
      const versionByte = blob.subarray(0, VERSION_BYTE_LEN);

      // Try current-format (with AAD) first — if it succeeds the blob is
      // already migrated, skip it.
      let plaintext;
      let isLegacy = false;
      try {
        const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
        d.setAAD(versionByte);
        d.setAuthTag(tag);
        plaintext = Buffer.concat([d.update(ct), d.final()]).toString('utf8');
      } catch {
        // Current-format failed — try legacy (no AAD).
        try {
          const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
          d.setAuthTag(tag);
          plaintext = Buffer.concat([d.update(ct), d.final()]).toString('utf8');
          isLegacy = true;
        } catch {
          continue; // Neither path works — corrupt blob, skip.
        }
      }

      if (!isLegacy) continue; // Already uses current format.

      // Re-encrypt with AAD and overwrite the row.
      const newBlob = encrypt(userId, plaintext);
      db.prepare(`
        UPDATE user_secrets SET ciphertext = ?, updated_at = datetime('now')
        WHERE user_id = ? AND secret_key = ?
      `).run(newBlob, String(userId), row.secret_key);

      process.stderr.write(JSON.stringify({
        level: 'info',
        msg: 'vault_legacy_migrated',
        userId: String(userId),
        key: row.secret_key,
      }) + '\n');
    } catch {
      // Per-secret errors are non-fatal — keep going.
    }
  }
}
