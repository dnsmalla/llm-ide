// Centralized server configuration.  Every value that varies between
// dev / staging / prod (bind address, secrets, feature flags) lives
// here, sourced from environment variables.  Defaults are safe for
// local development; production deployments MUST override the
// security-relevant ones (LLMIDE_JWT_SECRET, LLMIDE_VAULT_KEY).
//
// We deliberately don't pull a dotenv library — we read process.env
// directly and let the deployer use whatever .env loader they prefer
// (docker-compose env_file, systemd EnvironmentFile, k8s ConfigMap...).

import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { resolveDataLayout, getDataDirOverride } from './data-dir.mjs';
import { loadDevSecrets } from './dev-secrets.mjs';
import { legacyTripwire } from './legacy-tripwire.mjs';
import { sha256Hex } from './values.mjs';
import { parseOriginAllowlist } from './host-api-origins.mjs';
import { loadPinnedExtensionIds } from './extension-origins.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

function envStr(name, fallback) {
  const v = process.env[name];
  return (typeof v === 'string' && v.length > 0) ? v : fallback;
}

function envInt(name, fallback) {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Whether self-registration is open. Closed by LLMIDE_DISABLE_REGISTRATION=1 (prod default) and by
 * hub mode (LLMIDE_HUB=1 — ADR 0021: members join by invite only, `POST /auth/register` accepts an
 * invite while closed). Remote mode (LLMIDE_ALLOW_REMOTE=1) closes it too unless
 * LLMIDE_ALLOW_REMOTE_REGISTRATION=1 is also set: every member runs within the grants in `members`,
 * but an open registration on a network-reachable server still lets any peer become a member.
 */
export function computeRegistrationOpen(prod, env = process.env) {
  const flag = (n) => /^(1|true|yes|on)$/i.test(env[n] ?? '');
  if (flag('LLMIDE_HUB')) return false;
  const disabled = env.LLMIDE_DISABLE_REGISTRATION !== undefined
    ? flag('LLMIDE_DISABLE_REGISTRATION')
    : prod; // prod default closed, dev default open
  if (disabled) return false;
  if (flag('LLMIDE_ALLOW_REMOTE')) return flag('LLMIDE_ALLOW_REMOTE_REGISTRATION');
  return true;
}

function envBool(name, fallback) {
  const v = process.env[name];
  if (v === undefined) return fallback;
  return /^(1|true|yes|on)$/i.test(v);
}

// Like envInt, but clamps to [min, max] instead of letting an operator typo
// (e.g. LLMIDE_MEM_TOTAL_CHARS=0) silently zero out a whole feature. Warns
// on stderr so a clamp is visible rather than a mystery regression.
function envIntClamped(name, fallback, min, max) {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.min(max, Math.max(min, n));
  if (clamped !== n) {
    console.warn(`[config] ${name}=${n} out of range [${min}, ${max}], clamped to ${clamped}`);
  }
  return clamped;
}

// --- Feature set (LLMIDE_FEATURES) ---------------------------------------
//
// The desktop host passes the user's ENABLED feature list to the core it
// spawns (desktop/src-tauri/src/prefs.rs), so the server stops loading and
// serving what the app has switched off. Keys are the feature ids the retired
// Swift app also used; agent_chat cannot be excluded, so it is always in the set. Unset / empty = every feature (null), which is also what
// the Chrome-extension-only setup and every pre-existing deployment get.
export const FEATURE_KEYS = Object.freeze([
  'agent_chat', 'file_explorer', 'code_graph_3d', 'gantt_issues',
  'terminal', 'doc_gen', 'mobile_sync', 'auto_tasks',
]);

// The feature dependency closure: a hand-typed list naming one of these
// without file_explorer means that feature is off too, so the server must not
// keep serving it either.
const FEATURE_REQUIRES = Object.freeze({
  code_graph_3d: ['file_explorer'],
  gantt_issues:  ['file_explorer'],
  doc_gen:       ['file_explorer'],
});

// A Set whose mutators throw. Object.freeze alone does not stop Set#add, and
// the set is shared process-wide (config is frozen), so a stray mutation would
// silently change what every later request sees.
function readOnlySet(values) {
  const set = new Set(values);
  const refuse = () => { throw new TypeError('config.features is read-only'); };
  Object.defineProperties(set, { add: { value: refuse }, delete: { value: refuse }, clear: { value: refuse } });
  return Object.freeze(set);
}

/**
 * Parse an LLMIDE_FEATURES value.
 *
 * @param {string|undefined} raw comma-separated enabled feature keys
 * @param {(line: string) => void} [warn] sink for the one-line warnings
 * @returns {ReadonlySet<string>|null} null = every feature; else the enabled
 *   keys (agent_chat always included, file_explorer closure applied)
 */
export function parseFeatures(raw, warn = console.warn) {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const requested = raw.split(',').map((s) => s.trim()).filter(Boolean);
  const unknown = requested.filter((k) => !FEATURE_KEYS.includes(k));
  if (unknown.length > 0) {
    warn(`[config] LLMIDE_FEATURES: ignoring unknown feature key(s) ${unknown.join(', ')} (known: ${FEATURE_KEYS.join(', ')})`);
  }
  const enabled = new Set(['agent_chat', ...requested.filter((k) => FEATURE_KEYS.includes(k))]);
  const dropped = [...enabled].filter((k) => (FEATURE_REQUIRES[k] || []).some((dep) => !enabled.has(dep)));
  if (dropped.length > 0) {
    for (const k of dropped) enabled.delete(k);
    warn(`[config] LLMIDE_FEATURES: disabling ${dropped.join(', ')} — each requires file_explorer, which is not enabled`);
  }
  return readOnlySet(enabled);
}

// The per-process test DB (see `dbPath` below) is removed when the test
// process exits, so `npm test` leaves nothing behind in the temp dir.
const TEST_DB_PATH = process.env.NODE_TEST_CONTEXT && !process.env.LLMIDE_DB_PATH
  ? path.join(os.tmpdir(), `llmide-test-${process.pid}.db`)
  : null;
if (TEST_DB_PATH) {
  process.once('exit', () => {
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.rmSync(TEST_DB_PATH + suffix, { force: true }); } catch { /* best effort */ }
    }
  });
}

