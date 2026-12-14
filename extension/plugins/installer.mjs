// Plugin installer — takes a zip-encoded plugin bundle, validates it,
// and atomically moves it into the per-user plugins directory.
//
// Pipeline (all best-effort, every error returns an envelope rather
// than throwing into the route handler):
//
//   1. Write the uploaded bytes to a fresh temp file.
//   2. Reject if file size > MAX_ZIP_BYTES.
//   3. Reject if the zip listing (via `unzip -l`) reveals path
//      traversal entries (../, absolute paths, symlinks).
//   4. Extract via `unzip -o -qq` into a temp staging directory.
//   5. Locate the manifest — `plugin.json`, or a vendor
//      `.claude-plugin/plugin.json` / `.codex-plugin/plugin.json` —
//      at the archive root or inside a single top-level subdirectory
//      (the common shape when users zip a folder).
//   6. Re-parse the manifest with the same validator the runtime
//      uses; refuse on any error.
//   7. Move the staged folder atomically into
//      `<pluginDir>/<manifest.name>/`. If a folder with that name
//      already exists, the caller controls overwrite via `replace`.
//   8. Returns the validated plugin metadata so the caller can
//      surface it in the response.
//
// Security:
//
//   - No URL fetching server-side — clients upload the bytes. This
//     was a deliberate decision to avoid SSRF surface.
//   - Path-traversal check happens on the unzip listing BEFORE
//     extraction. Symlinks in zips are rejected (-s would create
//     them; we list first so we never invoke -s implicitly).
//   - The temp dir lives under os.tmpdir() — outside the plugin
//     dir until validation passes — so even a half-extracted bad
//     archive can't be observed by the runtime.
//   - Plugin name is derived from the validated manifest, not the
//     zip filename, so an attacker can't pick the install path.

import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm, rename, lstat, readdir, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { defaultPluginDir, loadPlugins } from './loader.mjs';
import { beginTrustCheck, finishTrustCheck } from './import-trust.mjs';

const MAX_ZIP_BYTES = 5 * 1024 * 1024; // 5 MB
// Caps on what extraction may write: a few KB of zeros can declare gigabytes.
const MAX_ZIP_ENTRIES = 5000;
const MAX_ZIP_EXPANDED_BYTES = 50 * 1024 * 1024; // 50 MB
const UNZIP_TIMEOUT_MS = 30_000;

function runCmd(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    const proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
    const timer = setTimeout(() => {
      if (done) return;
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    }, UNZIP_TIMEOUT_MS);
    proc.stdout.on('data', (b) => { stdout += b.toString('utf8'); });
    proc.stderr.on('data', (b) => { stderr += b.toString('utf8'); });
    proc.on('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: err.message });
    });
    proc.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

function isUnsafePath(entry) {
  // Reject path traversal, absolute paths, and any entry whose
  // canonical form would escape the staging directory.
  if (entry.startsWith('/')) return true;
  if (entry.startsWith('\\')) return true;
  if (entry.includes('..')) return true;
  // Windows drive letters
  if (/^[a-zA-Z]:[\\/]/.test(entry)) return true;
  return false;
}

async function listZipEntries(zipPath) {
  // `unzip -Z1` outputs one entry per line, no archive header. We use
  // that mode because the default `unzip -l` adds counts + headers
  // we'd have to skip.
  const r = await runCmd('unzip', ['-Z1', '--', zipPath]);
  if (r.code !== 0) {
    return { error: `Could not read zip (unzip exited ${r.code}): ${r.stderr.slice(0, 200)}` };
  }
  const entries = r.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  return { entries };
}

// Shared by the pre-extraction (declared) and post-extraction (real) checks, so both refuse with one message.
function capError(entryCount, expandedBytes) {
  if (entryCount > MAX_ZIP_ENTRIES) return `zip has ${entryCount} entries; the limit is ${MAX_ZIP_ENTRIES}`;
  if (expandedBytes > MAX_ZIP_EXPANDED_BYTES) return `zip uncompressed size exceeds ${MAX_ZIP_EXPANDED_BYTES / (1024 * 1024)} MB`;
  return null;
}

