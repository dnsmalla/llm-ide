// The Node runtime that ships inside the desktop app: an OFFICIAL Node.js LTS binary,
// pinned by version and SHA-256 (node-pin.json), downloaded from nodejs.org and
// verified twice, fail closed:
//   1. the archive's SHA-256 must equal the value pinned in this repo, and
//   2. it must equal the line for that file in nodejs.org's SHASUMS256.txt for the pinned
//      version (a pin edited without checking, or a swapped mirror, both fail).
// Only the `node` executable and node's LICENSE are taken from the archive: npm, npx,
// corepack, headers and docs never reach the app. Homebrew/distro node is never used
// (it links shared libraries that do not exist inside an app).
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const PIN = JSON.parse(readFileSync(join(import.meta.dirname, 'node-pin.json'), 'utf8'));
export const DIST_BASE = process.env.LLMIDE_NODE_DIST_BASE || 'https://nodejs.org/dist';

export const hostTarget = () => `${process.platform}-${process.arch}`;
export const isWindowsTarget = (target) => target.startsWith('win32-');
export const nodeFileName = (target) => (isWindowsTarget(target) ? 'node.exe' : 'node');

/** Pin entry for a `<platform>-<arch>` target (Node's process names), or a thrown error. */
export function pinFor(target, pin = PIN) {
  const t = pin.targets[target];
  if (!t) throw new Error(`no pinned Node runtime for target "${target}" (have: ${Object.keys(pin.targets).join(', ')})`);
  return t;
}

/** The sha256 recorded for `file` in a SHASUMS256.txt body, or null. */
export function shasumFor(shasumsText, file) {
  for (const line of String(shasumsText).split('\n')) {
    const m = /^([0-9a-f]{64})\s+\*?(\S+)\s*$/.exec(line.trim());
    if (m && m[2] === file) return m[1];
  }
  return null;
}

/** Throws unless `actual` equals the pinned hash AND the published hash. */
export function verifyHashes({ file, actual, pinned, published }) {
  if (actual !== pinned) throw new Error(`${file}: sha256 ${actual} does not match the pinned ${pinned} (refusing)`);
  if (!published) throw new Error(`${file}: not listed in SHASUMS256.txt for v${PIN.version} (refusing)`);
  if (published !== pinned) throw new Error(`${file}: pinned sha256 ${pinned} differs from nodejs.org's ${published}; fix node-pin.json (refusing)`);
}

export function sha256File(path) {
  return new Promise((ok, fail) => {
    const h = createHash('sha256');
    createReadStream(path).on('data', (d) => h.update(d)).on('end', () => ok(h.digest('hex'))).on('error', fail);
  });
}

/** A download that failed; its message is one sentence for the person, never a stack trace. */
export class DownloadError extends Error {}

/**
 * One sentence for a failed download: the host, the reason (the error code when there is one) and what to do.
 * NOTE: fetch() throws a bare TypeError("fetch failed") whose `cause` holds the code (ENOTFOUND, ECONNRESET,
 * ETIMEDOUT, a certificate error...), so the cause is read here instead of being printed as a stack.
 *
 * @param {string} url The URL that failed.
 * @param {{ cause?: { code?: string, message?: string }, message?: string, status?: number }} error The thrown
 *   error, or `{ status }` for an HTTP answer that was not OK.
 * @param {string} [version] The pinned Node version, for the sentence.
 * @returns {string} The sentence.
 */
export function downloadFailureMessage(url, error, version = PIN.version) {
  let host = url;
  try { host = new URL(url).host; } catch { /* keep the raw text when it is not a URL */ }
  const cause = error?.cause ?? {};
  const reason = cause.code || (error?.status ? `HTTP ${error.status}` : null) || cause.message || error?.message || 'unknown error';
  return `Could not download Node ${version} from ${host} (${reason}). Check the network or proxy and run the build again.`;
}

async function getOrExplain(url) {
  try {
    return await fetch(url, { redirect: 'follow' });
  } catch (error) {
    throw new DownloadError(downloadFailureMessage(url, error));
  }
}

// NOTE: The archive is written to `<file>.part-<pid>` only after the whole body arrived, then renamed into place, so an
// interrupted download never leaves a short file under the name the cache check looks for.
async function download(url, dest) {
  const res = await getOrExplain(url);
  if (!res.ok) throw new DownloadError(downloadFailureMessage(url, { status: res.status }));
  let bytes;
  try {
    bytes = Buffer.from(await res.arrayBuffer());
  } catch (error) {
    throw new DownloadError(downloadFailureMessage(url, error));
  }
  // NOTE: The temporary name carries the pid, so two builds sharing the cache never write the same file. A rename
  // that loses the race is not an error: the other build's file is complete (rename is atomic), and the caller
  // verifies its hash before use, so the verified file is what gets used.
  const tmp = `${dest}.part-${process.pid}`;
  writeFileSync(tmp, bytes);
  try {
    renameSync(tmp, dest);
  } catch (error) {
    rmSync(tmp, { force: true });
    if (!existsSync(dest)) throw error;
  }
}

