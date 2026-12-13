// Tiny structured logger.  Writes one JSON object per line to stdout in
// production, a colorized human form in dev.  Designed to be drop-in
// for console.log-style call sites.
//
// Why JSON-per-line: it's the lingua franca for log aggregation (Loki,
// Datadog, even `jq | grep`).  Why not pino/winston: those bring a
// transitive-dep tree we don't need for a localhost server, and one
// of the project's stated values is "zero deps for the HTTP layer."

import { randomBytes } from 'crypto';
import { appendFileSync, statSync, renameSync, mkdirSync, fstatSync, ftruncateSync, readFileSync, constants as fsConstants } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { resolveDataLayout, getDataDirOverride } from './data-dir.mjs';

const LEVELS = { trace: 10, debug: 20, info: 30, warn: 40, error: 50 };
const isPretty = process.stdout.isTTY && !process.env.LLMIDE_LOG_JSON;
const minLevel = LEVELS[(process.env.LLMIDE_LOG_LEVEL || 'info').toLowerCase()] ?? LEVELS.info;

// File sink for warn+ lines. The Mac app supervises the Node server and only
// captures its stdout/stderr in an in-memory buffer — when the server crashes
// (uncaught_exception → process.exit(1)) that buffer is the ONLY record, and
// it's invisible outside the running app. Persisting warn/error to disk makes
// an intermittent backend crash diagnosable after the fact.
//
// Writes are SYNCHRONOUS on purpose: the uncaught-exception handler logs and
// then immediately process.exit(1)s, so an async/streamed write would never
// flush. appendFileSync guarantees the crash line hits disk before we exit.
//
// Default path sits next to the dev DB under <repo>/kb/. Override with
// LLMIDE_LOG_FILE=<path>, or LLMIDE_LOG_FILE='' / 'none' to disable.
const MAX_LOG_BYTES = 2 * 1024 * 1024; // rotate (single .old) past 2 MB
const FILE_MIN_LEVEL = LEVELS.warn;    // only persist warn + error
// R-034 #16: a hub has logrotate (desktop/src-tauri/resources/hub/logrotate) as its ONE rotator. Setting
// LLMIDE_LOG_ROTATE=external stops this sink's own size/startup rotation so the two never race.
const EXTERNAL_ROTATE = process.env.LLMIDE_LOG_ROTATE === 'external';
const logFilePath = resolveLogFile();
let _fileBytes = initialLogSize(logFilePath);

// Reset on each start: every backend launch begins with a fresh server.log so
// the live log never carries stale lines across restarts. The immediately
// prior run is preserved as `${logFilePath}.old` (the same single-backup scheme
// as the size cap below), so a crash from the last run stays diagnosable.
// Best-effort — a failure here must never block startup.
function rotateOnStartup() {
  if (EXTERNAL_ROTATE || !logFilePath || _fileBytes === 0) return; // nothing to roll over
  try { renameSync(logFilePath, `${logFilePath}.old`); } catch { /* ignore */ }
  _fileBytes = 0;
}
rotateOnStartup();

// stdout cap. In SSH server mode the desktop starts the core with `>>core.log 2>&1`, so every
// console line lands in a file that nothing else rotates, and a server core runs for weeks.
// LLMIDE_STDOUT_CAP_BYTES overrides the 10 MB cap (positive integer; tests use it).
// Only a regular file that was opened for append is capped: a pipe or TTY is never touched,
// and truncating a file without O_APPEND would leave the write offset past EOF and the next
// write would create a hole of NUL bytes. The open flags are read from /proc (Linux only; Node
// exposes no flags), so elsewhere the cap is off. shortcut: Linux-only, no cap on macOS dev
// runs; upgrade by reading fcntl(F_GETFL) if a non-Linux supervised log ever needs it.
const STDOUT_CAP_BYTES = (() => {
  const n = Number(process.env.LLMIDE_STDOUT_CAP_BYTES);
  return Number.isInteger(n) && n > 0 ? n : 10 * 1024 * 1024;
})();
const STDOUT_CHECK_EVERY = 200; // stat fd 1 once per 200 console writes, not per line
const STDOUT_IS_APPEND_FILE = (() => {
  try {
    if (!fstatSync(1).isFile()) return false;
    const m = /^flags:\s*([0-7]+)/m.exec(readFileSync('/proc/self/fdinfo/1', 'utf8'));
    return Boolean(m) && (parseInt(m[1], 8) & fsConstants.O_APPEND) !== 0;
  } catch { return false; }
})();
let _stdoutWrites = 0;

