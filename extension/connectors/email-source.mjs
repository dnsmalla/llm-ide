// Email input source — a thin IMAP fetcher. The server's only job here is
// to connect to the user's mailbox with credentials they supplied, pull
// recent messages, and hand back normalized JSON. The Mac client turns
// those rows into meeting notes; we deliberately keep zero meeting-domain
// logic in this file so it stays a pure transport + normalization layer.
//
// Split: normalizeParsed/stripHtml are PURE (no IO, unit-tested);
// testConnection/fetchRecentEmails own all the network + lifecycle.
//
// Security: the IMAP password flows in as a function argument (resolved
// from the encrypted vault by the caller) and is NEVER logged. ImapFlow's
// own logger is disabled for the same reason.

import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import dns from 'node:dns/promises';
import net from 'node:net';
import { refreshAccessToken } from './google-oauth.mjs';
import { getSecret } from '../server/vault.mjs';
import { ipRefusal } from '../server/ip-classifier.mjs';
import { config } from '../core/config.mjs';

// Cap on the plaintext body we return per message. A summarizer fed a
// multi-megabyte newsletter wastes tokens and time; 20k chars is plenty
// of context for meeting-note extraction. We slice and append a marker so
// downstream readers know truncation happened.
const MAX_BODY_CHARS = 20000;

// Cap on the number of messages we return from a single fetch. The IMAP
// `since` search can match thousands of rows on a busy inbox; bounding the
// payload keeps the response (and the client's parse) sane. We keep the
// most recent ones since those are the most likely to be relevant.
const MAX_MESSAGES = 200;

// Hard ceilings on a single operation, independent of per-socket timeouts
// (which reset on any byte of activity and so can't bound a slow trickle).
// On expiry we force-close the connection so the in-flight await rejects
// rather than pinning a worker / blocking the shared event loop.
const TEST_DEADLINE_MS = 30_000;
const FETCH_DEADLINE_MS = 90_000;

// Skip messages whose raw size exceeds this. Large messages are almost
// always big attachments (decks, images, zips) — downloading the full
// RFC822 source for those wastes memory/bandwidth and the body text we
// actually summarize is tiny. We learn the size from a cheap metadata pass
// and only download the source for messages under this bound.
const MAX_SOURCE_BYTES = 2_000_000;

// Linear stand-ins for /<name[\s\S]*?<\/name>/gi and /<[^>]+>/g: each opener is matched against one forward search, never rescanned.
function dropBlocks(s, name) {
  const open = new RegExp(`<${name}`, 'gi'); const close = new RegExp(`</${name}>`, 'gi');
  let out = ''; let i = 0;
  for (;;) {
    open.lastIndex = i; const o = open.exec(s); if (!o) break;
    close.lastIndex = o.index + name.length + 1; const c = close.exec(s); if (!c) break;
    out += s.slice(i, o.index); i = c.index + c[0].length;
  }
  return out + s.slice(i);
}
function dropTags(s) {
  let out = ''; let i = 0;
  for (;;) {
    const lt = s.indexOf('<', i); if (lt < 0) break;
    const gt = s.indexOf('>', lt + 1); if (gt < 0) break;
    if (gt === lt + 1) { out += s.slice(i, gt); i = gt; continue; } // `<>` is not a tag
    out += s.slice(i, lt); i = gt + 1;
  }
  return out + s.slice(i);
}

// HTML→plaintext for messages that ship only an HTML body. This is a
// deliberately small, dependency-free pass — not a full HTML parser. It
// drops script/style content entirely, turns the common block breaks into
// newlines, strips remaining tags, and decodes the handful of entities
// that actually show up in email bodies. Exported so it can be unit-tested
// in isolation.
export function stripHtml(html) {
  if (!html) return '';
  // Remove <script>/<style> blocks wholesale — their contents are never
  // human-readable text and would otherwise leak JS/CSS into the body.
  // Then preserve visual line breaks (<br>, end of paragraph/div) and strip every remaining tag.
  return dropTags(dropBlocks(dropBlocks(String(html), 'script'), 'style')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<\/div>/gi, '\n'))
    // Decode the entities common in real email bodies. Order matters:
    // decode &amp; last so an already-decoded "&lt;" isn't double-touched,
    // but since these are distinct tokens the order is only cosmetic here.
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    // Collapse runs of 3+ blank lines down to a single blank line so the
    // output reads cleanly instead of as a column of whitespace.
    .replace(/\n{3,}/g, '\n\n');
}