// Every per-install data location, resolved once (core/data-dir.mjs documents
// the precedence: individual env vars > test isolation > LLMIDE_DATA_DIR >
// the repo kb default). The boot migration may have forced the repo kb.
const IS_TEST_RUN = Boolean(process.env.NODE_TEST_CONTEXT);
const DATA_LAYOUT = resolveDataLayout({
  env: process.env,
  root: ROOT,
  legacyLogFile: path.join(ROOT, 'extension', 'kb', 'server.log'),
  testDbPath: TEST_DB_PATH,
  isTest: IS_TEST_RUN,
  dataDirOverride: getDataDirOverride(),
});
const MAIN_DB_PATH = DATA_LAYOUT.dbPath;
// agent.db removal at test exit, like the main test DB.
if (IS_TEST_RUN && !process.env.LLMIDE_AGENT_DB_PATH) {
  process.once('exit', () => {
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.rmSync(DATA_LAYOUT.agentDbPath + suffix, { force: true }); } catch { /* best effort */ }
    }
  });
}

// --- Secrets -------------------------------------------------------------
//
// JWT_SECRET signs access + refresh tokens.  VAULT_KEY derives per-user
// data keys for the credential vault.  Both must be high-entropy and
// stable across server restarts (rotating them invalidates all sessions
// and stored secrets respectively).
//
// In dev we auto-generate and persist them under `kb/.dev-secrets.json`
// — convenient, but never use this path in production.  Production
// must set the env vars explicitly so secrets live in the deployment
// platform's secret store, not on disk in the repo directory.

