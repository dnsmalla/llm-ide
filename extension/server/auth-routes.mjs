// HTTP routes for /auth/*.  Kept separate from routes/router.mjs because
// (a) these are public-or-semi-public and have different threat
// posture, and (b) they take a direct DB handle rather than going
// through the kb facade.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../core/config.mjs';
import { decodeParam } from '../core/utils.mjs';
import { errAuth, errInternal, errNotFound, errValidation } from '../core/errors.mjs';
import { resetRateLimit, tryConsume, tryPeek } from './rate-limit.mjs';
import {
  changePassword, findUserById, hostSession, login, sessionForUserId, logout, logoutAll, refreshSession, registerUser,
  createPasswordResetToken, consumePasswordResetToken, selfRegistrationOpen,
} from './users.mjs';
import { getSecret, listSecretKeys, setSecret, VAULT_KEYS, isVaultError, isUserSettableVaultKey } from './vault.mjs';
import {
  pkcePair, buildAuthUrl, exchangeCode, fetchEmailAddress,
  putState, getState, completeState, takeStatus,
} from '../connectors/google-oauth.mjs';
import {
  buildAuthUrl as buildSlackAuthUrl, exchangeCode as exchangeSlackCode,
  putState as putSlackState, getState as getSlackState,
  completeState as completeSlackState, takeStatus as takeSlackStatus,
} from '../connectors/slack-oauth.mjs';
import {
  startMcpAuthorization, finishMcpAuthorization, isMcpConnected, disconnectMcp,
  putMcpState, getMcpState, completeMcpState, takeMcpStatus,
} from '../connectors/mcp-client.mjs';
import { mcpConnectorDef, mcpServerDef } from '../connectors/mcp-connector-defs.mjs';
import { getMcpPlugin } from '../mcp/state.mjs';
import { loopbackPortOf } from './host-allowlist.mjs';
import { handleForwardedCallback as handleForwardedGoogleCallback } from '../connectors/google/google-auth.mjs';
import { redactSecrets, redactWithKey } from '../core/redact-secrets.mjs';
import { assertDeletable, consumeInvite, getMember, peekInvite, permittedClasses } from '../kb/members.mjs';
import { persistTeamYaml } from '../kb/team-yaml.mjs';
import { listProjectsForUser, repoRootRefusal } from '../kb/projects.mjs';
import { enforceRouteAuthority } from './route-authority.mjs';
import { cliSetupMode, cliStatus, installCli, rememberGitlabTokenHost, savedTokenBase, signInCli, signOutCli } from './cli-login.mjs';
import { verifyBusHostProof } from '../core/host-approval.mjs';
import { currentCloneRedeemKey, isCloneRedeemServerMode, isLocalCoreRequest, redeemKeyMatches } from './clone-redeem-key.mjs';
import { issuePairCode, redeemPairCode } from './pair-codes.mjs';
import { requireRole } from './auth.mjs';

// The forge tokens that also sign the matching command-line tool in (see server/cli-login.mjs).
const CLI_PROVIDER_BY_KEY = Object.freeze({ 'gitlab.token': 'gitlab', 'github.token': 'github' });

/**
 * The CLI step after a token save (or clear). Its result is a note for the UI, never an error: this must not fail the save.
 * @returns {Promise<object | null>} the non-secret note, or null when the key has no CLI counterpart.
 */
async function cliLoginForTokenSave(userId, body, value) {
  const provider = CLI_PROVIDER_BY_KEY[body.key];
  if (!provider) return null;
  if (provider === 'gitlab') rememberGitlabTokenHost(userId, body.gitlabBaseUrl, Boolean(value));
  try {
    return value
      ? await signInCli({ userId, provider, token: value, gitlabBaseUrl: body.gitlabBaseUrl })
      : await signOutCli({ userId, provider });
  } catch {
    return null;
  }
}

// Errors surfaced by the MCP OAuth flow can carry the authorization server's
// RAW response body verbatim (the SDK appends "Raw body: <body>" whenever the
// response is not OAuth-shaped). That body reaches an HTML page and the stored
// flow status, so it is redacted and bounded before it leaves the process — a
// token endpoint that echoes its request would otherwise echo back `code` or
// `client_secret`, unbounded in length.
const MCP_ERR_MAX = 500;
function mcpPublicMessage(err) {
  const msg = redactSecrets(publicMessageFor(err));
  return msg.length > MCP_ERR_MAX ? msg.slice(0, MCP_ERR_MAX) + '…' : msg;
}

// Shared OAuth-callback HTML response — both Google and Slack redirect here
// after consent. A single copy so this HTML-escaping (a security control)
// can't silently drift between the two provider callbacks.
import { send, readJson, clientIp, safeAudit, publicMessageFor, oauthCallbackHtml } from './route-http.mjs';
import { dropAllHeldSecretsForUser } from './review-secrets.mjs';
import { flushWarmCliPool } from '../providers/warm-cli-pool.mjs';
import { getUserPrefs, setUserPrefs, revokeJti } from '../kb/db.mjs';

// Returns true when the request URL is one this module owns.  Caller
// dispatches us before falling through to the KB router.  The query
// string is stripped before matching so /auth/me/audit?limit=N still
// dispatches correctly.
export function isAuthRoute(url) {
  const path = String(url || '').split('?')[0];
  return path === '/auth/well-known'
      || path === '/auth/register'
      || path === '/auth/login'
      || path === '/auth/refresh'
      || path === '/auth/host-session'
      || path === '/auth/pair-code'
      || path === '/auth/pair'
      || path === '/auth/reset-request'
      || path === '/auth/reset-confirm'
      || path === '/auth/logout'
      || path === '/auth/me'
      || path === '/auth/me/delete'
      || path === '/auth/me/password'
      || path === '/auth/me/secrets'
      || path === '/auth/me/cli-status'
      || path === '/auth/me/cli-setup'
      || path === '/auth/me/audit'
      || path === '/auth/me/repos'
      || path === '/auth/me/prefs'
      || path === '/auth/me/connectors'
      || path === '/auth/me/connectors/catalog'
      || path === '/auth/me/connectors/add'
      || path.startsWith('/auth/me/connectors/')
      || path === '/auth/mcp-connector/start'
      || path === '/auth/mcp-connector/callback'
      || path === '/auth/mcp-connector/status'
      || path === '/auth/mcp-connector/disconnect'
      || path === '/auth/google/start'
      || path === '/auth/google/callback'
      || path === '/auth/google/status'
      || path === '/auth/slack/start'
      || path === '/auth/slack/callback'
      || path === '/auth/slack/status';
}

const resetDir = () => path.join(config.dataDir ?? path.dirname(config.dbPath), 'password-reset');

/** Removes reset-token files that expired, or that hold `usedToken`, so a spent token is not left in the data folder (and its backups). */
export function sweepResetFiles(dir = resetDir(), { usedToken = null, now = Date.now() } = {}) {
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.txt')); } catch { return; }
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const text = fs.readFileSync(file, 'utf8');
      const token = /^token: (.*)$/m.exec(text)?.[1];
      const expires = Date.parse(/^expiresAt: (.*)$/m.exec(text)?.[1] ?? '');
      if ((usedToken && token === usedToken) || !(expires > now)) fs.unlinkSync(file);
    } catch { /* gone or unreadable: the next sweep tries again */ }
  }
}