// PURE. Turn a mailparser `simpleParser` result + the IMAP uid into the
// stable shape the client expects. Every field has a defined fallback so
// a malformed/partial message never produces `undefined` downstream.
export function normalizeParsed(parsed, uid) {
  // Prefer the real text part; fall back to a stripped HTML body; finally
  // the empty string. Then trim and cap length.
  let text = parsed.text || '';
  if (!text && parsed.html) text = stripHtml(parsed.html);
  text = text.trim();
  if (text.length > MAX_BODY_CHARS) {
    text = text.slice(0, MAX_BODY_CHARS) + '\n\n[...truncated]';
  }

  return {
    uid: Number(uid),
    messageId: parsed.messageId || `email-uid-${uid}`,
    subject: parsed.subject || '(no subject)',
    // parsed.from is an address object; `.text` is the rendered form like
    // "Alice <alice@x.com>". Missing sender → empty string.
    from: parsed.from?.text || '',
    date: parsed.date instanceof Date
      ? parsed.date.toISOString()
      : new Date().toISOString(),
    text,
  };
}

// True for any address we must never dial from inside the server's trust
// boundary: loopback, link-local (incl. the cloud metadata 169.254.169.254),
// RFC1918 / CGNAT private ranges, IPv6 ULA, and the unspecified address.
// This is the core SSRF defence — without it an authenticated tenant could
// point the server at internal services and use connect/timeout timing as a
// port-scan oracle.
export function isPrivateAddress(ip) {
  // The one classifier (server/ip-classifier.mjs) knows every spelling: hex IPv4-mapped (::ffff:7f00:1), NAT64,
  // site-local, multicast. The old hand-rolled check only unwrapped the dotted ::ffff:a.b.c.d form.
  return ipRefusal(String(ip || ''), { allowPrivate: false }) !== null;
}

// Resolve `host` and refuse private/local targets, then pin the connection to
// the resolved IP (so a later DNS rebind can't swap in an internal address).
// `LLMIDE_EMAIL_ALLOW_PRIVATE=1` disables the check for single-user localhost
// deployments where dialing a LAN/loopback mail server is legitimate.
async function resolveSafeHost(host) {
  if (process.env.LLMIDE_EMAIL_ALLOW_PRIVATE === '1') {
    return { connectHost: host, servername: net.isIP(host) ? undefined : host };
  }
  const addrs = net.isIP(host)
    ? [{ address: host }]
    : await dns.lookup(host, { all: true });
  if (addrs.length === 0) throw new Error('Could not resolve the IMAP host');
  for (const a of addrs) {
    if (isPrivateAddress(a.address)) {
      throw new Error('Refusing to connect to a private or local address');
    }
  }
  // Pin to the first validated address; keep the hostname for TLS SNI + cert
  // verification (skip servername when the user gave a raw IP).
  return { connectHost: addrs[0].address, servername: net.isIP(host) ? undefined : host };
}

// PURE. Build the ImapFlow `auth` option. When an OAuth access token is
// present we authenticate via XOAUTH2 (Google Sign-In path); otherwise fall
// back to the classic username/app-password auth. The two are mutually
// exclusive — an accessToken always wins so a stale/blank password can't
// accidentally downgrade a Google-authenticated request.
export function buildAuthConfig({ user, password, accessToken }) {
  return accessToken ? { user, accessToken } : { user, pass: password };
}