// Dev secrets: the system data dir when one is set (the boot migration moves
// the legacy file there), else <repo>/kb. See core/dev-secrets.mjs.
const LEGACY_DEV_SECRETS_FILE = path.join(ROOT, 'kb', '.dev-secrets.json');
function persistedDevSecrets() {
  // A test run never reads or writes a real secrets file (it used to create
  // <repo>/kb/.dev-secrets.json); each process gets throwaway in-memory keys.
  if (IS_TEST_RUN) return loadDevSecrets({ primaryFile: '', ephemeral: true });
  // The repo kb was moved to the app data dir: resolving secrets here would
  // create a fresh key file in the old location. Refuse before any file I/O.
  if (!DATA_LAYOUT.dataDir) {
    const trip = legacyTripwire({ root: ROOT, env: process.env });
    if (trip?.refuse) throw new Error(trip.message);
  }
  const primaryFile = DATA_LAYOUT.dataDir
    ? path.join(DATA_LAYOUT.dataDir, '.dev-secrets.json')
    : LEGACY_DEV_SECRETS_FILE;
  return loadDevSecrets({ primaryFile, legacyFile: LEGACY_DEV_SECRETS_FILE });
}

// LLMIDE_BACKUP_KEEP: how many server backups to keep (kb/backup-retention.mjs).
// An integer, at least 1; anything else means the default of 2.
export function backupKeepFromEnv(raw, hub = false) {
  // A hub is a shared install: keep a week of nightly copies instead of two, unless the operator says otherwise.
  if (raw === undefined || raw === null || String(raw).trim() === '') return hub ? 7 : 2;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 2;
  return Math.max(1, Math.floor(n));
}

// Whether the server may delete old backups (kb/backup-retention.mjs). Never in
// the repo-kb layout: there the backup directory is the checkout's kb/backups,
// which holds the pre-move copies and anything else a person put there. In the
// system layout it is the data dir's own backups/. In a custom layout (an
// explicit LLMIDE_DB_PATH) only an explicit LLMIDE_BACKUP_DIR plus an explicit
// LLMIDE_BACKUP_KEEP opt in.
export function backupPrunePolicy({ location, backupDirSet, keepSet }) {
  if (location === 'repo-kb') return { prune: false, reason: 'repo-kb layout never prunes' };
  if (location === 'system') return { prune: true, reason: 'system data dir backups/' };
  if (backupDirSet && keepSet) return { prune: true, reason: 'explicit LLMIDE_BACKUP_DIR and LLMIDE_BACKUP_KEEP' };
  return { prune: false, reason: 'custom layout without explicit LLMIDE_BACKUP_DIR and LLMIDE_BACKUP_KEEP' };
}

const isProd = (envStr('NODE_ENV', 'development') === 'production');

/**
 * A secret systemd exposes as a credential instead of an environment variable (R-034 #1):
 * `LoadCredential=name:/path` makes it readable at `$CREDENTIALS_DIRECTORY/name`, not in
 * `/proc/<pid>/environ`. Missing/invalid files fall through to the env/dev path.
 */
function credentialSecret(name) {
  const dir = envStr('CREDENTIALS_DIRECTORY');
  if (!dir) return null;
  try {
    const v = fs.readFileSync(path.join(dir, name), 'utf8').trim();
    return v || null;
  } catch {
    return null;
  }
}

let _jwtSecret = envStr('LLMIDE_JWT_SECRET') || credentialSecret('jwt-secret');
let _vaultKey  = envStr('LLMIDE_VAULT_KEY') || credentialSecret('vault-key');

if (!_jwtSecret || !_vaultKey) {
  if (isProd) {
    throw new Error(
      'LLMIDE_JWT_SECRET and LLMIDE_VAULT_KEY must be set in production (or loaded as systemd credentials). ' +
      'Generate with `node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'base64url\'))"`.'
    );
  }
  const dev = persistedDevSecrets();
  _jwtSecret = _jwtSecret || dev.jwtSecret;
  _vaultKey  = _vaultKey  || dev.vaultKey;
}