function capStdoutFile() {
  try {
    if (fstatSync(1).size <= STDOUT_CAP_BYTES) return;
    ftruncateSync(1, 0); // O_APPEND: the next write lands at the new end, and stderr shares this file
    process.stdout.write(format('warn', 'log cut at cap; earlier lines were dropped', { capBytes: STDOUT_CAP_BYTES }));
  } catch { /* never throw from logging */ }
}

function resolveLogFile() {
  // Same precedence as every other data location (core/data-dir.mjs):
  // LLMIDE_LOG_FILE > LLMIDE_DATA_DIR/server.log > extension/kb/server.log.
  try {
    // core/logger.mjs → repo root is one dir up from core/.
    const extensionDir = dirname(dirname(fileURLToPath(import.meta.url)));
    const root = dirname(extensionDir);
    return resolveDataLayout({
      env: process.env,
      root,
      legacyLogFile: join(extensionDir, 'kb', 'server.log'),
      isTest: Boolean(process.env.NODE_TEST_CONTEXT),
      dataDirOverride: getDataDirOverride(),
    }).logFile;
  } catch {
    return null;
  }
}

function initialLogSize(file) {
  if (!file) return 0;
  try { return statSync(file).size; } catch { return 0; }
}

// Append one already-formatted line to the log file, rotating once past the
// cap. Fully best-effort — a logging failure must never break the server, so
// every fs op is guarded and a failure just disables the sink for this line.
function writeToFile(line) {
  if (!logFilePath) return;
  try {
    if (!EXTERNAL_ROTATE && _fileBytes > MAX_LOG_BYTES) {
      try { renameSync(logFilePath, `${logFilePath}.old`); } catch { /* ignore */ }
      _fileBytes = 0;
    }
    if (_fileBytes === 0) {
      try { mkdirSync(dirname(logFilePath), { recursive: true }); } catch { /* ignore */ }
    }
    // Owner-only on creation: the log carries password-reset tokens, and a source-checkout run has no private data dir.
    appendFileSync(logFilePath, line, { mode: 0o600 });
    _fileBytes += Buffer.byteLength(line);
  } catch { /* sink disabled for this line — never throw from logging */ }
}

const COLORS = {
  trace: '\x1b[90m',
  debug: '\x1b[36m',
  info:  '\x1b[32m',
  warn:  '\x1b[33m',
  error: '\x1b[31m',
  reset: '\x1b[0m',
  dim:   '\x1b[2m',
};

function format(level, msg, fields) {
  const ts = new Date().toISOString();
  if (!isPretty) {
    return JSON.stringify({ ts, level, msg, ...(fields || {}) }) + '\n';
  }
  const c = COLORS[level] || '';
  const parts = [`${COLORS.dim}${ts}${COLORS.reset}`, `${c}${level.padEnd(5)}${COLORS.reset}`, msg];
  if (fields) {
    const trimmed = { ...fields };
    if (trimmed.requestId) parts.push(`${COLORS.dim}[${trimmed.requestId}]${COLORS.reset}`);
    delete trimmed.requestId;
    const rest = Object.keys(trimmed);
    if (rest.length > 0) {
      parts.push(`${COLORS.dim}${JSON.stringify(trimmed)}${COLORS.reset}`);
    }
  }
  return parts.join(' ') + '\n';
}