// Build a fresh ImapFlow client. Validates the port, resolves + SSRF-checks
// the host, and pins to the resolved IP. Timeouts are tight on purpose: a
// hung handshake against a bad host should fail fast rather than wedge the
// request. Async because of the DNS resolution.
async function makeClient({ host, port, secure, user, password, accessToken }) {
  const portNum = Number(port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new Error('Invalid IMAP port');
  }
  const { connectHost, servername } = await resolveSafeHost(host);
  const client = new ImapFlow({
    host: connectHost,
    port: portNum,
    secure: !!secure,
    auth: buildAuthConfig({ user, password, accessToken }),
    logger: false,          // never log — the auth blob contains the password/token
    socketTimeout: 20000,
    greetingTimeout: 10000,
    tls: servername ? { servername } : undefined,
  });
  // ImapFlow emits 'error' for socket drops (ECONNRESET, timeouts) after connect.
  // With no listener that is an uncaught exception, which exits the core. Record
  // it instead; callers rethrow it at their checkpoints (see throwIfDropped).
  client.on('error', (err) => { client.transportErr ??= err; });
  return client;
}

// A dropped socket ends an ImapFlow iterator quietly, so a fetch can look
// successful with no rows. Call this after each IMAP step to surface the drop.
function throwIfDropped(client) {
  if (client.transportErr) throw client.transportErr;
}

// Resolve a fresh Google OAuth access token for IMAP XOAUTH2 from the stored
// refresh token. Access tokens are short-lived (~1hr) so we always refresh
// rather than caching — the token endpoint call is cheap and this keeps us
// from ever holding a stale/expired token across requests.
//
// Prefer the user's own stored OAuth client (BYO — Google requires the SAME
// client that minted a refresh token to be used when refreshing it, this is
// not a preference) as an atomic pair — falling back to the server's hosted
// client only when NEITHER per-user field is present. This can't produce a
// mismatched clientId-from-one-client + clientSecret-from-another state, even
// if the vault somehow ends up with only one of the two fields set.
//
// Invariant this depends on: a per-user google.email.clientId/clientSecret
// pair exists ONLY while the current refreshToken was minted by that same
// BYO client. server/auth-routes.mjs's Google OAuth callback enforces this —
// it clears both fields the moment a HOSTED connect succeeds, so a former-BYO
// user who switches to hosted never keeps a stale, now-mismatched BYO client
// around (see the "clears stale per-user client fields" comment there).
export async function getGoogleAccessToken(db, userId) {
  const byoClientId = getSecret(db, userId, 'google.email.clientId');
  const byoClientSecret = getSecret(db, userId, 'google.email.clientSecret');
  const useByo = !!(byoClientId && byoClientSecret);
  const clientId = useByo ? byoClientId : config.googleClientId;
  const clientSecret = useByo ? byoClientSecret : config.googleClientSecret;
  const refreshToken = getSecret(db, userId, 'google.email.refreshToken');
  if (!refreshToken) throw new Error('Not signed in to Google — use Sign in with Google.');
  const { accessToken } = await refreshAccessToken({ clientId, clientSecret, refreshToken });
  return accessToken;
}

// Map ImapFlow / network failures to a human-readable message.
//
// CRITICAL: ImapFlow throws `new Error('Command failed')` for EVERY failed
// IMAP command (see imapflow's imap-flow.js) — `err.message` is ALWAYS that
// generic string. The real reason (auth failure, mailbox error, …) lives in
// the server's response text: `err.responseText` / `err.response.text`, with
// the command status in `err.responseStatus` and an `authenticationFailed`
// flag on connect/login errors. So we MUST inspect those fields, not just
// `err.message` — otherwise a Gmail "app-specific password required" surfaces
// to the user as the useless "Command failed". The server response text does
// not contain the password (imapflow logs the credential blob separately with
// redaction), so it is safe to surface.
// Exported for unit testing.
export function friendlyError(err) {
  const detail = err?.responseText || err?.response?.text || '';
  const raw = [err?.message, detail, err?.responseStatus].filter((s) => typeof s === 'string' && s).join(' ') || String(err || '');
  if (err?.authenticationFailed || /auth|login|credential|AUTHENTICATIONFAILED|app[- ]?specific password|application-specific password/i.test(raw)) {
    return 'IMAP login failed — check the address and app password (Gmail/Yahoo/iCloud require an app-specific password, and IMAP must be enabled)';
  }
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(raw)) {
    return 'Could not reach the IMAP server — check the host name';
  }
  if (/ECONNREFUSED|ETIMEDOUT|timeout|timed out/i.test(raw)) {
    return 'Connection to the IMAP server timed out — check host, port, and TLS';
  }
  // Prefer the server's own response text over imapflow's generic
  // "Command failed"; only fall back to that when there's nothing better.
  if (detail) return `IMAP error: ${detail}`;
  return err?.message || 'IMAP connection failed';
}