/**
 * Parse `unzip -Z` (zipinfo short listing) output into `{ mode, size }` per entry.
 * Entry rows are "<attributes> <version> <host> <size> <flag> <method> <date> <name>", e.g.
 * "-rw-r--r--  3.0 unx 5 tx stor ..." (Unix host) or "-rw-a--  2.0 fat 1234 b- defN ..." (DOS host,
 * 7-character attribute string). Header and footer lines do not match the row shape.
 * Fails closed: a row count that differs from the name listing means an entry went unread.
 * @param {string} stdout - the `unzip -Z` output
 * @param {number} expectedCount - entries the name listing (`unzip -Z1`) returned
 * @returns {{rows: {mode: string, size: number}[]} | {error: string}}
 */
export function parseZipDetails(stdout, expectedCount) {
  const rows = [];
  for (const line of stdout.split('\n')) {
    const match = /^(\S+)\s+\d+\.\d+\s+\S+\s+(\d+)\s/.exec(line);
    if (!match) continue;
    const size = Number(match[2]);
    if (!Number.isSafeInteger(size)) return { error: 'Could not read zip entry sizes' };
    rows.push({ mode: match[1], size });
  }
  if (rows.length !== expectedCount) {
    return { error: `Could not read every zip entry (${rows.length} of ${expectedCount}); refusing the archive` };
  }
  return { rows };
}

// Long listing (`unzip -Z`): each entry's attributes and uncompressed size, which the name-only
// `-Z1` listing does not carry. Read before extraction so a symlink or an oversized archive is
// refused before anything is written.
async function listZipDetails(zipPath, expectedCount) {
  const r = await runCmd('unzip', ['-Z', '--', zipPath]);
  if (r.code !== 0) {
    return { error: `Could not read zip (unzip exited ${r.code}): ${r.stderr.slice(0, 200)}` };
  }
  return parseZipDetails(r.stdout, expectedCount);
}

// Manifest candidates, own format first (a package carrying BOTH is an
// own-format plugin — the loader enforces the same precedence). The returned
// `manifestDir` is always the plugin ROOT, never the `.claude-plugin/` dir
// the manifest happens to live in.
const MANIFESTS = ['plugin.json', join('.claude-plugin', 'plugin.json'), join('.codex-plugin', 'plugin.json')];

async function findManifest(stagingDir) {
  // The zip might carry its manifest at root, OR inside a single top-level
  // dir (which is how `Compress with Finder` and `zip -r foo.zip my-plugin/`
  // both produce archives). Prefer root; fall back to the single subdir.
  for (const rel of MANIFESTS) {
    if (existsSync(join(stagingDir, rel))) return { manifestDir: stagingDir };
  }
  const entries = await readdir(stagingDir, { withFileTypes: true });
  // Dot-dirs don't count toward "single": a vendor package whose only
  // top-level entry is `.claude-plugin/` has its ROOT at the archive root,
  // and __MACOSX is Finder debris that would otherwise break the count.
  const dirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== '__MACOSX');
  if (dirs.length === 1) {
    for (const rel of MANIFESTS) {
      if (existsSync(join(stagingDir, dirs[0].name, rel))) {
        return { manifestDir: join(stagingDir, dirs[0].name) };
      }
    }
  }
  return { error: 'plugin manifest not found at zip root or in a single top-level directory (plugin.json, .claude-plugin/plugin.json, or .codex-plugin/plugin.json)' };
}

/**
 * Walk the extracted tree with lstat (links are never followed) and report what actually landed:
 * whether any symlink exists (zip-slip via a link whose target escapes staging), the real file
 * bytes, and the entry count. Declared sizes in the archive are the author's claim; this is the check.
 * `unreadable` is set when a directory cannot be listed, so the caller fails closed.
 * @param {string} dir - extraction directory
 * @returns {Promise<{symlink: boolean, bytes: number, entries: number, unreadable: boolean}>}
 */
export async function scanExtracted(dir) {
  const result = { symlink: false, bytes: 0, entries: 0, unreadable: false };
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try { entries = await readdir(cur, { withFileTypes: true }); } catch { result.unreadable = true; continue; }
    for (const e of entries) {
      result.entries += 1;
      if (e.isSymbolicLink()) { result.symlink = true; continue; }
      if (e.isDirectory()) { stack.push(join(cur, e.name)); continue; }
      if (e.isFile()) result.bytes += (await lstat(join(cur, e.name))).size;
    }
  }
  return result;
}