// A broken stdout/stderr pipe must NEVER crash the server. The Node server is
// supervised by the Mac app, which reads the child's stdout/stderr into an
// in-app buffer; when that pipe breaks or stops being drained (app backgrounded,
// pipe buffer full, app quit), the next write emits EPIPE. Without an 'error'
// listener that EPIPE becomes an uncaughtException → process.exit(1) — i.e. a
// broken LOG pipe was tearing the whole server down (observed: repeated
// "write EPIPE" uncaught_exception crashes → backend flapping). Swallow EPIPE
// (and EBADF/ERR_STREAM_DESTROYED from a closed pipe); re-throw anything truly
// unexpected so real stream bugs still surface.
const _BENIGN_STREAM_ERRS = new Set(['EPIPE', 'EBADF', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_WRITE_AFTER_END']);
for (const s of [process.stdout, process.stderr]) {
  try { s.on('error', (err) => { if (!_BENIGN_STREAM_ERRS.has(err?.code)) throw err; }); } catch { /* ignore */ }
}

function log(level, msg, fields, { persist = false } = {}) {
  const lvl = LEVELS[level];
  // Persist warn+ to the on-disk crash log ALWAYS — independent of the console
  // minLevel — so a crash line survives even if the console is quieted, and is
  // readable after the supervising app exits. Always JSON so it stays greppable.
  // `persist` forces the same for a sub-warn line: see `logger.audit`.
  if (lvl >= FILE_MIN_LEVEL || persist) {
    writeToFile(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...(fields || {}) }) + '\n');
  }
  if (lvl < minLevel) return;
  const stream = lvl >= LEVELS.warn ? process.stderr : process.stdout;
  // Belt-and-braces against a synchronous throw on a broken pipe (the async
  // 'error' listener above handles the deferred case). Never let logging throw.
  try {
    if (STDOUT_IS_APPEND_FILE && ++_stdoutWrites % STDOUT_CHECK_EVERY === 0) capStdoutFile();
    stream.write(format(level, msg, fields));
  } catch { /* broken pipe — see above */ }
}

export const logger = {
  trace: (msg, fields) => log('trace', msg, fields),
  debug: (msg, fields) => log('debug', msg, fields),
  info:  (msg, fields) => log('info',  msg, fields),
  warn:  (msg, fields) => log('warn',  msg, fields),
  error: (msg, fields) => log('error', msg, fields),
  /**
   * An `info`-level line that is ALSO persisted to the on-disk log.
   *
   * For the handful of events whose whole purpose is to be auditable after the
   * fact — "did this actually happen?" — where a `warn` would be a lie because
   * nothing is wrong. The file sink is otherwise warn+, so an `info` line only
   * ever reached stdout, which the Mac app swallows into an in-memory buffer;
   * `project_memory` claimed in its own comment to make "is memory working?"
   * answerable from the log, and it was not: `grep project_memory server.log`
   * returned nothing no matter what happened.
   *
   * Use sparingly — every audit line competes with crash lines for the 2 MB
   * rotation budget.
   */
  audit: (msg, fields) => log('info', msg, fields, { persist: true }),
  child: (bound) => ({
    trace: (msg, fields) => log('trace', msg, { ...bound, ...(fields || {}) }),
    debug: (msg, fields) => log('debug', msg, { ...bound, ...(fields || {}) }),
    info:  (msg, fields) => log('info',  msg, { ...bound, ...(fields || {}) }),
    warn:  (msg, fields) => log('warn',  msg, { ...bound, ...(fields || {}) }),
    error: (msg, fields) => log('error', msg, { ...bound, ...(fields || {}) }),
  }),
};

/**
 * A request URL safe to log: the values of query parameters that carry a credential (an OAuth callback's `code`, a
 * token or secret) are replaced, so a log file in a backup or bug report holds no live authorization code. OAuth
 * `state` is redacted on auth paths only; issue filters use `?state=open` and must stay readable in `/kb/issues`.
 */
export function urlForLog(url) {
  const raw = String(url ?? '');
  const path = raw.split(/[?#]/, 1)[0];
  const state = /^\/(?:auth|oauth2?)(?:\/|$)/i.test(path) ? '|state' : '';
  return raw.replace(
    new RegExp(`([?&;](?:code|token|access_token|refresh_token|id_token|client_secret|password|api_key|key${state})=)[^&;#]*`, 'gi'),
    '$1[redacted]');
}

export function newRequestId() {
  // Short request IDs — long enough to disambiguate a busy minute,
  // short enough to fit cleanly in log lines.  Encoded base16 so they
  // survive being grep'd without escape tricks.
  return randomBytes(6).toString('hex');
}
