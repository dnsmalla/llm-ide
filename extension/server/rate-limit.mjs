// Tiny in-memory rate limiter.  Token bucket per route name.  Designed
// to protect:
//   - LLM endpoints from a runaway client looping faster than Claude
//     can respond, which would queue up subprocesses unbounded
//   - Dispatch endpoints from accidentally creating duplicate tickets
//     during a panic-clicked retry storm
//   - The KB ingest path from chrome.storage write loops
//
// Single-process, single-host: this is fine for a localhost server.
// Each bucket holds `capacity` tokens, refilled at `refillRate` per
// second.  A request consumes one token; if none available, the
// limiter returns the seconds the caller should wait.

// Bounded bucket cache.  Without a cap, a hostile or just churn-heavy
// scope key (random userIds, IPs from a botnet) would let the Map
// grow unbounded.  We use a simple FIFO cap — when full, the oldest
// inserted bucket is evicted.  This is fine because an evicted
// scope's next request gets a fresh full bucket, which is more
// permissive than ideal but never less safe.
const MAX_BUCKETS = 50_000;
const buckets = new Map();
// Track which unknown profile names we've already warned about so the
// log doesn't spam on every request to an unconfigured endpoint.
const _warnedProfiles = new Set();

function getBucket(name, capacity, refillRate) {
  const now = Date.now();
  let b = buckets.get(name);
  if (!b) {
    b = { tokens: capacity, capacity, refillRate, lastRefill: now };
    if (buckets.size >= MAX_BUCKETS) {
      // Map iteration is insertion-ordered → first key is the LRU entry
      // (we re-insert on every access, see below, so insertion order ==
      // recency order).  Evicting the first key removes the least-recently-
      // used scope rather than an arbitrary old one — prevents an attacker
      // from evicting a targeted user's bucket by flooding with unique keys.
      const lru = buckets.keys().next().value;
      if (lru !== undefined) buckets.delete(lru);
    }
    buckets.set(name, b);
    return b;
  }
  // Refill based on time since last access.
  const elapsedSec = (now - b.lastRefill) / 1000;
  if (elapsedSec > 0) {
    b.tokens = Math.min(b.capacity, b.tokens + elapsedSec * b.refillRate);
    b.lastRefill = now;
  }
  // Re-insert to move this key to the end of insertion order (= MRU).
  // This makes the Map behave as an LRU cache: eviction always removes
  // the least-recently-used scope, not just the oldest-created one.
  buckets.delete(name);
  buckets.set(name, b);
  return b;
}

// Pre-defined buckets per route family.  Keep these conservative —
// the user can ask faster from the UI but the buckets give back-pressure.
const PROFILES = {
  // Big LLM jobs — generate-plan, generate-code, analyze-risks,
  // extract-entities.  Claude CLI is the bottleneck anyway; the bucket
  // exists to reject obvious mashing.
  llm:        { capacity: 3, refillRate: 1 / 30 }, // ~1 every 30s, burst 3

  // Chat agent turns — /agent/v2/stream (the former /code-assist route is gone). Split out of
  // `llm` because a chat turn is not one request per user action: the Mac
  // engine starts turns on its own (auto-continue rounds 0.8 s apart, up to
  // 8; a "(continue)" follow-up after every auto-run tool; queue drains), so
  // a single Bypass-mode plan routinely sends 4+ requests inside 30 s. At
  // `llm`'s burst of 3 the 4th met a 429 and failed the plan midway — and it
  // also shared that budget with generate-plan/analyze-risks. Turns cannot
  // pile up regardless: the server holds one in-flight turn per chat
  // (TURN_IN_PROGRESS), so this bucket only has to stop a runaway client.
  agentTurn:  { capacity: 12, refillRate: 1 / 5 }, // ~1 every 5s, burst 12

  // Cheap LLM jobs — chat, generate-questions, generate-notes.
  llmFast:    { capacity: 6, refillRate: 1 / 5 },  // ~1 every 5s, burst 6

  // External-API write paths — dispatch + PR + Slack.  Slow + bursty.
  dispatch:   { capacity: 4, refillRate: 1 / 10 }, // ~1 every 10s, burst 4

  // Read paths against external APIs (outcome polling).  Higher cap
  // because they're idempotent.
  outcomePoll:{ capacity: 6, refillRate: 1 / 30 }, // ~1 every 30s, burst 6

  // KB writes from the local UI (ingest, review, plan-task update).
  kbWrite:    { capacity: 30, refillRate: 5 },     // 5/sec, burst 30

  // Live caption appends — the Chrome extension posts captions in small
  // batches every ~2 s.  The cap is generous enough for a fast speaker
  // (30-burst, then 5/sec steady) but still stops a runaway loop from
  // filling the in-memory ring buffer faster than it can be consumed.
  liveAppend: { capacity: 30, refillRate: 5 },     // 5/sec, burst 30

  // Applied to any profile name tryConsume does not recognize. Before this
  // existed an unknown name FAILED OPEN — a route whose profile was typo'd
  // or never added ran unthrottled forever, with only a one-line warning to
  // show for it. Tight enough that a runaway loop is still stopped, loose
  // enough that a config gap degrades to back-pressure rather than an outage.
  unknownFallback: { capacity: 10, refillRate: 1 },
};