/**
 * Install a plugin from raw zip bytes.
 *
 * @param {Buffer} zipBytes — the uploaded archive
 * @param {object} opts
 * @param {boolean} [opts.replace] — overwrite an existing plugin with the same name
 * @param {string} [opts.pluginDir] — install root, defaults to platform standard
 * @param {string} [opts.expectName] — the plugin an update means to replace;
 *   a package whose manifest names another plugin is refused (409, `code:
 *   'NAME_MISMATCH'`) before anything is installed, so an update can never
 *   overwrite a different plugin
 * @returns {Promise<{ok: true, plugin: {...}} | {error: string, status?: number}>}
 */
export async function installFromZip(zipBytes, {
  replace = false, pluginDir = defaultPluginDir(), trust, removeBackup = rm, expectName,
} = {}) {
  if (!Buffer.isBuffer(zipBytes)) {
    return { error: 'expected Buffer bytes', status: 400 };
  }
  if (zipBytes.length === 0) {
    return { error: 'empty zip', status: 400 };
  }
  if (zipBytes.length > MAX_ZIP_BYTES) {
    return { error: `zip exceeds ${MAX_ZIP_BYTES} bytes`, status: 413 };
  }

  // Stage 1: write to temp file so unzip can read it. We DON'T pipe
  // into unzip's stdin because unzip needs to seek the archive.
  const stageRoot = await mkdtemp(join(tmpdir(), 'plugin-install-'));
  const zipPath = join(stageRoot, 'plugin.zip');
  const extractDir = join(stageRoot, 'extracted');
  await mkdir(extractDir, { recursive: true });
  await writeFile(zipPath, zipBytes);

  try {
    // Stage 2: list entries, reject any unsafe ones BEFORE extracting.
    const listing = await listZipEntries(zipPath);
    if (listing.error) return { error: listing.error, status: 400 };
    if (listing.entries.length === 0) return { error: 'zip is empty', status: 400 };
    for (const entry of listing.entries) {
      if (isUnsafePath(entry)) {
        return { error: `unsafe path in zip: ${entry}`, status: 400 };
      }
    }

    // Stage 2b: refuse symlinks, entry floods and zip bombs BEFORE extracting. Extracting first
    // lets a symlink entry redirect a later entry's write outside staging, and the declared
    // sizes are the only bound on what extraction could write.
    const details = await listZipDetails(zipPath, listing.entries.length);
    if (details.error) return { error: details.error, status: 400 };
    if (details.rows.some((row) => row.mode.startsWith('l'))) {
      return { error: 'zip contains symbolic links — not permitted in plugins', status: 400 };
    }
    const declaredBytes = details.rows.reduce((sum, row) => sum + row.size, 0);
    const declaredCapError = capError(listing.entries.length, declaredBytes);
    if (declaredCapError) return { error: declaredCapError, status: 400 };

    // Stage 3: extract. -o = overwrite within staging (safe — fresh
    // dir), -qq = quiet.
    const ex = await runCmd('unzip', ['-o', '-qq', '--', zipPath, '-d', extractDir]);
    if (ex.code !== 0) {
      return { error: `unzip failed (${ex.code}): ${ex.stderr.slice(0, 200)}`, status: 400 };
    }

    // Stage 3b: post-extraction scan (defence in depth). The declared sizes above are the archive
    // author's claim, so the real bytes and entries are counted here. `unzip -Z1` reports entry
    // NAMES only, so a safe-named symlink whose target escapes staging must be caught by this
    // walk. Plugins have no legitimate reason to include links, and a link is a confused-deputy
    // read path through the manifest loader. On a cap breach the extracted tree is removed.
    const scan = await scanExtracted(extractDir);
    if (scan.symlink) {
      return { error: 'zip contains symbolic links — not permitted in plugins', status: 400 };
    }
    const realCapError = scan.unreadable ? 'could not read the extracted zip' : capError(scan.entries, scan.bytes);
    if (realCapError) {
      await rm(extractDir, { recursive: true, force: true }).catch(() => {});
      return { error: realCapError, status: 400 };
    }

    // Stage 4: locate the manifest.
    const located = await findManifest(extractDir);
    if (located.error) return { error: located.error, status: 400 };

    // Stage 5: validate manifest by trying to load JUST this dir
    // through the same code path the runtime uses. We point the
    // loader at a single-plugin staging tree.
    const validationRoot = await mkdtemp(join(tmpdir(), 'plugin-validate-'));
    try {
      // Move (rename) staged manifest dir to a clean root for the
      // loader. Move rather than copy — atomic and faster.
      const intoValidate = join(validationRoot, 'candidate');
      await rename(located.manifestDir, intoValidate);
      const loaded = loadPlugins({ pluginDir: validationRoot });
      if (loaded.warnings.length > 0) {
        return {
          error: `validation failed: ${loaded.warnings.join('; ')}`,
          status: 400,
        };
      }
      if (loaded.plugins.size === 0) {
        return { error: 'manifest did not produce a valid plugin', status: 400 };
      }
      const [plugin] = loaded.plugins.values();

      if (expectName && plugin.name !== expectName) {
        return {
          error: `plugin source now provides '${plugin.name}', not '${expectName}'`,
          status: 409,
          code: 'NAME_MISMATCH',
        };
      }

      // Stage 6: move into the real plugin dir. If a plugin with the
      // same name exists, refuse unless `replace`.
      await mkdir(pluginDir, { recursive: true });
      const finalDir = join(pluginDir, plugin.name);
      const existed = existsSync(finalDir);
      if (existed && !replace) {
        return {
          error: `plugin '${plugin.name}' is already installed; set replace=true to overwrite`,
          status: 409,
        };
      }
      // Snapshot right before the swap: validation passed and the name is known.
      const token = trust ? beginTrustCheck(finalDir, { hash: trust.hash }) : null;
      let backupToRemove = null;
      if (existed) {
        // Rename existing to a backup first so we can roll back on
        // the subsequent rename failure.
        // Dot-prefixed so the loader skips it if the removal below fails.
        const backup = join(pluginDir, `.${plugin.name}.bak-${Date.now()}`);
        await rename(finalDir, backup);
        try {
          await rename(intoValidate, finalDir);
        } catch (err) {
          // Restore the old version
          await rename(backup, finalDir).catch(() => {});
          return { error: `move failed: ${err.message}`, status: 500 };
        }
        backupToRemove = backup;
      } else {
        await rename(intoValidate, finalDir);
      }
      // Reset trust the moment the new copy is live, BEFORE any cleanup that
      // could throw: a failed cleanup must never leave old grants in force.
      const trustReset = token
        ? finishTrustCheck(token, { ok: true, clearTrust: trust.clearTrust, clearMcpConsents: trust.clearMcpConsents })
        : false;
      if (backupToRemove) {
        await removeBackup(backupToRemove, { recursive: true, force: true }).catch(() => {});
      }

      // Returns the validated subset the routes layer will surface.
      return {
        ok: true,
        plugin: {
          name: plugin.name,
          version: plugin.version,
          displayName: plugin.displayName,
          description: plugin.description,
          author: plugin.author,
          skillCount: plugin.skillFiles.length,
          commandCount: Object.keys(plugin.commands).length,
          subagentCount: Object.keys(plugin.subagents || {}).length,
          replaced: existed,
          trustReset,
        },
      };
    } finally {
      await rm(validationRoot, { recursive: true, force: true }).catch(() => {});
    }
  } finally {
    await rm(stageRoot, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Remove an installed plugin by name. Returns ok:true even when the
 * folder didn't exist (idempotent — uninstall-something-not-there is
 * a fine outcome).
 */
export async function uninstall(pluginName, { pluginDir = defaultPluginDir() } = {}) {
  // Same validation regex as the manifest loader — defense against a
  // route handler that forgets to validate. Names that don't match
  // can never have been installed, so the operation is a no-op.
  if (typeof pluginName !== 'string' || !/^[a-z][a-z0-9-]{1,40}$/.test(pluginName)) {
    return { error: 'invalid plugin name', status: 400 };
  }
  const dir = join(pluginDir, pluginName);
  if (!existsSync(dir)) {
    return { ok: true, removed: false };
  }
  // lstat (not stat) so a symlink-to-directory doesn't pass the
  // isDirectory check and get its target removed instead of the link.
  // rm() on a symlink removes only the symlink leaf, which is safe,
  // but we want to reject that case explicitly to avoid confusing
  // outcomes (the "plugin" would reappear after the link is deleted).
  const lst = await lstat(dir);
  if (!lst.isDirectory()) return { error: 'not a directory (symlink rejected)', status: 400 };
  await rm(dir, { recursive: true, force: true });
  return { ok: true, removed: true };
}