// Log out, falling back to a hard close when the socket is already gone.
async function closeClient(client) {
  try { await client.logout(); } catch { try { client.close(); } catch { /* already closed */ } }
}

// Connect, open the mailbox, read its size, and disconnect. Used by the
// client's "Test connection" button before it commits to a full fetch.
// Returns a small status object; throws a clean Error on any failure.
export async function testConnection({ host, port, secure, user, password, mailbox, accessToken }) {
  const box = mailbox || 'INBOX';
  let client;
  let lock;
  let timedOut = false;
  let killer;
  try {
    client = await makeClient({ host, port, secure, user, password, accessToken });
    killer = setTimeout(() => { timedOut = true; try { client.close(); } catch { /* */ } }, TEST_DEADLINE_MS);
    await client.connect();
    lock = await client.getMailboxLock(box);
    throwIfDropped(client);
    const status = client.mailbox || {};
    return { ok: true, mailbox: box, total: status.exists ?? 0, recent: 0 };
  } catch (err) {
    throw new Error(timedOut ? 'IMAP connection timed out' : friendlyError(err));
  } finally {
    // Release the lock and log out even if the body threw. Guard each step
    // so a cleanup failure (e.g. logout on an already-dropped socket) can't
    // mask the real error we're trying to surface.
    if (killer) clearTimeout(killer);
    if (lock) { try { lock.release(); } catch { /* already released */ } }
    if (client) await closeClient(client);
  }
}

// Resolve the search lower-bound date: reach back to the EARLIER of the
// forward-only high-water mark (`sinceISO`) and the `lookbackDays` window.
// This makes "Lookback days" actually govern how far a catch-up fetch reaches
// (the seen-ledger dedups anything already imported, so a wider window never
// re-imports old mail) — matching the documented UI behavior. When the
// high-water is older than the lookback window (a long gap between fetches),
// we reach back to it so no mail in the gap is missed.
// Exported for unit testing.
export function resolveSince({ sinceISO, lookbackDays }) {
  // Clamp server-side to 1..60 — never trust the client's bound.
  const raw = Number(lookbackDays);
  const days = Number.isFinite(raw) ? Math.min(60, Math.max(1, Math.round(raw))) : 7;
  const lookbackDate = new Date(Date.now() - days * 86400000);
  if (sinceISO) {
    const d = new Date(sinceISO);
    if (!Number.isNaN(d.getTime())) {
      return d.getTime() < lookbackDate.getTime() ? d : lookbackDate;
    }
  }
  return lookbackDate;
}