// Rate limits are scoped to (profile, scope) — the scope is typically a
// userId so user A bursting on /generate-plan doesn't starve user B.
// For unauthenticated routes (login/register) callers can pass the
// remote IP as the scope to limit drive-by abuse.
export function tryConsume(profileName, scope = 'global', tokens = 1) {
  let profile = PROFILES[profileName];
  if (!profile) {
    // Unknown profile — log once so a newly-added endpoint that forgot
    // its rate-limit entry is visible in the server logs, then FAIL SAFE
    // onto the conservative fallback bucket (still keyed by the unknown
    // name, so two typo'd routes don't share one bucket).
    if (!_warnedProfiles.has(profileName)) {
      _warnedProfiles.add(profileName);
      process.stderr.write(JSON.stringify({ level: 'warn', msg: 'rate_limit_unknown_profile', profile: profileName, note: 'throttled with unknownFallback — add it to PROFILES' }) + '\n');
    }
    profile = PROFILES.unknownFallback;
  }
  // The token bench's fake server (same triple guard as benchFakeEngineEnabled:
  // env var + --bench-fake argv + not production) fires dozens of canned turns
  // per run; the real 1-per-5s refill made each run sit ~100 s waiting out
  // 429s, which stretched `npm test` and invited stalls. No model is called.
  if (profileName === 'agentTurn' && process.env.LLMIDE_BENCH_FAKE === '1'
      && process.argv.includes('--bench-fake') && process.env.NODE_ENV !== 'production') {
    return { ok: true, remaining: 1_000_000, refund: () => {} };
  }
  const key = `${profileName}::${scope}`;
  const b = getBucket(key, profile.capacity, profile.refillRate);
  if (b.tokens >= tokens) {
    b.tokens -= tokens;
    // `refund` hands the token back. For a route that REFUSED the request
    // without doing the work the bucket budgets for — agent-v2's 409 turn
    // lock is the case that needed it: the Mac client retries a 409 up to
    // four times after Stop, and with `llm` at capacity 3 those retries
    // alone drained the bucket, so the user's next real turn met a 429 with
    // a 30 s refill behind it. One-shot, and capped at capacity, so a route
    // cannot mint tokens by calling it twice.
    let refunded = false;
    const refund = () => {
      if (refunded) return;
      refunded = true;
      b.tokens = Math.min(b.capacity, b.tokens + tokens);
    };
    return { ok: true, remaining: Math.floor(b.tokens), refund };
  }
  const need = tokens - b.tokens;
  const retryAfterSec = Math.ceil(need / b.refillRate);
  return { ok: false, retryAfterSec };
}

/** Non-consuming check (does not take a token). */
export function tryPeek(profileName, scope = 'global') {
  const profile = PROFILES[profileName] || PROFILES.unknownFallback;
  const b = getBucket(`${profileName}::${scope}`, profile.capacity, profile.refillRate);
  if (b.tokens >= 1) return { ok: true };
  return { ok: false, retryAfterSec: Math.ceil((1 - b.tokens) / b.refillRate) };
}

// Shared bucket for login + refresh — keyed by remote IP.
// 10-burst then 1/sec to absorb a password-manager fill without
// blocking the UI, but still stop credential-stuffing loops.
PROFILES.authPublic = { capacity: 10, refillRate: 1 };

// Failed-login bucket, keyed by normalized email. Charged ONLY on a failed password, so a
// correct login is not held at zero by someone else's spray; 10 burst, then one guess per 30 s
// (~3k/day). The per-IP authPublic bucket still applies on top.
PROFILES.authEmailFail = { capacity: 10, refillRate: 1 / 30 };
// Hard block for one email from one IP. A spray from one address cannot lock the account out
// from another address, and a correct password is never pre-blocked by the looser email bucket.
PROFILES.authEmailIpFail = { capacity: 10, refillRate: 1 / 30 };

// Signed-in password checks (/auth/me/password, /auth/me/delete), keyed by user id. Each attempt runs a
// synchronous bcrypt compare that blocks the event loop, and a stolen access token must not get unlimited
// online guesses, so: 5 burst, then one attempt per 30 s.
PROFILES.passwordCheck = { capacity: 5, refillRate: 1 / 30 };