if (_jwtSecret.length < 32 || _vaultKey.length < 32) {
  throw new Error('LLMIDE_JWT_SECRET and LLMIDE_VAULT_KEY must each be at least 32 chars');
}

// Optional previous JWT secret for zero-downtime rotation.
// To rotate:
//   1. Set LLMIDE_JWT_SECRET_PREVIOUS = current LLMIDE_JWT_SECRET
//   2. Set LLMIDE_JWT_SECRET           = new secret
//   3. Deploy — new tokens signed with new key; old tokens still verified
//      against previous key until they expire (LLMIDE_ACCESS_TTL_SEC, 15 min default)
//   4. After one TTL window, clear LLMIDE_JWT_SECRET_PREVIOUS
const _jwtSecretPrevious = envStr('LLMIDE_JWT_SECRET_PREVIOUS');
if (_jwtSecretPrevious && _jwtSecretPrevious.length < 32) {
  throw new Error('LLMIDE_JWT_SECRET_PREVIOUS must be at least 32 chars if set');
}

// Bcrypt cost guard.  Too low and online password cracking becomes
// feasible (cost 8 = ~25 ms = trivially crackable); too high and
// register/login wall-clock balloons (cost 14 = ~1.5s, painful).
// 10 is the modern floor for non-trivial deployments, 14 is the
// comfortable ceiling for an interactive auth path.
const _bcryptCost = envInt('LLMIDE_BCRYPT_COST', 12);
if (_bcryptCost < 10 || _bcryptCost > 14) {
  throw new Error(`LLMIDE_BCRYPT_COST must be between 10 and 14 (got ${_bcryptCost})`);
}

// Host API v1 listener switches, read once so hostApiMode and the flags cannot disagree.
const HUB_MODE = envBool('LLMIDE_HUB', false);
const HOST_API_TLS = process.env.LLMIDE_HOST_API_TLS === '1';
const HOST_API_HUB = process.env.LLMIDE_HOST_API_HUB === '1';
const HOST_API_DEV = process.env.LLMIDE_HOST_API_DEV === '1' && process.env.NODE_ENV !== 'production';

