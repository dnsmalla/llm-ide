// Build the Linux x64 hub bundle from the desktop's already-staged core.
//
// The bundle is the same pinned Node 22 + production deps the desktop ships, so the hub needs no
// Node, npm or compiler. Usage:
//   node desktop/scripts/stage-hub-core.mjs [--out <absolute dir>] [--version <x.y.z>]
//     [--workspace-helper <absolute file>] [--compat-sqlite <absolute file>] [--verbose]
// Output: <out>/llmide-core-<version>-linux-x64.tar.gz + .sha256 + VERSION + SHA256SUMS
// The default <out> is desktop/hub-dist (not desktop/dist, which every web build empties).
// With --compat-sqlite <absolute file>: the same bundle with the glibc 2.28 better-sqlite3 module in place
// of the prebuild, named llmide-core-<version>-linux-x64-compat.tar.gz (+ .sha256 only; see sqlite-compat.mjs).
// Without --compat-sqlite the module is taken from desktop/hub-dist/compat/ when the locked better-sqlite3
// version has one there; that is how the build script bundles it without a flag.
// Both bundles carry core/bin/llmide-workspace, the static Linux helper the Explorer runs over SSH. Without
// --workspace-helper it is built with cargo for x86_64-unknown-linux-musl (needs that rustup target).
// Output: one line per step on screen. Tool output (cargo, npm, tar) goes to a log file: the build script's
// log when LLMIDE_BUILD_LOG is set, else desktop/src-tauri/target/stage-hub-core.log. --verbose streams it.
import { execFileSync } from 'node:child_process';
import { chmodSync, closeSync, copyFileSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir, devNull } from 'node:os';
import { compatBundleName, findCompatModule, lockedPackage, readCompatModule } from './sqlite-compat.mjs';
import { resolveHubOut } from './hub-out.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DESKTOP = resolve(HERE, '..');
const REPO = resolve(DESKTOP, '..');
export const HELPER_TARGET = 'x86_64-unknown-linux-musl';
export const HELPER_BINARY = 'llmide-workspace';
const HELPER_CRATE = join(DESKTOP, 'workspace-helper');
const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
// Same column as build-desktop-mac.sh, so the two outputs read as one product log.
const LABEL_WIDTH = 56;
const LOG_TAIL_LINES = 20;
const BETTER_SQLITE_LOCK_KEY = 'node_modules/better-sqlite3';