// Connect and return messages newer than the resolved `since`, optionally
// limited to unread and/or a sender substring. Two-phase to bound work:
//   1. cheap metadata pass (uid/size/message-id) — no bodies downloaded;
//      we drop any message already in `seenIds` HERE so we never spend
//      bandwidth re-downloading mail the user already imported, and so the
//      MAX_MESSAGES cap counts only NEW mail;
//   2. pick the newest MAX_MESSAGES that are also under MAX_SOURCE_BYTES,
//      then download + parse only those.
// Returns { messages, skipped: { oversize, overCap } } so the caller can
// report how much NEW mail we deliberately dropped (too big / over the cap).
// Empty inbox / no matches → { messages: [], skipped: { oversize: 0, overCap: 0 } }.
// Throws a clean Error on connect/auth fail.
export async function fetchRecentEmails({
  host, port, secure, user, password, mailbox,
  lookbackDays, sinceISO, unreadOnly, fromFilter, seenIds, accessToken, markSeen,
}) {
  const box = mailbox || 'INBOX';
  const since = resolveSince({ sinceISO, lookbackDays });

  // Build the dedup set once. Accept either a Set or an array (the route
  // passes an array straight from getEmailSeenIds). The id rule below MUST
  // match normalizeParsed's (`messageId || email-uid-<uid>`).
  const seen = seenIds instanceof Set ? seenIds : new Set(seenIds || []);

  // IMAP search criteria. `seen: false` = unread only; `from` is a substring
  // match the server runs. Empty filter → omitted (match all senders).
  const criteria = { since };
  if (unreadOnly) criteria.seen = false;
  const fromTrim = typeof fromFilter === 'string' ? fromFilter.trim() : '';
  if (fromTrim) criteria.from = fromTrim;

  let client;
  let lock;
  let timedOut = false;
  let killer;
  try {
    client = await makeClient({ host, port, secure, user, password, accessToken });
    killer = setTimeout(() => { timedOut = true; try { client.close(); } catch { /* */ } }, FETCH_DEADLINE_MS);
    await client.connect();
    lock = await client.getMailboxLock(box);

    const skipped = { oversize: 0, overCap: 0 };

    // Phase 1 — metadata only (no `source`, so no body bytes cross the wire).
    // We read the envelope's Message-ID here so we can drop already-seen mail
    // BEFORE the size filter and the MAX_MESSAGES slice — that way the cap
    // budgets NEW mail only and we never download a body we'd discard.
    const meta = [];
    for await (const msg of client.fetch(criteria, { uid: true, size: true, envelope: true, internalDate: true })) {
      const mid = msg.envelope?.messageId || `email-uid-${msg.uid}`;
      if (seen.has(mid)) continue;   // already imported on some device — skip entirely
      const when = msg.envelope?.date || msg.internalDate || null;
      meta.push({ uid: msg.uid, size: msg.size ?? 0, date: when ? new Date(when) : new Date(0) });
    }
    throwIfDropped(client);
    if (meta.length === 0) return { messages: [], skipped };

    // Newest first; keep those under the size bound; cap the count. Count what
    // we drop at each stage so the caller can surface "N too big, M over cap".
    meta.sort((a, b) => b.date - a.date);
    const underSize = meta.filter((m) => m.size <= MAX_SOURCE_BYTES);
    skipped.oversize = meta.length - underSize.length;
    const selected = underSize.slice(0, MAX_MESSAGES);
    skipped.overCap = underSize.length - selected.length;
    if (selected.length === 0) return { messages: [], skipped };

    // Phase 2 — download + parse the raw source for the selected uids only.
    const uidList = selected.map((m) => m.uid).join(',');
    const messages = [];
    for await (const msg of client.fetch(uidList, { uid: true, source: true }, { uid: true })) {
      const parsed = await simpleParser(msg.source);
      messages.push(normalizeParsed(parsed, msg.uid));
    }
    throwIfDropped(client);
    messages.sort((a, b) => new Date(b.date) - new Date(a.date));

    // Best-effort: mark the fetched messages as read (\Seen) so the user can
    // tell in their mail client what's been captured (anything still unread =
    // not yet fetched). Failure here must NOT fail the fetch — the messages are
    // already retrieved and will be turned into notes regardless.
    if (markSeen && uidList) {
      try { await client.messageFlagsAdd(uidList, ['\\Seen'], { uid: true }); } catch { /* best-effort */ }
    }

    return { messages, skipped };
  } catch (err) {
    throw new Error(timedOut ? 'IMAP fetch timed out' : friendlyError(err));
  } finally {
    if (killer) clearTimeout(killer);
    if (lock) { try { lock.release(); } catch { /* already released */ } }
    if (client) await closeClient(client);
  }
}