export const config = Object.freeze({
  env:          isProd ? 'production' : envStr('NODE_ENV', 'development'),
  isProd,

  // Server
  host:         envStr('LLMIDE_HOST', '127.0.0.1'),
  port:         envInt('LLMIDE_PORT', 3456),
  // Explicit opt-in required to bind a non-loopback address. The server has
  // no built-in TLS, so binding 0.0.0.0 without this flag is a fail-closed
  // startup error (see server.mjs listen handler).
  allowRemote:  envBool('LLMIDE_ALLOW_REMOTE', false),
  // 8 MB default matches .env.example and is large enough for a 1-hour
  // meeting transcript (~3 MB) plus JSON framing headroom.
  bodyLimitMB:  envInt('LLMIDE_BODY_LIMIT_MB', 8),
  trustProxy:   envBool('LLMIDE_TRUST_PROXY', false),

  // Enabled features (see parseFeatures above): null = all. Parsed once here
  // so routing, /health and ENDPOINTS all read the same set.
  features:     parseFeatures(process.env.LLMIDE_FEATURES),

  // Host API v1 development listener (server/host-api-listener.mjs): never in production.
  hostApiDev:           HOST_API_DEV,
  hostApiToolApprovals: process.env.LLMIDE_HOST_API_TOOL_APPROVALS === '1',
  hostApiChatClear:     process.env.LLMIDE_HOST_API_CHAT_CLEAR === '1',
  hostApiTls:           HOST_API_TLS,
  hostApiHub:           HOST_API_HUB,
  hostApiFingerprintFile: envStr('LLMIDE_HOST_API_FINGERPRINT_FILE', ''),
  hostApiPublicUrl:     envStr('LLMIDE_HUB_PUBLIC_URL', ''),
  hostApiWebOrigins:    parseOriginAllowlist(process.env.LLMIDE_HOST_API_WEB_ORIGINS, console.warn),
  // The one v1 listener: 'tls' (pinned, every interface) wins over 'dev' (plaintext loopback); 'off' starts nothing.
  hostApiMode:          HOST_API_HUB ? 'hub' : HOST_API_TLS ? 'tls' : HOST_API_DEV ? 'dev' : 'off',

  // Team Hub mode (ADR 0021): LLMIDE_HUB=1. H1 only closes registration here (computeRegistrationOpen)
  // and switches a no-invite registration's defaults to read-only / 20 USD; the rest of hub mode is H2.
  hub:                  HUB_MODE,
  // Hub-only: the folder a new project may be created under. Unset = no confinement (local install).
  projectsRoot:         envStr('LLMIDE_PROJECTS_ROOT', ''),
  // One-time first-owner token, written only for the setup window (Phase 2 P2.6). Empty = no bootstrap.
  bootstrapToken:       envStr('LLMIDE_BOOTSTRAP_TOKEN', ''),
  // The operator declares that the only thing in front of a non-loopback hub bind is a TLS terminator
  // (nginx, Caddy). server.mjs refuses to boot a hub on any other interface without it.
  tlsTerminated:        envBool('LLMIDE_TLS_TERMINATED', false),

  // Self-Heal incident capture (routes/self-heal.mjs): the Tauri host passes LLMIDE_SELF_HEAL=1 by default in a debug
  // build, and in a release build only when the person explicitly opted in (self_heal::enabled). Off: /kb/self-heal/*
  // answers 404 feature_disabled and nothing is recorded.
  selfHeal:             process.env.LLMIDE_SELF_HEAL === '1' && !isProd,

  // In-flight v2 chat turns allowed at once, process-wide (routes/agent-v2.mjs): the engine starts SDK
  // subprocesses and model calls, and a hub's shared host must not start unbounded work. A turn that cannot
  // get a slot in time is refused 429 BUSY. LLMIDE_MAX_TURNS=1 serialises every turn.
  maxConcurrentTurns:   envIntClamped('LLMIDE_MAX_TURNS', 8, 1, 64),

  // Loop agent runs one member may have in progress at once (routes/loop-agent.mjs). Each run starts an agent
  // subprocess, so a member firing parallel runs must not take every slot; the answer is 429 BUSY before anything starts.
  maxLoopRuns:          envIntClamped('LLMIDE_MAX_LOOP_RUNS', 6, 1, 32),

  // Import the v2 chat engine + Agent SDK right after listen (server.mjs) so
  // the first chat turn does not pay ~200 ms of module loading; boot itself
  // never loads them. LLMIDE_ENGINE_PREWARM=0 skips it — module-count and
  // boot-time measurements set it so they see boot cost only.
  enginePrewarm: envBool('LLMIDE_ENGINE_PREWARM', true),

  // Database
  // Under the Node test runner (it sets NODE_TEST_CONTEXT in every test
  // process) a test that forgets LLMIDE_DB_PATH gets a per-process temp DB,
  // never the live repo-root kb/data.db: one such test wrote rows into the
  // live DB on every `npm test` and applied migrations to it from a second
  // process. An explicit LLMIDE_DB_PATH still wins.
  dbPath:       MAIN_DB_PATH,
  // agent.db: agent-run history, retention and storage (kb/agent-db.mjs).
  agentDbPath:  DATA_LAYOUT.agentDbPath,
  // Global per-install data (core/data-dir.mjs). dataDir is null in the repo
  // kb layout; dataLocation is 'system' | 'repo-kb' for /health.
  dataDir:      DATA_LAYOUT.dataDir,
  dataLocation: DATA_LAYOUT.location,
  backupDir:    DATA_LAYOUT.backupDir,
  // Newest server backups kept; older data-<unix>.db files in backupDir are deleted.
  backupKeep:   backupKeepFromEnv(process.env.LLMIDE_BACKUP_KEEP, HUB_MODE),
  backupPrune:  backupPrunePolicy({
    location: DATA_LAYOUT.location,
    backupDirSet: Boolean(envStr('LLMIDE_BACKUP_DIR')),
    keepSet: (process.env.LLMIDE_BACKUP_KEEP ?? '').trim() !== '',
  }),
  agentSdkDir:  DATA_LAYOUT.agentSdkDir,
  logFile:      DATA_LAYOUT.logFile,

  // Auth
  jwtSecret:    _jwtSecret,
  jwtIssuer:    envStr('LLMIDE_JWT_ISSUER', 'llmide'),
  accessTokenTTLSec:  envInt('LLMIDE_ACCESS_TTL_SEC',  15 * 60),         // 15 min
  refreshTokenTTLSec: envInt('LLMIDE_REFRESH_TTL_SEC', 30 * 24 * 60 * 60), // 30 days
  bcryptCost:   _bcryptCost,

  // Vault
  vaultKey:     _vaultKey,

  // Slack hosted OAuth app (connectors/slack-oauth.mjs). LLM-IDE owns ONE Slack
  // App registration — these are the app's own client id/secret, never
  // per-user, never in the vault. Optional: /auth/slack/start returns a
  // clear "not configured" error when unset instead of proceeding with
  // undefined credentials.
  slackClientId:     envStr('LLMIDE_SLACK_CLIENT_ID'),
  slackClientSecret: envStr('LLMIDE_SLACK_CLIENT_SECRET'),

  // Gmail hosted OAuth app (connectors/google-oauth.mjs). LLM-IDE owns ONE
  // Google Cloud OAuth client (Testing-mode) — these are the app's own
  // client id/secret, never per-user, never in the vault. Optional:
  // /auth/google/start falls back to per-request BYO credentials (the
  // existing bring-your-own path) when unset, and returns a clear
  // "not configured" error only if BOTH the request has no BYO body
  // AND this is unset.
  googleClientId:     envStr('LLMIDE_GOOGLE_CLIENT_ID'),
  googleClientSecret: envStr('LLMIDE_GOOGLE_CLIENT_SECRET'),

  // JWT rotation support
  jwtSecretPrevious: _jwtSecretPrevious || null,

  // Logging
  logLevel:     envStr('LLMIDE_LOG_LEVEL', isProd ? 'info' : 'debug'),
  logJson:      envBool('LLMIDE_LOG_JSON', isProd),

  // Registration
  // Defaults to CLOSED in production (NODE_ENV=production) — a new
  // deployment should not accept arbitrary self-registrations until the
  // operator explicitly opens it.  In dev/test the default is open so
  // first-run setup still works without extra env vars.
  // Set LLMIDE_DISABLE_REGISTRATION=0 to re-open in prod, or
  // LLMIDE_DISABLE_REGISTRATION=1 to force-close in dev.
  // Remote mode (LLMIDE_ALLOW_REMOTE=1) additionally closes it unless
  // LLMIDE_ALLOW_REMOTE_REGISTRATION=1 — see computeRegistrationOpen.
  registrationOpen: computeRegistrationOpen(isProd, process.env),
  // Single-owner mode (a server core, set by the desktop's SSH START script): once an owner account exists,
  // a registration without an invite is refused. Read with registrationOpen by selfRegistrationOpen (server/users.mjs).
  registrationSingleOwner: envBool('LLMIDE_REGISTRATION_SINGLE_OWNER', false),

  // CORS — comma-separated list of allowed origins beyond the always-
  // accepted chrome-extension://* / localhost / 127.0.0.1 set.
  extraCorsOrigins: envStr('LLMIDE_CORS_ORIGINS', '').split(',').map((s) => s.trim()).filter(Boolean),
  // Extra Host header names accepted by the loopback Host check (server/host-allowlist.mjs normalises them), e.g. a reverse
  // proxy name in front of a local core. Loopback names are always accepted; hub/remote mode skips the check.
  allowedHosts: envStr('LLMIDE_ALLOWED_HOSTS', '').split(',').map((s) => s.trim()).filter(Boolean),
  // chrome-extension origin pin from <dataDir>/extension-ids.json (core/extension-origins.mjs); null = any extension.
  pinnedExtensionIds: loadPinnedExtensionIds(DATA_LAYOUT.dataDir),

  // Replayed conversation history (the removed classic loop; now the Mac's history packer). Sized in CHARS,
  // not turns: the old fixed "last 8 turns" window was blown by tool-call
  // round-trips (each one appends a synthetic result turn plus a reply), so a
  // multi-step task lost the user's original request after ~4 steps and the
  // agent forgot what it was doing.
  //
  // `promptBudgetChars` is the ceiling for the WHOLE composed prompt and must
  // stay under runClaude's hard 500 000-char throw (providers/runtime.mjs) — the
  // history budget is whatever that leaves after the system prompt and the user
  // message, so history can never be the thing that fails a turn.
  history: Object.freeze({
    promptBudgetChars: envIntClamped('LLMIDE_HISTORY_PROMPT_BUDGET', 460_000, 20_000, 490_000),
    maxChars:          envIntClamped('LLMIDE_HISTORY_MAX_CHARS',     240_000,  1_000, 490_000),
    perTurnChars:      envIntClamped('LLMIDE_HISTORY_PER_TURN_CHARS', 24_000,    200, 240_000),
  }),

  // Repo-grounding memory block (graphkit/memory.mjs + memory-writer.mjs).
  // Tunable so an operator can trade prompt-token budget against grounding
  // depth without a rebuild.
  //
  // Two DIFFERENT chat-memory budgets, deliberately decoupled so the store can
  // be large without every prompt paying for all of it:
  //   • `chatStoreChars` — how much chat-memory.md may hold ON DISK. Shared by
  //     the writer's file cap AND the reader's read cap so the two can never
  //     drift: reading a file at less than its write cap slices a bullet in
  //     half, and a drift there previously dropped half the curated facts
  //     silently.
  //   • `chatInjectChars` — how much of that store may be INLINED into one
  //     prompt. The reader ranks facts against the current question
  //     (selectChatMemoryFacts) and packs only the most relevant ones into this
  //     room. Keeps the legacy LLMIDE_MEM_CHAT_FILE_CHARS env name.
  memory: Object.freeze({
    perFileChars:    envIntClamped('LLMIDE_MEM_PER_FILE_CHARS',    6_000,   200,    50_000),
    totalChars:      envIntClamped('LLMIDE_MEM_TOTAL_CHARS',      40_000,   500,   200_000),
    maxRepos:        envIntClamped('LLMIDE_MEM_MAX_REPOS',             2,     1,        20),
    chatInjectChars: envIntClamped('LLMIDE_MEM_CHAT_FILE_CHARS',  16_000,   500,    50_000),
    chatStoreChars:  envIntClamped('LLMIDE_MEM_CHAT_STORE_CHARS', 200_000, 1_000, 2_000_000),
    maxFacts:        envIntClamped('LLMIDE_MEM_MAX_FACTS',         1_000,     1,    20_000),
  }),
});

// Tiny config-summary helper for boot-time logging.  Never includes the
// actual secrets — only their digests so you can verify config drift
// without exposing the values themselves.
export function configSummary() {
  const digest = (s) => sha256Hex(s).slice(0, 8);
  return {
    env: config.env,
    host: config.host,
    port: config.port,
    dbPath: config.dbPath,
    jwtSecretDigest: digest(config.jwtSecret),
    vaultKeyDigest:  digest(config.vaultKey),
    accessTokenTTLSec: config.accessTokenTTLSec,
    registrationOpen: config.registrationOpen,
    registrationSingleOwner: config.registrationSingleOwner,
    features: config.features ? [...config.features].sort() : null,
  };
}