// A leftover from a killed build names the pid that made it. The pid is dead when signalling it fails with ESRCH;
// EPERM means it is alive under another user, so it is left alone too.
export function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/**
 * Removes unpack folders and temporary archives that a dead build left in the cache. Only plain entries whose name
 * carries a pid that is no longer running are removed; symlinks are never followed or removed, and nothing outside
 * `cache` is touched.
 *
 * @param {string} cache The cache folder.
 * @returns {string[]} Names removed.
 */
export function sweepLeftovers(cache) {
  const removed = [];
  for (const entry of readdirSync(cache, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const unpacked = /^unpacked-.+-(\d+)$/.exec(entry.name);
    const partial = /\.part-(\d+)$/.exec(entry.name);
    const match = unpacked && entry.isDirectory() ? unpacked : partial && entry.isFile() ? partial : null;
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid === process.pid || isProcessAlive(pid)) continue;
    rmSync(join(cache, entry.name), { recursive: true, force: true });
    removed.push(entry.name);
  }
  return removed;
}

/**
 * Downloads (cached by verified hash) and unpacks the pinned runtime for `target`.
 * Returns `{ node, license, version, sha256 }`: paths to the extracted executable and
 * LICENSE, in a fresh directory under `cacheDir`.
 */
export async function fetchNodeRuntime(target, { cacheDir } = {}) {
  const entry = pinFor(target);
  const cache = resolve(cacheDir || process.env.LLMIDE_NODE_CACHE || join(tmpdir(), 'llmide-node-cache'));
  mkdirSync(cache, { recursive: true });
  sweepLeftovers(cache);
  const archive = join(cache, entry.file);
  const base = `${DIST_BASE}/v${PIN.version}`;

  const shasumsUrl = `${base}/SHASUMS256.txt`;
  const shasumsResponse = await getOrExplain(shasumsUrl);
  if (!shasumsResponse.ok) throw new DownloadError(downloadFailureMessage(shasumsUrl, { status: shasumsResponse.status }));
  const shasums = await shasumsResponse.text();

  if (!existsSync(archive)) await download(`${base}/${entry.file}`, archive);
  let actual = await sha256File(archive);
  if (actual !== entry.sha256) {
    // A corrupt or tampered cache entry: delete it once and re-download before giving up.
    rmSync(archive, { force: true });
    await download(`${base}/${entry.file}`, archive);
    actual = await sha256File(archive);
  }
  try {
    verifyHashes({ file: entry.file, actual, pinned: entry.sha256, published: shasumFor(shasums, entry.file) });
  } catch (e) {
    rmSync(archive, { force: true });
    throw e;
  }

  // Extract into its own new empty directory; scripts run from elsewhere (never from inside it).
  // Per-process, like the archive's temporary name, so two builds never unpack into the same folder.
  const out = join(cache, `unpacked-${target}-${PIN.version}-${process.pid}`);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const top = entry.file.replace(/\.(tar\.gz|zip)$/, '');
  // The unpacked folder (about 100 MB) is removed by release() once installNode has copied the binary out. The exit
  // hook covers early exits; a build killed outright leaves it for sweepLeftovers on the next run.
  const release = () => rmSync(out, { recursive: true, force: true });
  process.once('exit', release);
  if (isWindowsTarget(target)) {
    if (process.platform === 'win32') {
      // The paths ride in environment variables: with -Command, PowerShell does not bind trailing arguments to $args
      // (the first Windows release run failed "LiteralPath ... is null or empty").
      execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', 'Expand-Archive -LiteralPath $env:LLMIDE_NODE_ZIP -DestinationPath $env:LLMIDE_NODE_OUT -Force'], { stdio: 'inherit', env: { ...process.env, LLMIDE_NODE_ZIP: archive, LLMIDE_NODE_OUT: out } });
    } else {
      execFileSync('unzip', ['-q', archive, `${top}/node.exe`, `${top}/LICENSE`, '-d', out], { stdio: 'inherit' });
    }
    return { node: join(out, top, 'node.exe'), license: join(out, top, 'LICENSE'), version: PIN.version, sha256: actual, release };
  }
  execFileSync('tar', ['-xzf', archive, '-C', out, `${top}/bin/node`, `${top}/LICENSE`], { stdio: 'inherit' });
  return { node: join(out, top, 'bin', 'node'), license: join(out, top, 'LICENSE'), version: PIN.version, sha256: actual, release };
}

/** Copies the runtime into `<coreDir>/node/` (executable bit set). Returns the staged node path. */
export function installNode(runtime, coreDir, target) {
  const dir = join(coreDir, 'node');
  mkdirSync(dir, { recursive: true });
  const out = join(dir, nodeFileName(target));
  copyFileSync(runtime.node, out);
  if (!isWindowsTarget(target)) chmodSync(out, 0o755);
  if (runtime.license && existsSync(runtime.license)) copyFileSync(runtime.license, join(dir, 'LICENSE-node.txt'));
  return out;
}