export async function handleAuth(req, res, { db, logger, requestId }) {
  const url = req.url || '';
  const method = req.method;
  const bodyLimit = config.bodyLimitMB * 1024 * 1024;
  const ip = clientIp(req);
  const ua = req.headers['user-agent'] || '';

  // Public discovery.  Lets the side panel decide whether to render the
  // register button (vs. show "ask your admin to create an account").
  if (method === 'GET' && url === '/auth/well-known') {
    send(res, 200, {
      issuer: config.jwtIssuer,
      registrationOpen: selfRegistrationOpen(db),
      vaultKeys: VAULT_KEYS,
      accessTokenTTLSec: config.accessTokenTTLSec,
    });
    return;
  }

  // ---- Public, rate-limited per-IP ----------------------------------

  if (method === 'POST' && url === '/auth/register') {
    const r = tryConsume('authRegister', ip);
    if (!r.ok) {
      res.setHeader('Retry-After', String(r.retryAfterSec));
      send(res, 429, { error: { code: 'RATE_LIMITED', message: 'Too many requests' } });
      return;
    }
    let body;
    try { body = await readJson(req, bodyLimit); }
    catch (err) { send(res, 400, { error: { code: 'VALIDATION_FAILED', message: err.message } }); return; }
    try {
      // ADR 0021: one transaction for the account, its `members` row and (when given) the invite it
      // burns. A bad invite rolls the account back, so a used/expired token never leaves a user behind.
      const out = db.transaction(() => {
        const inviteToken = typeof body.invite === 'string' && body.invite ? body.invite : null;
        const bootstrap = typeof body.bootstrap === 'string' && body.bootstrap ? body.bootstrap : null;
        // Cheap refusal first: a garbage token must not cost a bcrypt hash (R-008#1). The peek reads the
        // invite's grant; the burn below is still in this transaction, so the two commit or roll back together.
        const peeked = inviteToken ? peekInvite(db, inviteToken, { email: body.email }) : null;
        const user = registerUser(db, {
          email: body.email,
          password: body.password,
          displayName: body.displayName,
          invite: inviteToken,     // lets a closed installation accept this one registration
          bootstrap,               // one-time first-owner token (P2.6); ignored when a real user exists
          // No invite: registerUser applies the default (first account = owner; solo or hub defaults).
          grant: peeked
            ? { teamRole: peeked.teamRole, maxMode: peeked.maxMode, usdCapMonth: peeked.usdCapMonth, grantedBy: peeked.createdBy }
            : null,
        });
        if (inviteToken) {
          // Burn it (single use); a concurrent registration that won the token rolls this one back.
          const grants = consumeInvite(db, inviteToken, { email: body.email, userId: user.id });
          return { user, invite: grants.id };
        }
        return { user, invite: null };
      })();
      // R-013#2: team.yaml is authoritative at every boot, so an invited member's grant must be in it or
      // the next restart demotes them. Rewrite it after the DB transaction; a write failure rolls the
      // registration (and the invite burn) back, so a 201 always means both sides agree.
      if (out.invite) {
        try {
          persistTeamYaml(db, config.dataDir ?? path.dirname(config.dbPath), {
            logger,
            trigger: 'auth.register.invite',
            audit: (entry) => safeAudit(db, {
              userId: out.user.id, requestId, ip, userAgent: ua,
              action: entry.action, resource: entry.resource ?? null, outcome: entry.outcome ?? 'success',
              detail: { actor: 'team.yaml', ...(entry.detail ?? {}) },
            }),
          });
        } catch (err) {
          db.transaction(() => {
            db.prepare('DELETE FROM users WHERE id = ?').run(out.user.id);
            db.prepare('UPDATE invites SET used_at = NULL, used_by = NULL WHERE id = ?').run(out.invite);
          })();
          logger?.error?.('team_yaml_write_failed', {
            trigger: 'auth.register.invite', reason: err?.reason ?? 'invalid',
            message: String(err?.message ?? err).slice(0, 200),
          });
          throw errInternal('Could not write team.yaml; the registration was rolled back');
        }
      }
      safeAudit(db, {
        userId: out.user.id, requestId, ip, userAgent: ua, action: 'auth.register', outcome: 'success',
        ...(out.invite ? { detail: { invite: out.invite } } : {}),
      });
      send(res, 201, { user: out.user });
    } catch (err) {
      safeAudit(db, { userId: null, requestId, ip, userAgent: ua, action: 'auth.register', outcome: 'failure', detail: { error: err.code || err.message } });
      // While registration is closed, an invalid / used / expired / wrong-email invite is answered
      // exactly like a closed registration: never reveal whether the token existed.
      if (!selfRegistrationOpen(db) && err.code === 'INVITE_INVALID') {
        send(res, 403, { error: { code: 'REGISTRATION_CLOSED', message: 'Registration is closed' } });
        return;
      }
      send(res, err.status || 400, { error: { code: err.code || 'VALIDATION_FAILED', message: err.message } });
    }
    return;
  }

  if (method === 'POST' && url === '/auth/login') {
    const r = tryConsume('authPublic', `login:${ip}`);
    if (!r.ok) {
      res.setHeader('Retry-After', String(r.retryAfterSec));
      send(res, 429, { error: { code: 'RATE_LIMITED', message: 'Too many requests' } });
      return;
    }
    let body;
    try { body = await readJson(req, bodyLimit); }
    catch (err) { send(res, 400, { error: { code: 'VALIDATION_FAILED', message: err.message } }); return; }
    // R-026 #7 / R-032 X1 / R-033: failed-login buckets. The hard block is per (email, IP), so a
    // spray from one address cannot lock the account out from another. The looser per-email bucket
    // is checked only after a WRONG password, so a correct password is never pre-blocked and the
    // 401-vs-429 difference never reveals which guess was right.
    const emailKey = typeof body.email === 'string' ? body.email.trim().toLowerCase().slice(0, 254) : '';
    if (emailKey) {
      const peek = tryPeek('authEmailIpFail', `${emailKey}|${ip}`);
      if (!peek.ok) {
        res.setHeader('Retry-After', String(peek.retryAfterSec));
        send(res, 429, { error: { code: 'RATE_LIMITED', message: 'Too many failed sign-in attempts' } });
        return;
      }
    }
    try {
      const session = login(db, { email: body.email, password: body.password, userAgent: ua });
      safeAudit(db, { userId: session.user.id, requestId, ip, userAgent: ua, action: 'auth.login', outcome: 'success' });
      send(res, 200, session);
    } catch (err) {
      let limited = null;
      if (emailKey) {
        // Peek BEFORE charging: 10 failures answer 401, the 11th answers 429. The password has
        // already been checked, so a correct password still succeeds while the bucket is empty.
        const before = tryPeek('authEmailFail', emailKey);
        tryConsume('authEmailIpFail', `${emailKey}|${ip}`);
        tryConsume('authEmailFail', emailKey);
        if (!before.ok) limited = before;
      }
      safeAudit(db, { userId: null, requestId, ip, userAgent: ua, action: 'auth.login', outcome: 'failure', detail: { error: err.code || err.message } });
      if (limited) {
        res.setHeader('Retry-After', String(limited.retryAfterSec));
        send(res, 429, { error: { code: 'RATE_LIMITED', message: 'Too many failed sign-in attempts' } });
        return;
      }
      send(res, err.status || 401, { error: { code: err.code || 'AUTH_REQUIRED', message: err.message } });
    }
    return;
  }

  if (method === 'POST' && url === '/auth/refresh') {
    // Read body first so we can key the rate-limit bucket by the
    // refresh token rather than just the IP.  An IP-only key lets a
    // single machine (or a shared NAT) lock out every user behind it —
    // keying by the first 24 chars of the refresh token gives each
    // session its own independent bucket without revealing the token.
    let body;
    try { body = await readJson(req, bodyLimit); }
    catch (err) { send(res, 400, { error: { code: 'VALIDATION_FAILED', message: err.message } }); return; }
    const rtKey = typeof body.refreshToken === 'string' && body.refreshToken.length >= 8
      ? `refresh:token:${body.refreshToken.slice(0, 24)}`
      : `refresh:ip:${ip}`;
    const r = tryConsume('authPublic', rtKey);
    if (!r.ok) {
      res.setHeader('Retry-After', String(r.retryAfterSec));
      send(res, 429, { error: { code: 'RATE_LIMITED', message: 'Too many requests' } });
      return;
    }
    try {
      const session = refreshSession(db, { refreshToken: body.refreshToken, userAgent: ua });
      send(res, 200, session);
    } catch (err) {
      send(res, err.status || 401, { error: { code: err.code || 'AUTH_REQUIRED', message: err.message } });
    }
    return;
  }

  // POST /auth/host-session: a core the app started signs its owner in. Proof: the bus host proof (local desktop) or the
  // SSH server core's redeem key (header x-llmide-redeem-key). 404 off a local core; 401 (one message) for a bad proof.
  if (method === 'POST' && url === '/auth/host-session') {
    if (!isLocalCoreRequest(req)) { send(res, 404, { error: { code: 'NOT_FOUND', message: 'Not found' } }); return; }
    const key = isCloneRedeemServerMode({ hub: config.hub, host: config.host }) ? currentCloneRedeemKey() : null;
    const via = verifyBusHostProof(req) ? 'proof'
      : (key && redeemKeyMatches(req.headers['x-llmide-redeem-key'], key) ? 'redeem_key' : null);
    // Only a WRONG proof spends the bucket, so junk requests from another local process can never lock the app out.
    if (!via) {
      const r = tryConsume('authPublic', `host-session:${ip}`);
      if (!r.ok) {
        res.setHeader('Retry-After', String(r.retryAfterSec));
        send(res, 429, { error: { code: 'RATE_LIMITED', message: 'Too many requests' } });
        return;
      }
      safeAudit(db, { userId: null, requestId, ip, userAgent: ua, action: 'auth.host_session', outcome: 'failure', detail: { error: 'AUTH_REQUIRED' } });
      send(res, 401, { error: { code: 'AUTH_REQUIRED', message: 'Host proof required' } });
      return;
    }
    try {
      const session = hostSession(db, { userAgent: ua });
      safeAudit(db, { userId: session.user.id, requestId, ip, userAgent: ua, action: 'auth.host_session', outcome: 'success', detail: { via } });
      res.setHeader('Cache-Control', 'no-store');
      send(res, 200, session);
    } catch (err) {
      safeAudit(db, { userId: null, requestId, ip, userAgent: ua, action: 'auth.host_session', outcome: 'failure', detail: { via, error: err.code || err.message } });
      send(res, err.status || 500, { error: { code: err.code || 'INTERNAL', message: err.message } });
    }
    return;
  }

  // POST /auth/pair-code (JWT, owner only): a one-time code the Chrome extension trades for a session at POST /auth/pair.
  // The owner's own request: a local core only (ADR 0023 §4), 404 everywhere else, hub included.
  if (method === 'POST' && url === '/auth/pair-code') {
    if (!isLocalCoreRequest(req)) { send(res, 404, { error: { code: 'NOT_FOUND', message: 'Not found' } }); return; }
    try {
      requireRole(db, req, 'owner');
    } catch (err) {
      send(res, err.status || 403, { error: { code: err.code || 'ROLE_DENIED', message: err.message } });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    // A fresh code is the owner's recovery path after a lockout: the owner is the one who can read it from the
    // desktop app, so clearing the wrong-code bucket here cannot help an attacker. Both buckets are cleared because
    // every loopback caller shares the one per-IP key.
    resetRateLimit('pairFail', 'pair', db);
    resetRateLimit('authPublic', `pair:${ip}`, db);
    send(res, 200, issuePairCode(req.user.id));
    return;
  }

  // POST /auth/pair { code } (public): burns the code and answers the normal session body.
  if (method === 'POST' && url === '/auth/pair') {
    if (config.hub || !isLocalCoreRequest(req)) { send(res, 404, { error: { code: 'NOT_FOUND', message: 'Not found' } }); return; }
    const r = tryConsume('authPublic', `pair:${ip}`);
    if (!r.ok) {
      res.setHeader('Retry-After', String(r.retryAfterSec));
      send(res, 429, { error: { code: 'RATE_LIMITED', message: 'Too many requests' } });
      return;
    }
    let body;
    try { body = await readJson(req, bodyLimit); }
    catch (err) { send(res, 400, { error: { code: 'VALIDATION_FAILED', message: err.message } }); return; }
    // One failure bucket for the whole core (a guess is not tied to an account); see PROFILES.pairFail.
    const peek = tryPeek('pairFail', 'pair');
    if (!peek.ok) {
      res.setHeader('Retry-After', String(peek.retryAfterSec));
      send(res, 429, { error: { code: 'RATE_LIMITED', message: 'Too many failed pairing attempts' } });
      return;
    }
    const userId = redeemPairCode(body.code);
    if (userId) {
      try {
        const session = sessionForUserId(db, userId, { userAgent: ua });
        safeAudit(db, { userId, requestId, ip, userAgent: ua, action: 'auth.pair', outcome: 'success' });
        res.setHeader('Cache-Control', 'no-store');
        send(res, 200, session);
        return;
      } catch { /* account gone or disabled: same answer as a bad code */ }
    }
    tryConsume('pairFail', 'pair');
    safeAudit(db, { userId: null, requestId, ip, userAgent: ua, action: 'auth.pair', outcome: 'failure', detail: { error: 'PAIR_CODE_INVALID' } });
    send(res, 401, { error: { code: 'PAIR_CODE_INVALID', message: 'Pairing code is wrong, used or expired' } });
    return;
  }

  // ---- Password reset (public, rate-limited per IP) ------------------
  //
  // POST /auth/reset-request { email }
  //   Always returns 200 with the SAME body for a known, unknown or disabled
  //   email (prevents enumeration).  The raw token is NEVER in a response: this
  //   route is public and a desktop/SSH core is not NODE_ENV=production, so a
  //   token in the body let anything that reaches the port take over the owner
  //   account.  It goes only to a 0600 file under <data dir>/password-reset/; the operator delivers it OOB.
  //
  // POST /auth/reset-confirm { token, newPassword }
  //   Consumes the token (single-use, 1-hour TTL) and sets the new
  //   password.  Revokes all active sessions for that user.

  if (method === 'POST' && url === '/auth/reset-request') {
    const r = tryConsume('authPublic', `reset-request:${ip}`);
    if (!r.ok) {
      res.setHeader('Retry-After', String(r.retryAfterSec));
      send(res, 429, { error: { code: 'RATE_LIMITED', message: 'Too many requests' } });
      return;
    }
    let body;
    try { body = await readJson(req, bodyLimit); }
    catch (err) { send(res, 400, { error: { code: 'VALIDATION_FAILED', message: err.message } }); return; }
    try {
      const result = createPasswordResetToken(db, { email: body.email });
      sweepResetFiles();
      if (result.token) {
        // The token never goes to the (disk-persisted, unredacted) log: a 0600 file in the data dir.
        const dir = resetDir();
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const name = crypto.createHash('sha256').update(String(result.email)).digest('hex').slice(0, 16);
        fs.writeFileSync(path.join(dir, `${name}.txt`),
          `email: ${result.email}\ntoken: ${result.token}\nexpiresAt: ${result.expiresAt}\n`, { mode: 0o600 });
        logger.warn('password_reset_token_issued', {});
      }
      send(res, 200, { ok: true, message: "If that email is registered, a reset token was written to the server's data folder (password-reset/). Ask the person who runs this server." });
    } catch (err) {
      send(res, err.status || 400, { error: { code: err.code || 'VALIDATION_FAILED', message: err.message } });
    }
    return;
  }

  if (method === 'POST' && url === '/auth/reset-confirm') {
    const r = tryConsume('authPublic', `reset-confirm:${ip}`);
    if (!r.ok) {
      res.setHeader('Retry-After', String(r.retryAfterSec));
      send(res, 429, { error: { code: 'RATE_LIMITED', message: 'Too many requests' } });
      return;
    }
    let body;
    try { body = await readJson(req, bodyLimit); }
    catch (err) { send(res, 400, { error: { code: 'VALIDATION_FAILED', message: err.message } }); return; }
    try {
      consumePasswordResetToken(db, { token: body.token, newPassword: body.newPassword });
      sweepResetFiles(undefined, { usedToken: typeof body.token === 'string' ? body.token : null });
      safeAudit(db, { userId: null, requestId, ip, userAgent: ua, action: 'auth.password_reset', outcome: 'success' });
      send(res, 200, { ok: true });
    } catch (err) {
      safeAudit(db, { userId: null, requestId, ip, userAgent: ua, action: 'auth.password_reset', outcome: 'failure', detail: { error: err.code || err.message } });
      send(res, err.status || 400, { error: { code: err.code || 'VALIDATION_FAILED', message: err.message } });
    }
    return;
  }

  // ---- OAuth callbacks: one per-IP bucket for all three ------------------
  //
  // These are public GETs (the provider's redirect carries no bearer), and
  // the dispatcher's rateLimitProfile throttles POSTs plus two named GETs
  // only — so until now they were the one unauthenticated surface with no
  // bucket at all. `state` is verified before any outbound exchange, so a
  // hammered callback costs a lookup and an HTML page rather than a token
  // round-trip — but a free loop against a public route is still a free loop.
  // Same per-IP bucket as login/refresh; a real sign-in is a single redirect.
  const OAUTH_CALLBACK_PATHS = new Set([
    '/auth/google/callback', '/auth/slack/callback', '/auth/mcp-connector/callback',
  ]);
  if (method === 'GET' && OAUTH_CALLBACK_PATHS.has(url.split('?')[0])) {
    const r = tryConsume('authPublic', `oauth-callback:${ip}`);
    if (!r.ok) {
      // A browser tab is looking at this, not XHR — render the page.
      res.setHeader('Retry-After', String(r.retryAfterSec));
      oauthCallbackHtml(res, 'Too many sign-in attempts — wait a moment and start again from the app.', 429);
      return;
    }
  }

  // ---- Google Sign-In callback (public) -------------------------------
  //
  // GET /auth/google/callback?code=...&state=...
  //   Google redirects the user's browser here after consent — there is
  //   no Authorization header on this request, so it must stay public
  //   (also allow-listed in server/auth.mjs PUBLIC_PATHS). The state
  //   token (minted by POST /auth/google/start) carries the userId, PKCE
  //   verifier, and the already-resolved clientId/clientSecret (BYO or
  //   hosted) — never re-derived here, so this code path is identical
  //   for both.
  if (method === 'GET' && url.split('?')[0] === '/auth/google/callback') {
    // A Library Google sign-in started over an SSH forward comes back here (connectors/google/google-auth.mjs).
    if (await handleForwardedGoogleCallback(req, res)) return;
    const q = new URL(url, 'http://127.0.0.1').searchParams;
    const state = q.get('state') || '';
    const st = getState(state);
    if (q.get('error')) { if (st) completeState(state, { status: 'error', message: 'Sign-in cancelled.' }); oauthCallbackHtml(res, 'Sign-in cancelled.'); return; }
    if (!st) { oauthCallbackHtml(res, 'This sign-in link has expired — start again from the app.'); return; }
    if (st.status !== 'pending') { oauthCallbackHtml(res, 'This sign-in link has already been used — start again from the app.'); return; }
    const { clientId, clientSecret, isByo } = st;
    try {
      const redirectUri = 'http://127.0.0.1:' + (st.redirectPort ?? config.port) + '/auth/google/callback';
      const tok = await exchangeCode({ clientId, clientSecret, code: q.get('code') || '', verifier: st.verifier, redirectUri });
      if (!tok.refreshToken) throw new Error('Google did not return a refresh token — remove the app under myaccount.google.com/permissions and try again.');
      setSecret(db, st.userId, 'google.email.refreshToken', tok.refreshToken);
      if (isByo) {
        // Only now — after the token exchange has proven this exact
        // clientId/clientSecret pair actually works against Google — persist
        // them for future refreshes. Deliberately NOT done in /start (see
        // the comment there): an abandoned attempt must never leave
        // unverified credentials sitting in the vault.
        setSecret(db, st.userId, 'google.email.clientId', clientId);
        setSecret(db, st.userId, 'google.email.clientSecret', clientSecret);
      } else {
        // This flow used the hosted client, so the new refresh token is
        // minted under it — clear any stale per-user clientId/clientSecret
        // left over from a PREVIOUS bring-your-own setup. Otherwise the
        // token-refresh resolver (connectors/email-source.mjs) would find the
        // old BYO client still present, prefer it, and try to refresh a
        // hosted-minted token with the wrong client — Google rejects that
        // outright (invalid_grant), permanently breaking the connection.
        setSecret(db, st.userId, 'google.email.clientId', '');
        setSecret(db, st.userId, 'google.email.clientSecret', '');
      }
      const email = await fetchEmailAddress(tok.accessToken).catch(() => '');
      completeState(state, { status: 'complete', email });
      oauthCallbackHtml(res, 'Signed in to Google.');
    } catch (e) {
      completeState(state, { status: 'error', message: redactWithKey(e.message, clientSecret) });
      oauthCallbackHtml(res, 'Sign-in failed: ' + redactWithKey(e.message, clientSecret));
    }
    return;
  }

  // ---- Slack Connect callback (public) --------------------------------
  //
  // GET /auth/slack/callback?code=...&state=...
  //   Slack redirects the user's browser here after consent — no bearer
  //   token on this request, so it stays public (allow-listed in
  //   server/auth.mjs PUBLIC_PATHS). Unlike Google, LLM-IDE owns the Slack
  //   App itself: client id/secret come from config (env vars), never from
  //   the vault or the query string.
  if (method === 'GET' && url.split('?')[0] === '/auth/slack/callback') {
    const q = new URL(url, 'http://127.0.0.1').searchParams;
    const state = q.get('state') || '';
    const st = getSlackState(state);
    if (q.get('error')) { if (st) completeSlackState(state, { status: 'error', message: 'Sign-in cancelled.' }); oauthCallbackHtml(res, 'Sign-in cancelled.'); return; }
    if (!st) { oauthCallbackHtml(res, 'This sign-in link has expired — start again from the app.'); return; }
    if (st.status !== 'pending') { oauthCallbackHtml(res, 'This sign-in link has already been used — start again from the app.'); return; }
    let tok;
    try {
      const redirectUri = 'http://127.0.0.1:' + (st.redirectPort ?? config.port) + '/auth/slack/callback';
      tok = await exchangeSlackCode({
        clientId: config.slackClientId, clientSecret: config.slackClientSecret,
        code: q.get('code') || '', redirectUri,
      });
      setSecret(db, st.userId, 'slack.userToken', tok.accessToken);
    } catch (e) {
      const msg = redactWithKey(publicMessageFor(e), config.slackClientSecret);
      if (isVaultError(e)) {
        process.stderr.write(JSON.stringify({ level: 'warn', msg: 'slack_oauth_vault_set_failed', error: e.message }) + '\n');
      }
      completeSlackState(state, { status: 'error', message: msg });
      oauthCallbackHtml(res, 'Connection failed: ' + msg);
      return;
    }
    // Vault write succeeded — nothing below this point can turn a
    // successful connection into an "error" state.
    safeAudit(db, {
      userId: st.userId, requestId, ip, userAgent: ua,
      action: 'auth.secret_set', resource: 'slack.userToken', outcome: 'success', detail: {},
    });
    completeSlackState(state, { status: 'complete', teamName: tok.teamName });
    oauthCallbackHtml(res, 'Connected to Slack.');
    return;
  }

  // ---- MCP connector callback (public) --------------------------------
  //
  // GET /auth/mcp-connector/callback?code=...&state=...
  //   The authorization server redirects the user's browser here — no bearer
  //   token, so it stays public (allow-listed in server/auth.mjs
  //   PUBLIC_PATHS). `state` is the only link back to the user: it was minted
  //   by the start route below and handed to the SDK through the provider's
  //   state() hook. The credentials themselves live in the vault, so we
  //   rebuild the provider from (userId, connectorId) rather than holding a
  //   live object across the browser round trip.
  if (method === 'GET' && url.split('?')[0] === '/auth/mcp-connector/callback') {
    const q = new URL(url, 'http://127.0.0.1').searchParams;
    const state = q.get('state') || '';
    const st = getMcpState(state);
    if (q.get('error')) {
      if (st) completeMcpState(state, { status: 'error', message: 'Sign-in cancelled.' });
      oauthCallbackHtml(res, 'Sign-in cancelled.');
      return;
    }
    if (!st) { oauthCallbackHtml(res, 'This sign-in link has expired — start again from the app.'); return; }
    if (st.status !== 'pending') { oauthCallbackHtml(res, 'This sign-in link has already been used — start again from the app.'); return; }
    // A chat MCP server is rebuilt from the registry; a changed URL gives another id, so a token never lands under it.
    const def = st.server ? mcpServerDef(getMcpPlugin(st.server)) : mcpConnectorDef(st.connectorId);
    if (!def || def.id !== st.connectorId) {
      completeMcpState(state, { status: 'error', message: 'Unknown connector.' });
      oauthCallbackHtml(res, 'Connection failed: unknown connector.');
      return;
    }
    try {
      const { account } = await finishMcpAuthorization({
        db, userId: st.userId, def, code: q.get('code') || '', redirectPort: st.redirectPort,
      });
      safeAudit(db, {
        userId: st.userId, requestId, ip, userAgent: ua,
        action: 'auth.secret_set', resource: `mcp.${def.id}.tokens`,
        outcome: 'success', detail: {},
      });
      completeMcpState(state, { status: 'complete', account });
      oauthCallbackHtml(res, `Connected to ${def.name}.`);
    } catch (e) {
      const msg = mcpPublicMessage(e);
      completeMcpState(state, { status: 'error', message: msg });
      oauthCallbackHtml(res, 'Connection failed: ' + msg);
    }
    return;
  }

  // ---- Authenticated -------------------------------------------------
  // Guard placed here — immediately after the last public route block —
  // so every route below this point is guaranteed to have req.user set.
  // Adding a new authed route below this line is safe by construction;
  // adding one ABOVE would bypass auth (don't do that).

  if (!req.user) {
    send(res, 401, { error: { code: 'AUTH_REQUIRED', message: 'Authentication required' } });
    return;
  }

  if (method === 'POST' && url === '/auth/logout') {
    let body;
    try { body = await readJson(req, bodyLimit); } catch { body = {}; }
    // Revoke the access-token JTI FIRST so the bearer token is
    // immediately dead even if the process crashes before the refresh-
    // token step completes.  The inverse order left a live access token
    // usable within its remaining TTL whenever the two writes were split
    // by a crash or an exception.
    if (req.user.jti && req.user.tokenExp) {
      const expiresAt = new Date(req.user.tokenExp * 1000).toISOString();
      revokeJti(req.user.jti, req.user.id, expiresAt);
    }
    flushWarmCliPool('logout');   // an idle child answers as the account that was logged in when it started
    // Refresh-token revocation. We have no session-id linkage between an
    // access token and its refresh token, so a bearer-only logout cannot
    // target a single session. Fail safe: if the client supplies its
    // refreshToken we revoke exactly that one (true per-device logout);
    // otherwise we revoke ALL the user's refresh tokens so logout can
    // never leave a live refresh token behind that silently re-mints the
    // session. `allDevices` is the explicit all-sessions form.
    let scope;
    if (body.allDevices) { logoutAll(db, req.user.id); scope = 'all'; }
    else if (body.refreshToken) { logout(db, body.refreshToken); scope = 'one'; }
    else { logoutAll(db, req.user.id); scope = 'all_no_refresh_token'; }
    safeAudit(db, { userId: req.user.id, requestId, ip, userAgent: ua, action: 'auth.logout', outcome: 'success', detail: { allDevices: !!body.allDevices, scope } });
    send(res, 200, { ok: true });
    return;
  }

  // ---- Google Sign-In: start + status (authed) ------------------------
  //
  // POST /auth/google/start { clientId?, clientSecret? }
  //   Both fields present → bring-your-own: the pasted credentials are
  //   carried in the OAuth state entry and used for this flow, but NOT
  //   persisted to the vault yet — only the callback does that, and only
  //   after the token exchange proves they work (see the callback below
  //   for why). Both absent → hosted: LLM-IDE's own Testing-mode Google
  //   Cloud OAuth client (env vars), nothing to paste, 503 if the operator
  //   hasn't configured it. Either way, the resolved clientId/clientSecret
  //   are carried in the state entry itself so the callback below never
  //   needs to re-derive them (uniform code path for both BYO and hosted).
  if (method === 'POST' && url === '/auth/google/start') {
    let body;
    try { body = await readJson(req, bodyLimit); }
    catch (err) { send(res, 400, { error: { code: 'VALIDATION_FAILED', message: err.message } }); return; }
    const bodyClientId = (body?.clientId || '').trim();
    const bodyClientSecret = (body?.clientSecret || '').trim();
    // BYO intent is keyed on the FIELD being present in the body, not on
    // its trimmed value being truthy — a caller sending explicit empty
    // strings (e.g. a form the user cleared) is still asking for the BYO
    // path and should get a validation error, not a silent fallback to
    // hosted credentials. Only a body with neither key at all (or no
    // body) means "no opinion, use hosted."
    const isByo = Object.prototype.hasOwnProperty.call(body || {}, 'clientId')
      || Object.prototype.hasOwnProperty.call(body || {}, 'clientSecret');
    let clientId, clientSecret;
    if (isByo) {
      if (!bodyClientId || !bodyClientSecret) { send(res, 400, { error: { code: 'VALIDATION_FAILED', message: 'clientId and clientSecret are required' } }); return; }
      clientId = bodyClientId;
      clientSecret = bodyClientSecret;
      // NOTE: do NOT persist these to the vault here — the state entry
      // below already carries them through to the callback. Writing them
      // eagerly would overwrite a still-working BYO client the moment a
      // user starts a new attempt; if they then abandon consent (closes
      // the tab, denies access), the vault is left with unverified
      // credentials paired against the OLD refresh token, and Google
      // rejects that refresh outright (invalid_grant) — silently breaking
      // a connection that worked a moment ago. Persist only after the
      // token exchange proves the credentials actually work (see the
      // callback below).
    } else {
      if (!config.googleClientId || !config.googleClientSecret) {
        send(res, 503, { error: { code: 'CONFIG_MISSING', message: "Google connect isn't set up on this server yet." } });
        return;
      }
      clientId = config.googleClientId;
      clientSecret = config.googleClientSecret;
    }
    const { verifier, challenge } = pkcePair();
    const state = crypto.randomBytes(24).toString('base64url');
    const redirectPort = loopbackPortOf(req.headers?.host, config.port);
    putState(state, { userId: req.user.id, verifier, clientId, clientSecret, isByo, redirectPort });
    const redirectUri = 'http://127.0.0.1:' + redirectPort + '/auth/google/callback';
    send(res, 200, { authUrl: buildAuthUrl({ clientId, redirectUri, state, challenge }), state });
    return;
  }

  // GET /auth/google/status?state=...
  //   Polled by the client while the browser tab is open. Ownership
  //   check: only the user who initiated the flow may read its status.
  if (method === 'GET' && url.split('?')[0] === '/auth/google/status') {
    const state = new URL(url, 'http://127.0.0.1').searchParams.get('state') || '';
    const s = getState(state);
    if (s && s.userId !== req.user.id) { send(res, 403, { error: { code: 'FORBIDDEN', message: 'not your sign-in' } }); return; }
    send(res, 200, takeStatus(state));
    return;
  }

  // ---- Slack Connect: start + status (authed) --------------------------
  //
  // POST /auth/slack/start
  //   LLM-IDE owns a single hosted Slack App — nothing to paste. Returns
  //   503 if the operator hasn't configured LLMIDE_SLACK_CLIENT_ID/SECRET.
  if (method === 'POST' && url === '/auth/slack/start') {
    if (!config.slackClientId || !config.slackClientSecret) {
      send(res, 503, { error: { code: 'CONFIG_MISSING', message: "Slack connect isn't set up on this server yet." } });
      return;
    }
    const state = crypto.randomBytes(24).toString('base64url');
    const redirectPort = loopbackPortOf(req.headers?.host, config.port);
    putSlackState(state, { userId: req.user.id, redirectPort });
    const redirectUri = 'http://127.0.0.1:' + redirectPort + '/auth/slack/callback';
    send(res, 200, { authUrl: buildSlackAuthUrl({ clientId: config.slackClientId, redirectUri, state }), state });
    return;
  }

  // GET /auth/slack/status?state=...
  //   Polled by the client while the browser tab is open. Ownership check:
  //   only the user who initiated the flow may read its status.
  if (method === 'GET' && url.split('?')[0] === '/auth/slack/status') {
    const state = new URL(url, 'http://127.0.0.1').searchParams.get('state') || '';
    const s = getSlackState(state);
    if (s && s.userId !== req.user.id) { send(res, 403, { error: { code: 'FORBIDDEN', message: 'not your sign-in' } }); return; }
    send(res, 200, takeSlackStatus(state));
    return;
  }

  // ---- MCP connectors: start + status (authed) -------------------------
  //
  // POST /auth/mcp-connector/start { id } -> { authUrl, state }
  //   There is no way to redirect from here — no user agent is on this
  //   request — so the SDK's redirectToAuthorization hook captures the URL
  //   and we hand it back for the Mac app to open. Miro uses dynamic client
  //   registration, so nothing is configured: the first call registers a
  //   client and stores it in the vault.
  if (method === 'POST' && url === '/auth/mcp-connector/start') {
    let body;
    try { body = await readJson(req, bodyLimit); }
    catch (err) { send(res, 400, { error: { code: 'VALIDATION_FAILED', message: err.message } }); return; }
    const { def, server } = mcpTarget(body?.id, body?.server);
    if (!def) {
      send(res, 400, { error: { code: 'VALIDATION_FAILED', message: `Unknown MCP connector '${body?.server ?? body?.id ?? ''}'` } });
      return;
    }
    const state = crypto.randomBytes(24).toString('base64url');
    const redirectPort = loopbackPortOf(req.headers?.host, config.port);
    putMcpState(state, { userId: req.user.id, connectorId: def.id, server, redirectPort });
    try {
      const r = await startMcpAuthorization({ db, userId: req.user.id, def, stateToken: state, redirectPort });
      if (r.alreadyConnected) {
        completeMcpState(state, { status: 'complete', account: def.name });
        send(res, 200, { state, alreadyConnected: true });
        return;
      }
      send(res, 200, { authUrl: r.authorizationUrl, state });
    } catch (e) {
      const msg = mcpPublicMessage(e);
      completeMcpState(state, { status: 'error', message: msg });
      send(res, 502, { error: { code: 'MCP_AUTH_START_FAILED', message: msg } });
    }
    return;
  }

  // GET /auth/mcp-connector/status?id=<connector>[&state=<flow>]
  //   `connected` reads the vault, so the Mac can ask at any time with just
  //   an id. Adding `state` also returns the single-use flow status while
  //   the browser tab is open (same contract as /auth/slack/status), with
  //   the same ownership check: only the initiator may read their flow.
  if (method === 'GET' && url.split('?')[0] === '/auth/mcp-connector/status') {
    const q = new URL(url, 'http://127.0.0.1').searchParams;
    const { def, server } = mcpTarget(q.get('id'), q.get('server'));
    if (!def) {
      send(res, 400, { error: { code: 'VALIDATION_FAILED', message: 'Unknown MCP connector' } });
      return;
    }
    const state = q.get('state') || '';
    if (state) {
      const s = getMcpState(state);
      if (s && s.userId !== req.user.id) { send(res, 403, { error: { code: 'FORBIDDEN', message: 'not your sign-in' } }); return; }
    }
    const flow = state ? takeMcpStatus(state) : { status: 'unknown' };
    send(res, 200, { id: server ?? def.id, connected: isMcpConnected(db, req.user.id, def), ...flow });
    return;
  }

  // POST /auth/mcp-connector/disconnect { id } | { server } -> { id, connected: false }
  //   Forgets the caller's sign-in (tokens, registered client, issuer). Imported notes and the server's registry row
  //   stay; Connect signs in again.
  if (method === 'POST' && url === '/auth/mcp-connector/disconnect') {
    let body;
    try { body = await readJson(req, bodyLimit); }
    catch (err) { send(res, 400, { error: { code: 'VALIDATION_FAILED', message: err.message } }); return; }
    const { def, server } = mcpTarget(body?.id, body?.server);
    if (!def) {
      send(res, 400, { error: { code: 'VALIDATION_FAILED', message: 'Unknown MCP connector' } });
      return;
    }
    await disconnectMcp(db, req.user.id, def);
    safeAudit(db, {
      userId: req.user.id, requestId, ip, userAgent: ua,
      action: 'auth.secret_set', resource: `mcp.${def.id}.tokens`, outcome: 'success', detail: { cleared: true },
    });
    send(res, 200, { id: server ?? def.id, connected: false });
    return;
  }

  if (method === 'GET' && url === '/auth/me') {
    const me = findUserById(db, req.user.id);
    if (!me) { send(res, 404, { error: { code: 'NOT_FOUND', message: 'User not found' } }); return; }
    // ADR 0021: the caller's authority, so a client can show what it may do. The legacy row is a
    // disabled data owner, never a member: it never gets this field.
    const m = req.user.id === 'legacy' ? null : getMember(db, req.user.id);
    send(res, 200, {
      ...me,
      member: m ? { teamRole: m.teamRole, maxMode: m.maxMode, usdCapMonth: m.usdCapMonth, permissions: permittedClasses(m) } : null,
      // ADR 0022: per-project roles, so a client can gate the project UI without a second call.
      projects: listProjectsForUser(db, req.user.id),
    });
    return;
  }

  // Full data-subject delete. POST with { password: "..." } as a
  // confirmation step. Uses POST instead of DELETE because the body
  // carries the password and many proxies/clients drop DELETE bodies.
  // On success: every user-scoped row (meetings, sources, plans,
  // tasks, outcomes, reviews, repos, secrets, feedback, refresh
  // tokens) is wiped, the users row is removed, audit log entries
  // are anonymised (user_id → NULL) so the operator can still answer
  // forensic questions about the period leading up to deletion.
  if (method === 'POST' && url === '/auth/me/delete') {
    // Charged before the bcrypt compare: the dispatcher's rateLimitProfile never sees /auth/* routes.
    const pwLimit = tryConsume('passwordCheck', req.user.id);
    if (!pwLimit.ok) {
      res.setHeader('Retry-After', String(pwLimit.retryAfterSec));
      send(res, 429, { error: { code: 'RATE_LIMITED', message: 'Too many requests' } });
      return;
    }
    let body;
    try { body = await readJson(req, bodyLimit); }
    catch (err) { send(res, 400, { error: { code: 'VALIDATION_FAILED', message: err.message } }); return; }
    try {
      // Re-authenticate via password — same primitive `changePassword`
      // uses for the password-change confirmation step.
      const me = findUserById(db, req.user.id);
      if (!me) throw errNotFound('User not found');
      const { verifyPassword } = await import('./users.mjs');
      const valid = await verifyPassword(db, req.user.id, String(body?.password ?? ''));
      if (!valid) throw errAuth('Password confirmation failed');
      const { deleteUserCascade } = await import('../kb/db.mjs');
      // ADR 0021: the sole owner cannot delete themselves (409 LAST_OWNER); anyone else may.
      assertDeletable(db, req.user.id, req.user.id);
      const counts = deleteUserCascade(req.user.id);
      try { (await import('../llm_agent/extensions/install.mjs')).forgetUserExtensions(req.user.id); } catch { /* best effort */ }
      dropAllHeldSecretsForUser(req.user.id);
      safeAudit(db, {
        userId: null,           // user is gone
        requestId, ip, userAgent: ua,
        action: 'auth.account_deleted',
        resource: req.user.id,
        outcome: 'success',
        detail: counts,
      });
      send(res, 200, { ok: true, counts });
    } catch (err) {
      safeAudit(db, {
        userId: req.user.id, requestId, ip, userAgent: ua,
        action: 'auth.account_delete',
        outcome: 'failure',
        detail: { error: err.code || err.message },
      });
      send(res, err.status || 400, { error: { code: err.code || 'VALIDATION_FAILED', message: err.message } });
    }
    return;
  }

  if (method === 'POST' && url === '/auth/me/password') {
    // Same per-user bucket as /auth/me/delete; see the note there.
    const pwLimit = tryConsume('passwordCheck', req.user.id);
    if (!pwLimit.ok) {
      res.setHeader('Retry-After', String(pwLimit.retryAfterSec));
      send(res, 429, { error: { code: 'RATE_LIMITED', message: 'Too many requests' } });
      return;
    }
    let body;
    try { body = await readJson(req, bodyLimit); }
    catch (err) { send(res, 400, { error: { code: 'VALIDATION_FAILED', message: err.message } }); return; }
    try {
      changePassword(db, req.user.id, body);
      safeAudit(db, { userId: req.user.id, requestId, ip, userAgent: ua, action: 'auth.password_change', outcome: 'success' });
      send(res, 200, { ok: true });
    } catch (err) {
      safeAudit(db, { userId: req.user.id, requestId, ip, userAgent: ua, action: 'auth.password_change', outcome: 'failure', detail: { error: err.code } });
      send(res, err.status || 400, { error: { code: err.code || 'VALIDATION_FAILED', message: err.message } });
    }
    return;
  }

  // Settings → Repositories: is glab / gh installed and signed in where this core runs, and set it up (server/cli-login.mjs).
  if (method === 'GET' && url.split('?')[0] === '/auth/me/cli-status') {
    const q = new URL(url, 'http://127.0.0.1').searchParams;
    const provider = q.get('provider');
    if (provider !== 'gitlab' && provider !== 'github') { send(res, 400, { error: { code: 'VALIDATION_FAILED', message: 'provider must be gitlab or github' } }); return; }
    // The saved token's host, never one from the request (see savedTokenBase); unknown → gitlab.com for the status only.
    const status = await cliStatus({ provider, gitlabBaseUrl: savedTokenBase(req.user.id, provider) ?? '' });
    send(res, 200, { ...status, available: cliSetupMode() === 'on' });
    return;
  }

  if (method === 'POST' && url === '/auth/me/cli-setup') {
    let body;
    try { body = await readJson(req, bodyLimit); }
    catch (err) { send(res, 400, { error: { code: 'VALIDATION_FAILED', message: err.message } }); return; }
    const provider = body?.provider;
    if (provider !== 'gitlab' && provider !== 'github') { send(res, 400, { error: { code: 'VALIDATION_FAILED', message: 'provider must be gitlab or github' } }); return; }
    // A shared core never installs or signs in a CLI: one OS login would carry one member's token for everyone.
    if (cliSetupMode() !== 'on') {
      send(res, 403, { error: { code: 'CLI_SETUP_UNAVAILABLE', message: 'Signing in gh/glab is turned off on this core, or the core is shared. Set it up by hand where the core runs.' } });
      return;
    }
    // Only the host the saved token was saved for: a host named by the request would receive the vault token.
    // null = unknown (token saved by an older build): status for gitlab.com, install allowed, sign-in refused.
    const savedBase = savedTokenBase(req.user.id, provider);
    const gitlabBaseUrl = savedBase ?? '';
    let status = await cliStatus({ provider, gitlabBaseUrl });
    let install = null;
    if (!status.installed) {
      install = await installCli({ provider });
      safeAudit(db, { userId: req.user.id, requestId, ip, userAgent: ua, action: 'auth.cli_install', resource: status.tool, outcome: install.ok ? 'success' : 'failure', detail: {} });
      status = await cliStatus({ provider, gitlabBaseUrl });
    }
    let cliLogin = null;
    if (status.installed && !status.signedIn && savedBase === null) {
      cliLogin = { provider, status: 'failed', message: 'Save the GitLab token again so the app knows which GitLab it belongs to, then press the button.' };
    } else if (status.installed && !status.signedIn) {
      let token = null;
      try { token = getSecret(db, req.user.id, provider === 'gitlab' ? 'gitlab.token' : 'github.token'); } catch { token = null; }
      cliLogin = token
        ? await signInCli({ userId: req.user.id, provider, token, gitlabBaseUrl })
        : { provider, status: 'failed', message: `Save a ${provider === 'gitlab' ? 'GitLab' : 'GitHub'} token first, then press the button again.` };
      status = await cliStatus({ provider, gitlabBaseUrl });
    }
    send(res, 200, { status: { ...status, available: true }, install, cliLogin });
    return;
  }

  if (method === 'GET' && url === '/auth/me/secrets') {
    const keys = listSecretKeys(db, req.user.id).map((r) => ({ key: r.secret_key, updatedAt: r.updated_at }));
    send(res, 200, { secrets: keys, available: VAULT_KEYS });
    return;
  }

  if (method === 'POST' && url === '/auth/me/secrets') {
    let body;
    try { body = await readJson(req, bodyLimit); }
    catch (err) { send(res, 400, { error: { code: 'VALIDATION_FAILED', message: err.message } }); return; }
    try {
      if (!body || !isUserSettableVaultKey(body.key)) {
        throw errValidation(`Unknown secret key (allowed: ${VAULT_KEYS.join(', ')})`);
      }
      // Empty/null value => delete (logged with "deleted" outcome detail).
      const value = typeof body.value === 'string' ? body.value : null;
      setSecret(db, req.user.id, body.key, value);
      safeAudit(db, {
        userId: req.user.id, requestId, ip, userAgent: ua,
        action: 'auth.secret_set', resource: body.key,
        outcome: 'success', detail: { deleted: !value },
      });
      const cliLogin = await cliLoginForTokenSave(req.user.id, body, value);
      send(res, 200, { ok: true, ...(cliLogin ? { cliLogin } : {}) });
    } catch (err) {
      // Log the operator-facing detail server-side, but only ship a
      // sanitised publicMessage for vault errors so internal cipher
      // state (blob length, key version, GCM auth failures) never
      // reaches the client.
      if (isVaultError(err)) {
        process.stderr.write(JSON.stringify({ level: 'warn', msg: 'auth_routes_vault_set_secret_failed', error: err.message }) + '\n');
      }
      send(res, err.status || 400, { error: { code: err.code || 'VALIDATION_FAILED', message: publicMessageFor(err) } });
    }
    return;
  }

  if (url === '/auth/me/repos' || url.split('?')[0] === '/auth/me/repos') {
    const { listUserRepos, addUserRepo, removeUserRepo } = await import('../kb/db.mjs');
    if (method === 'GET') {
      send(res, 200, { repos: listUserRepos(req.user.id) });
      return;
    }
    if (method === 'POST') {
      // R-014#1: a repo allow-list entry is what a later agent run may edit.
      // Member + execute; a read_only member may still read the list (GET above).
      if (enforceRouteAuthority(db, req, res)) return;
      let body;
      try { body = await readJson(req, bodyLimit); }
      catch (err) { send(res, 400, { error: { code: 'VALIDATION_FAILED', message: err.message } }); return; }
      try {
        if (typeof body.path !== 'string') {
          throw errValidation('path is required');
        }
        // R-034 #2: on a hub a member may not add another project's root (or an ancestor of it) to
        // their allow-list. The check is on the resolved path, exactly what `addUserRepo` stores.
        const foreign = repoRootRefusal(db, req.user.id, path.resolve(body.path));
        if (foreign) {
          send(res, 403, { error: { code: 'PROJECT_DENIED', message: 'That folder belongs to another project on this hub' } });
          return;
        }
        const abs = addUserRepo(req.user.id, body.path, body.label);
        safeAudit(db, {
          userId: req.user.id, requestId, ip, userAgent: ua,
          action: 'auth.repo_add', resource: abs, outcome: 'success',
        });
        send(res, 200, { ok: true, path: abs });
      } catch (err) {
        send(res, err.status || 400, { error: { code: err.code || 'VALIDATION_FAILED', message: err.message } });
      }
      return;
    }
    if (method === 'DELETE') {
      if (enforceRouteAuthority(db, req, res)) return;
      const u = new URL(req.url, 'http://127.0.0.1');
      const repoPath = u.searchParams.get('path');
      if (!repoPath) {
        send(res, 400, { error: { code: 'VALIDATION_FAILED', message: 'path query param required' } });
        return;
      }
      try {
        removeUserRepo(req.user.id, repoPath);
        safeAudit(db, {
          userId: req.user.id, requestId, ip, userAgent: ua,
          action: 'auth.repo_remove', resource: repoPath, outcome: 'success',
        });
        send(res, 200, { ok: true });
      } catch (err) {
        send(res, err.status || 400, { error: { code: 'VALIDATION_FAILED', message: err.message } });
      }
      return;
    }
  }

  // Per-user UI preferences (synced across the Chrome extension and
  // Mac app).  Both clients GET on login and PUT on change.  Only
  // allow-listed keys are persisted; unknown ones are silently dropped.
  if (url === '/auth/me/prefs') {
    if (method === 'GET') {
      send(res, 200, { prefs: getUserPrefs(req.user.id) });
      return;
    }
    if (method === 'PUT') {
      let body;
      try { body = await readJson(req, bodyLimit); }
      catch (err) { send(res, 400, { error: { code: 'VALIDATION_FAILED', message: err.message } }); return; }
      try {
        const next = setUserPrefs(req.user.id, body || {});
        safeAudit(db, {
          userId: req.user.id, requestId, ip, userAgent: ua,
          action: 'auth.prefs_set', outcome: 'success',
          detail: { keys: Object.keys(next) },
        });
        send(res, 200, { prefs: next });
      } catch (err) {
        send(res, err.status || 400, { error: { code: err.code || 'VALIDATION_FAILED', message: err.message } });
      }
      return;
    }
  }

  if (method === 'GET' && url.split('?')[0] === '/auth/me/audit') {
    // Audit log is per-user and read-only.  Pagination is by limit only;
    // if you need real cursor-based pagination, this is the place to add it.
    const u = new URL(req.url, 'http://127.0.0.1');
    const rawLimit = Number(u.searchParams.get('limit') || 100);
    const limit = Math.min(rawLimit, 1000);
    const action = u.searchParams.get('action') || undefined;
    const { listAuditForUser } = await import('./audit.mjs');
    let auditItems;
    try {
      auditItems = listAuditForUser(db, req.user.id, { limit, action });
    } catch (auditErr) {
      process.stderr.write(JSON.stringify({ level: 'error', msg: 'audit_list_failed', userId: req.user.id, error: auditErr.message }) + '\n');
      send(res, 500, { error: { code: 'INTERNAL_ERROR', message: 'Failed to retrieve audit log' } });
      return;
    }
    send(res, 200, { items: auditItems });
    return;
  }

  // Connector catalog (connector-catalog spec phase 1): the Library's
  // "Add from catalog…" list plus the per-user selection that drives which
  // cards Settings → Connections renders. Meeting and Email are fixed
  // defaults and are deliberately NOT catalog entries. Removing a connector
  // only hides it — no fetched file or note is deleted.
  // GET    /auth/me/connectors          → the user's selected connectors
  // GET    /auth/me/connectors/catalog  → the full catalog + `selected` flag
  // POST   /auth/me/connectors/add      → { id }
  // DELETE /auth/me/connectors/<id>
  if (method === 'GET' && url.split('?')[0] === '/auth/me/connectors') {
    const { selectedConnectors } = await import('../connectors/connector-state.mjs');
    const { CONNECTOR_CATALOG } = await import('../connectors/connector-catalog.mjs');
    const selected = selectedConnectors(req.user.id);
    send(res, 200, {
      connectors: CONNECTOR_CATALOG
        .filter((e) => selected.has(e.id))
        .map(({ id, name, description, icon, authKind, docsUrl, pipelineReady }) =>
          ({ id, name, description, icon, authKind, docsUrl, pipelineReady })),
    });
    return;
  }

  if (method === 'GET' && url.split('?')[0] === '/auth/me/connectors/catalog') {
    const { selectedConnectors } = await import('../connectors/connector-state.mjs');
    const { CONNECTOR_CATALOG } = await import('../connectors/connector-catalog.mjs');
    const selected = selectedConnectors(req.user.id);
    send(res, 200, {
      catalog: CONNECTOR_CATALOG.map((e) => ({ ...e, selected: selected.has(e.id) })),
    });
    return;
  }

  if (method === 'POST' && url === '/auth/me/connectors/add') {
    let body;
    try { body = await readJson(req, bodyLimit); }
    catch (err) { send(res, 400, { error: { code: 'VALIDATION_FAILED', message: err.message } }); return; }
    if (!body || typeof body.id !== 'string' || !/^[a-z][a-z0-9-]{1,20}$/.test(body.id)) {
      send(res, 400, { error: { code: 'VALIDATION_FAILED', message: 'id must be a connector slug' } });
      return;
    }
    const { selectConnector } = await import('../connectors/connector-state.mjs');
    if (!selectConnector(req.user.id, body.id)) {
      send(res, 400, { error: { code: 'VALIDATION_FAILED', message: `unknown connector '${body.id}'` } });
      return;
    }
    safeAudit(db, { userId: req.user.id, requestId, ip, userAgent: ua,
      action: 'connector.select', resource: body.id, outcome: 'success' });
    send(res, 200, { ok: true, id: body.id });
    return;
  }

  if (method === 'DELETE' && url.startsWith('/auth/me/connectors/')) {
    const id = decodeParam(url.slice('/auth/me/connectors/'.length).split('?')[0]);
    if (!/^[a-z][a-z0-9-]{1,20}$/.test(id)) {
      send(res, 400, { error: { code: 'VALIDATION_FAILED', message: 'Invalid id' } }); return;
    }
    const { deselectConnector } = await import('../connectors/connector-state.mjs');
    deselectConnector(req.user.id, id);
    safeAudit(db, { userId: req.user.id, requestId, ip, userAgent: ua,
      action: 'connector.deselect', resource: id, outcome: 'success' });
    send(res, 200, { ok: true, id });
    return;
  }

  send(res, 404, { error: { code: 'NOT_FOUND', message: `No auth route for ${method} ${url}` } });
}

/**
 * What an MCP sign-in route acts on: a Library connector by `id`, or one of the user's chat MCP servers by its
 * registry id in `server` (remote http/sse only). `server` wins when both are given.
 */
function mcpTarget(id, server) {
  if (typeof server === 'string' && server) {
    const def = mcpServerDef(getMcpPlugin(server));
    return def ? { def, server } : { def: null, server: null };
  }
  return { def: mcpConnectorDef(typeof id === 'string' ? id : ''), server: null };
}