// Probes with an empty archive so the answer is about this tar binary, not about the host OS.
function tarAcceptsNoXattrs() {
  try {
    execFileSync('tar', ['--no-xattrs', '-cf', devNull, '--files-from', devNull], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns the value of `--workspace-helper`, or null when the flag is absent.
 *
 * @param {string[]} args Command-line arguments after the script path.
 * @returns {string | null} The absolute helper path, or null when the option is not given.
 */
export function workspaceHelperOption(args) {
  const index = args.indexOf('--workspace-helper');
  if (index < 0) return null;
  const value = args[index + 1];
  // NOTE: Relative paths are refused because the staging run changes directory, so a relative path
  // would name a different file than the one the user typed.
  if (!value || value.startsWith('-') || !isAbsolute(value)) {
    throw new Error('--workspace-helper needs an absolute file path');
  }
  return value;
}

/**
 * Checks that a helper file exists and is a Linux (ELF) program, and returns its path.
 *
 * @param {string} file Absolute path of the helper binary.
 * @returns {string} The same path, once it passed the checks.
 * @throws {Error} When the file is missing, not a regular file, or not an ELF program.
 */
export function readWorkspaceHelper(file) {
  // NOTE: A Mac Mach-O helper would be copied into the bundle and only fail on the server, so the magic
  // bytes are checked here, before any staging work.
  const isRegularFile = existsSync(file) && statSync(file).isFile();
  if (!isRegularFile || !readFileSync(file).subarray(0, ELF_MAGIC.length).equals(ELF_MAGIC)) {
    throw new Error(`--workspace-helper is not a Linux program: ${file}`);
  }
  return file;
}

/**
 * Tells whether `rustup target list --installed` output names the given target.
 *
 * @param {string} rustupOutput Raw stdout of `rustup target list --installed`.
 * @param {string} [target] Target triple to look for.
 * @returns {boolean} True when one whole line equals the target.
 */
export function hasInstalledTarget(rustupOutput, target = HELPER_TARGET) {
  return rustupOutput.split('\n').some((line) => line.trim() === target);
}

// The real tools; tests pass a fake probe instead of running cargo or rustup.
const defaultToolchainProbe = {
  hasCargo() {
    try {
      execFileSync('cargo', ['--version'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  },
  installedTargets() {
    return execFileSync('rustup', ['target', 'list', '--installed'], { encoding: 'utf8' });
  },
};

/**
 * Fails before any staging when the default helper build cannot run.
 *
 * @param {{ hasCargo: () => boolean, installedTargets: () => string }} [probe] Tool checks; defaults to cargo and rustup.
 * @throws {Error} With the message the user needs to fix the toolchain or pass a prebuilt helper.
 */
export function ensureHelperToolchain(probe = defaultToolchainProbe) {
  if (!probe.hasCargo()) {
    throw new Error('cargo is not installed; pass --workspace-helper <file> with a prebuilt helper.');
  }
  let targets;
  try {
    targets = probe.installedTargets();
  } catch {
    throw new Error('rustup is not installed; pass --workspace-helper <file> with a prebuilt helper.');
  }
  if (!hasInstalledTarget(targets)) {
    throw new Error(`install the target: rustup target add ${HELPER_TARGET}`);
  }
}

/**
 * Builds the release helper for the Linux musl target and returns the binary's path.
 *
 * @param {Function} [run] Runs a command like execFileSync; a seam for tests.
 * @param {'inherit' | number[]} [stdio] Where cargo's output goes; the caller points it at the log.
 * @returns {string} Absolute path of the built binary.
 */
export function buildWorkspaceHelper(run = execFileSync, stdio = 'inherit') {
  // NOTE: cargo reads .cargo/config.toml from the working directory upwards, not from --manifest-path, so the
  // crate's own config (rust-lld, static CRT) only applies when the build runs inside the crate folder.
  // NOTE: desktop/.cargo/config.toml shares one target dir across the desktop crates; pin it here so the
  // output path below cannot drift from where cargo writes.
  const targetDir = process.env.CARGO_TARGET_DIR || join(DESKTOP, 'src-tauri', 'target');
  run('cargo', ['build', '--release', '--target', HELPER_TARGET, '--manifest-path', join(HELPER_CRATE, 'Cargo.toml')], {
    cwd: HELPER_CRATE,
    stdio,
    env: { ...process.env, CARGO_TARGET_DIR: targetDir },
  });
  const built = join(targetDir, HELPER_TARGET, 'release', HELPER_BINARY);
  if (!existsSync(built)) throw new Error(`cargo did not produce ${built}`);
  return built;
}

/**
 * Resolves the helper binary to ship: the given file, or a fresh build after the toolchain check.
 *
 * @param {string[]} args Command-line arguments after the script path.
 * @param {{ hasCargo: () => boolean, installedTargets: () => string }} [probe] Toolchain probe seam.
 * @param {() => string} [build] Build seam; returns the built path.
 * @returns {string} Absolute path of a checked Linux helper.
 */
export function resolveHelperFile(args, probe = defaultToolchainProbe, build = buildWorkspaceHelper) {
  const given = workspaceHelperOption(args);
  if (given) return readWorkspaceHelper(given);
  ensureHelperToolchain(probe);
  return readWorkspaceHelper(build());
}

/**
 * Copies the helper into the staged core as core/bin/llmide-workspace with mode 0755.
 *
 * @param {string} core Staged core folder (the one that becomes `core/` in the tarball).
 * @param {string} helperFile Checked Linux helper binary.
 * @returns {string} Path of the staged helper.
 */
export function stageWorkspaceHelper(core, helperFile) {
  const binDir = join(core, 'bin');
  mkdirSync(binDir, { recursive: true });
  const staged = join(binDir, HELPER_BINARY);
  copyFileSync(helperFile, staged);
  // NOTE: chmod is explicit because copyFileSync keeps the source mode, which a 0644 download or a umask would break.
  chmodSync(staged, 0o755);
  return staged;
}

/**
 * Reads the better-sqlite3 version the extension lockfile pins; the compat module must match it.
 *
 * @returns {string} The locked version, e.g. `13.2.0`.
 */
export function lockedBetterSqliteVersion() {
  const lock = JSON.parse(readFileSync(join(REPO, 'extension', 'package-lock.json'), 'utf8'));
  return lockedPackage(lock, BETTER_SQLITE_LOCK_KEY).version;
}

/**
 * Prints one step line once the step finished, in the build script's style. A failing step prints FAILED
 * and rethrows, so the caller can show the log tail under it.
 *
 * @param {string} label What the step does, in the imperative.
 * @param {() => string | void} work The step; may return a short detail that replaces the elapsed time.
 * @returns {string | void} Whatever `work` returned.
 */
function step(label, work) {
  const start = Date.now();
  let detail;
  try {
    detail = work();
  } catch (err) {
    console.log(`  ${label.padEnd(LABEL_WIDTH)} FAILED`);
    throw err;
  }
  const seconds = Math.round((Date.now() - start) / 1000);
  console.log(`  ${label.padEnd(LABEL_WIDTH)} ok ${detail ?? `${String(seconds).padStart(4)}s`}`);
  return detail;
}

// Where tool output goes: the build script's log when it set one, else a log next to the Cargo output.
function logPath() {
  if (process.env.LLMIDE_BUILD_LOG) return process.env.LLMIDE_BUILD_LOG;
  return join(process.env.CARGO_TARGET_DIR || join(DESKTOP, 'src-tauri', 'target'), 'stage-hub-core.log');
}

// Repo-relative when the file is inside the checkout, so the line reads the same on every machine.
function shownPath(file) {
  const rel = relative(REPO, file);
  return rel.startsWith('..') || isAbsolute(rel) ? file : rel;
}

/**
 * The one sentence that explains a failed child command (stage-core, cargo, tar). Those tools print their own
 * reason to stderr, which goes to the log, so the screen repeats the last such line, not the command or a stack.
 *
 * @param {string} logText Whole text of the log.
 * @param {number} exitCode The child's exit status.
 * @returns {string} The reason line, or a plain statement of the exit code when the log names none.
 */
export function childFailureReason(logText, exitCode) {
  const lines = logText.split('\n').map((line) => line.trim()).filter(Boolean);
  const reason = lines.reverse().find((line) => /^(Could not |staging failed|error(\[|:| ))/i.test(line));
  return reason ?? `the step's command failed with exit code ${exitCode}`;
}

function printLogTail(log) {
  // A step that failed before any tool ran leaves the log empty; printing nothing is then the honest answer.
  const text = existsSync(log) ? readFileSync(log, 'utf8').replace(/\s+$/, '') : '';
  if (!text) return;
  for (const line of text.split('\n').slice(-LOG_TAIL_LINES)) console.log(`    ${line}`);
  console.log('');
}

function runStaging(args) {
  const arg = (name, fallback) => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] && !args[i + 1].startsWith('-') ? args[i + 1] : fallback;
  };
  // Default output is outside Vite's dist folder (see hub-out.mjs).
  const out = resolve(resolveHubOut(args, DESKTOP));
  if (!out.startsWith('/')) { console.error('--out must be absolute'); process.exit(2); }
  const pkg = JSON.parse(readFileSync(join(DESKTOP, 'package.json'), 'utf8'));
  const version = arg('--version', pkg.version || '0.0.0');
  const verbose = args.includes('--verbose') || process.env.LLMIDE_BUILD_VERBOSE === '1';

  // A flag that names a file must name an absolute one, checked before any work starts.
  const compatIndex = args.indexOf('--compat-sqlite');
  const compatArg = compatIndex >= 0 ? args[compatIndex + 1] : null;
  if (compatIndex >= 0 && (!compatArg || !isAbsolute(compatArg))) {
    console.error('--compat-sqlite needs an absolute file path');
    process.exit(2);
  }

  const log = logPath();
  // Verbose streams the tools to the terminal; otherwise they write to the log, opened once for all steps.
  // A build-script log is appended to; a standalone run starts its own log afresh.
  let logFd = null;
  if (!verbose) {
    mkdirSync(dirname(log), { recursive: true });
    logFd = openSync(log, process.env.LLMIDE_BUILD_LOG ? 'a' : 'w');
  }
  const toolStdio = verbose ? 'inherit' : ['ignore', logFd, logFd];
  const notes = [];
  const stage = join(tmpdir(), `llmide-hub-stage-${process.pid}`);

  console.log(`LLM-IDE server bundle (Linux x64, version ${version})`);
  let tar = null;
  let compatBytes = null;
  try {
    // The module is checked against its sibling .sha256 before any staging work, so a bad file fails in seconds.
    // With no flag, the module for the locked better-sqlite3 version is taken from desktop/hub-dist/compat/.
    // Prefer the checked-in release copy; a developer can still stage a downloaded
    // module into the ignored hub-dist/compat folder.
    const compatDirs = [join(DESKTOP, 'compat'), join(DESKTOP, 'hub-dist', 'compat')];
    step('Check the Ubuntu 20.04 SQLite module', () => {
      if (compatArg) {
        compatBytes = readCompatModule(compatArg);
        return 'given';
      }
      for (const dir of compatDirs) {
        const found = findCompatModule(dir, lockedBetterSqliteVersion());
        if (!found) continue;
        compatBytes = readCompatModule(found);
        return `found in ${shownPath(dir)}`;
      }
      return 'not found';
    });

    // The helper is found or built before the stage folder exists, so a missing target fails with nothing staged.
    const givenHelper = workspaceHelperOption(args) !== null;
    let helperFile = null;
    step(givenHelper ? 'Use the workspace helper (Linux)' : 'Build the workspace helper (Linux)', () => {
      helperFile = resolveHelperFile(args, undefined, () => buildWorkspaceHelper(execFileSync, toolStdio));
      return givenHelper ? 'given' : undefined;
    });
    rmSync(stage, { recursive: true, force: true });
    mkdirSync(stage, { recursive: true });
    try {
      const core = join(stage, 'core');
      mkdirSync(core, { recursive: true });
      step('Stage the server core', () => {
        execFileSync(process.execPath, [join(HERE, 'stage-core.mjs'), '--target', 'linux-x64', '--out', core], { cwd: REPO, stdio: toolStdio });
        // The server's graph generation runs the bundled CLI with the bundled node (the helper finds both under core/).
        // stage-core copies the CLI only when the graph-kit submodule is checked out, so a release build must refuse to
        // ship a server whose graph button would fail on the server.
        const graphCli = join(core, 'root', 'graph-kit', 'bin', 'graph-kit.js');
        if (!existsSync(graphCli)) {
          const msg = `graph-kit CLI missing from the server bundle (${graphCli}): run \`git submodule update --init graph-kit\``;
          if (process.env.LLMIDE_STAGE_RELEASE === '1') throw new Error(msg);
          notes.push(`warning: ${msg}; the server cannot generate graphs`);
        }
        if (compatBytes) {
          // Replaces the linux-x64 prebuild that stage-core keeps; the path is the one stage-core writes and checks.
          const prebuild = join(core, 'root', 'extension', 'node_modules', 'better-sqlite3', 'prebuilds', 'linux-x64.node');
          if (!existsSync(prebuild)) throw new Error(`staging failed: no better-sqlite3 prebuild to replace at ${prebuild}`);
          writeFileSync(prebuild, compatBytes);
        }
        // The hub's on-demand backup service runs this script from the staged extension.
        for (const f of ['backup.mjs', 'restore-backup.mjs']) {
          const src = join(REPO, 'extension', 'scripts', f);
          if (existsSync(src)) {
            const dst = join(stage, 'core', 'root', 'extension', 'scripts');
            mkdirSync(dst, { recursive: true });
            cpSync(src, join(dst, f));
          }
        }
        // The server runs the helper as $HOME/.llmide-server/current/core/bin/llmide-workspace.
        stageWorkspaceHelper(core, helperFile);
        // Optional PWA served at /app/ by the hub's nginx.
        if (existsSync(join(REPO, 'web', 'dist'))) cpSync(join(REPO, 'web', 'dist'), join(stage, 'core', 'root', 'web'), { recursive: true });
        writeFileSync(join(stage, 'VERSION'), `${version}\n`);
      });

      const hubOut = out;
      tar = join(hubOut, compatBytes ? compatBundleName(version) : `llmide-core-${version}-linux-x64.tar.gz`);
      step('Pack the server bundle', () => {
        mkdirSync(hubOut, { recursive: true });
        // macOS tar writes ._* AppleDouble files and xattr headers unless told not to; GNU tar on the server
        // then warns and the core finds the junk files. --no-xattrs is probed, not assumed: GNU tar builds may lack it.
        const tarEnv = { ...process.env, COPYFILE_DISABLE: '1' };
        const xattrFlags = tarAcceptsNoXattrs() ? ['--no-xattrs'] : [];
        // The tarball and its checksum are built under temporary names and renamed into place only when both
        // exist: an interrupted run must not leave a bundle under the name the app prefers (the -compat one).
        const partial = join(hubOut, `.${basename(tar)}.partial-${process.pid}`);
        const partialSha = `${partial}.sha256`;
        let sha;
        try {
          execFileSync('tar', [...xattrFlags, '-czf', partial, '-C', stage, '.'], { stdio: toolStdio, env: tarEnv });
          sha = createHash('sha256').update(readFileSync(partial)).digest('hex');
          writeFileSync(partialSha, `${sha}  ${basename(tar)}\n`);
          renameSync(partialSha, `${tar}.sha256`);
          renameSync(partial, tar);
          // The compat run writes only its own checksum: SHA256SUMS and VERSION here would describe the hub bundle
          // and overwrite it when both are staged into the same --out directory.
          if (!compatBytes) {
            // SSH Connect prefers the -compat name, so a -compat tarball left by an older run would be uploaded
            // to every server after this plain build. Only the plain bundle may remain for this version.
            const staleCompat = join(hubOut, compatBundleName(version));
            rmSync(staleCompat, { force: true });
            rmSync(`${staleCompat}.sha256`, { force: true });
            writeFileSync(join(hubOut, 'SHA256SUMS'), `${sha}  ${basename(tar)}\n`);
            writeFileSync(join(hubOut, 'VERSION'), `${version}\n`);
          }
        } catch (err) {
          rmSync(partial, { force: true });
          rmSync(partialSha, { force: true });
          throw err;
        }
        return `${Math.round(statSync(tar).size / 1048576)} MB`;
      });
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  } catch (err) {
    // A build-script log is shown by the build script itself; a standalone run shows its own tail here.
    if (!process.env.LLMIDE_BUILD_LOG && logFd !== null) printLogTail(log);
    // A failed child prints its reason from the log; our own errors are already one sentence. Never a stack.
    if (typeof err.status === 'number') {
      const logText = existsSync(log) ? readFileSync(log, 'utf8') : '';
      const reason = childFailureReason(logText, err.status);
      // The log tail just printed usually ends with that same line; repeating it would read as two errors.
      const lastLine = logText.trim().split('\n').pop()?.trim();
      if (reason !== lastLine) console.error(reason);
    } else {
      console.error(err.message);
    }
    if (logFd !== null) closeSync(logFd);
    console.error(`Log: ${shownPath(log)}`);
    process.exit(1);
  }
  if (logFd !== null) closeSync(logFd);

  for (const note of notes) console.log(note);
  const sizeMb = Math.round(statSync(tar).size / 1048576);
  if (!compatBytes) {
    console.log(`Note: no Ubuntu 20.04 SQLite module in desktop/hub-dist/compat/, so the server bundle needs glibc 2.34+. See .gitlab/INSTALL.md.`);
  }
  console.log(`Server bundle: ${shownPath(tar)} (${sizeMb} MB)`);
  if (!verbose) console.log(`Log: ${shownPath(log)}`);
}

// NOTE: Runs only when this file is the entry point, so the tests can import the helpers without a staging run.
const IS_ENTRY = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (IS_ENTRY) runStaging(process.argv.slice(2));