// Failed Chrome-extension pairing codes, one bucket for the whole core (/auth/pair has no account to key on). A
// guess cannot be tied to a code, so this is the brute-force guard: 100 wrong codes burst, then one per 6 s. With
// codes of 40 bits, a 10-minute life and single use, that is still infeasible. The bucket is reset when the owner
// issues a new code (resetRateLimit), so a shared-loopback lockout can always be cleared from the desktop app.
PROFILES.pairFail = { capacity: 100, refillRate: 100 / 600 };

/**
 * Forget one bucket so its next request starts from full. Used only when a caller that already proved the right
 * to decide (the owner, issuing a new pairing code) clears a lockout it caused or can recover from. Never called
 * from a request that the bucket is meant to throttle.
 *
 * @param {string} profileName A profile key of PROFILES.
 * @param {string} scope The scope the bucket was charged under.
 */
export function resetRateLimit(profileName, scope, db) {
  const key = `${profileName}::${scope}`;
  buckets.delete(key);
  // The persisted row would be restored by loadBuckets on the next boot.
  try { db?.prepare('DELETE FROM rate_limit_buckets WHERE key = ?').run(key); } catch { /* table/db missing or closed */ }
}

// Tighter dedicated bucket for account registration.
// 3 burst (covers a mistype/retry flow) then 1 per 60 s per IP.
// Registration is infrequent by design; spam registrations create
// real DB rows so the cost of being too permissive is higher here.
PROFILES.authRegister = { capacity: 3, refillRate: 1 / 60 };

// Test/utility hook — used by the test suite to reset state between
// scenarios.  Production never calls this.
export function _resetForTests() {
  buckets.clear();
}

// ---------------------------------------------------------------------------
// Persistence — save / load bucket state to SQLite so a server restart
// doesn't give every client a free full-burst window.
// ---------------------------------------------------------------------------

// Buckets older than this are considered stale and dropped on load.
const STALE_MS = 24 * 60 * 60 * 1000;

/**
 * Persist the current in-memory bucket state to the database.
 * Called on the auth-GC interval and on graceful shutdown.
 *
 * @param {import('better-sqlite3').Database} db
 */
export function saveBuckets(db) {
  if (!db || buckets.size === 0) return;
  const now = Date.now();
  const upsert = db.prepare(`
    INSERT INTO rate_limit_buckets (key, tokens, capacity, refill_rate, last_refill, saved_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      tokens      = excluded.tokens,
      capacity    = excluded.capacity,
      refill_rate = excluded.refill_rate,
      last_refill = excluded.last_refill,
      saved_at    = excluded.saved_at
  `);
  const tx = db.transaction(() => {
    for (const [key, b] of buckets) {
      upsert.run(key, b.tokens, b.capacity, b.refillRate, b.lastRefill, now);
    }
  });
  tx();
}

/**
 * Restore bucket state from the database on server startup.
 * Stale rows (> 24 h old) are discarded so a long-offline server
 * doesn't restore a cache full of exhausted buckets.
 *
 * @param {import('better-sqlite3').Database} db
 */
export function loadBuckets(db) {
  if (!db) return;
  const cutoff = Date.now() - STALE_MS;
  // Prune stale rows first.
  try {
    db.prepare('DELETE FROM rate_limit_buckets WHERE saved_at < ?').run(cutoff);
  } catch { /* table may not exist yet on very first boot — migration handles it */ }
  let rows;
  try {
    rows = db.prepare('SELECT * FROM rate_limit_buckets').all();
  } catch {
    return; // table doesn't exist yet
  }
  const now = Date.now();
  for (const row of rows) {
    // The CURRENT profile shape wins over what was persisted: getBucket
    // never re-reads capacity/refill for a live bucket, so a row saved under
    // yesterday's numbers (or under unknownFallback, before the profile was
    // added) would otherwise pin the old limit for up to STALE_MS.
    const profile = PROFILES[String(row.key).split('::')[0]] ?? PROFILES.unknownFallback;
    // Re-compute elapsed time since the row was saved and add any
    // tokens that would have accumulated — so a server that was down
    // for 30 minutes doesn't resume with a fully drained bucket.
    const elapsedSinceSave = (now - row.saved_at) / 1000;
    const refilled = Math.min(
      profile.capacity,
      row.tokens + elapsedSinceSave * profile.refillRate,
    );
    buckets.set(row.key, {
      tokens:     refilled,
      capacity:   profile.capacity,
      refillRate: profile.refillRate,
      lastRefill: now,
    });
  }
}
