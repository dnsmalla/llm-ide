// Tests for extension/plugins/installer.mjs — zip-based install +
// uninstall pipeline.
//
// We shell out to system `zip` to build fixture archives; if zip is
// unavailable the test is skipped. That keeps the test self-contained
// (no fixture binaries in the repo) and exercises the real unzip
// codepath the production handler uses.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

import { installFromZip, uninstall, parseZipDetails, scanExtracted } from '../plugins/installer.mjs';
import { loadPlugins } from '../plugins/loader.mjs';

function hasZip() {
  const r = spawnSync('zip', ['--version'], { stdio: 'ignore' });
  return r.status === 0;
}

function newTempRoot() { return mkdtempSync(join(tmpdir(), 'inst-test-')); }

function writeManifest(dir, manifest) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest), 'utf8');
}

function zipDirectory(srcDir, zipPath, opts = {}) {
  // `cd <srcDir> && zip -r <zipPath> .` produces an archive whose
  // entries live at the root (no top-level folder). Pass
  // includeParent:true to wrap the contents inside a single dir,
  // matching the "I zipped my plugin folder" UX.
  const args = ['-r', '-q', zipPath];
  let cwd, target;
  if (opts.includeParent) {
    const parent = join(srcDir, '..');
    const leaf = srcDir.slice(parent.length + 1);
    cwd = parent;
    target = leaf;
  } else {
    cwd = srcDir;
    target = '.';
  }
  const r = spawnSync('zip', [...args, target], { cwd, stdio: 'pipe' });
  if (r.status !== 0) throw new Error(`zip failed: ${r.stderr?.toString()}`);
}

const skipReason = hasZip() ? null : 'system zip not available';

test('installs a valid zip whose plugin.json sits at the root', { skip: skipReason || false }, async () => {
  const stage = newTempRoot();
  const installDir = newTempRoot();
  try {
    const srcPlugin = join(stage, 'my-plugin');
    writeManifest(srcPlugin, {
      name: 'my-plugin', version: '1.0.0',
      displayName: 'My Plugin', description: 'test', author: 'me',
    });
    const zipPath = join(stage, 'pkg.zip');
    zipDirectory(srcPlugin, zipPath); // root-level entries

    const result = await installFromZip(readFileSync(zipPath), { pluginDir: installDir });
    assert.equal(result.ok, true, `install failed: ${result.error || ''}`);
    assert.equal(result.plugin.name, 'my-plugin');
    assert.equal(result.plugin.version, '1.0.0');
    assert.ok(existsSync(join(installDir, 'my-plugin', 'plugin.json')));
  } finally {
    rmSync(stage, { recursive: true, force: true });
    rmSync(installDir, { recursive: true, force: true });
  }
});

test('installs a valid zip wrapped in a single top-level directory', { skip: skipReason || false }, async () => {
  // Common shape produced by `zip -r foo.zip my-plugin/` or Finder's
  // Compress action: the archive contains a single dir.
  const stage = newTempRoot();
  const installDir = newTempRoot();
  try {
    const srcPlugin = join(stage, 'wrapped-plugin');
    writeManifest(srcPlugin, {
      name: 'wrapped-plugin', version: '0.2.0',
      displayName: 'Wrapped', description: 'test',
    });
    const zipPath = join(stage, 'pkg.zip');
    zipDirectory(srcPlugin, zipPath, { includeParent: true });

    const result = await installFromZip(readFileSync(zipPath), { pluginDir: installDir });
    assert.equal(result.ok, true, `install failed: ${result.error || ''}`);
    assert.equal(result.plugin.name, 'wrapped-plugin');
    assert.ok(existsSync(join(installDir, 'wrapped-plugin', 'plugin.json')));
  } finally {
    rmSync(stage, { recursive: true, force: true });
    rmSync(installDir, { recursive: true, force: true });
  }
});

test('refuses install when plugin.json is missing', { skip: skipReason || false }, async () => {
  const stage = newTempRoot();
  const installDir = newTempRoot();
  try {
    const srcPlugin = join(stage, 'no-manifest');
    mkdirSync(srcPlugin, { recursive: true });
    writeFileSync(join(srcPlugin, 'README.md'), 'no plugin.json here', 'utf8');
    const zipPath = join(stage, 'pkg.zip');
    zipDirectory(srcPlugin, zipPath);

    const result = await installFromZip(readFileSync(zipPath), { pluginDir: installDir });
    assert.equal(result.ok, undefined);
    assert.match(result.error, /plugin manifest not found/);
    assert.equal(result.status, 400);
  } finally {
    rmSync(stage, { recursive: true, force: true });
    rmSync(installDir, { recursive: true, force: true });
  }
});

test('refuses install when manifest is invalid', { skip: skipReason || false }, async () => {
  const stage = newTempRoot();
  const installDir = newTempRoot();
  try {
    const srcPlugin = join(stage, 'bad');
    writeManifest(srcPlugin, { name: 'Bad Name!', version: '1.0.0', displayName: 'b', description: '' });
    const zipPath = join(stage, 'pkg.zip');
    zipDirectory(srcPlugin, zipPath);

    const result = await installFromZip(readFileSync(zipPath), { pluginDir: installDir });
    assert.equal(result.ok, undefined);
    assert.match(result.error, /validation failed/);
  } finally {
    rmSync(stage, { recursive: true, force: true });
    rmSync(installDir, { recursive: true, force: true });
  }
});

test('refuses install when name collides with an existing plugin and replace=false', { skip: skipReason || false }, async () => {
  const stage = newTempRoot();
  const installDir = newTempRoot();
  try {
    // Pre-install a plugin
    mkdirSync(join(installDir, 'twice'), { recursive: true });
    writeFileSync(join(installDir, 'twice', 'plugin.json'),
      JSON.stringify({ name: 'twice', version: '1.0.0', displayName: 'A' }), 'utf8');

    // Build a new zip with the same name but different version
    const srcPlugin = join(stage, 'twice');
    writeManifest(srcPlugin, { name: 'twice', version: '2.0.0', displayName: 'B' });
    const zipPath = join(stage, 'pkg.zip');
    zipDirectory(srcPlugin, zipPath);

    const result = await installFromZip(readFileSync(zipPath), { pluginDir: installDir, replace: false });
    assert.equal(result.ok, undefined);
    assert.match(result.error, /already installed/);
    assert.equal(result.status, 409);

    // Original survived
    const persisted = JSON.parse(readFileSync(join(installDir, 'twice', 'plugin.json'), 'utf8'));
    assert.equal(persisted.version, '1.0.0');
  } finally {
    rmSync(stage, { recursive: true, force: true });
    rmSync(installDir, { recursive: true, force: true });
  }
});

test('replace=true overwrites existing same-named plugin', { skip: skipReason || false }, async () => {
  const stage = newTempRoot();
  const installDir = newTempRoot();
  try {
    mkdirSync(join(installDir, 'over'), { recursive: true });
    writeFileSync(join(installDir, 'over', 'plugin.json'),
      JSON.stringify({ name: 'over', version: '1.0.0', displayName: 'OLD' }), 'utf8');

    const srcPlugin = join(stage, 'over');
    writeManifest(srcPlugin, { name: 'over', version: '2.0.0', displayName: 'NEW' });
    const zipPath = join(stage, 'pkg.zip');
    zipDirectory(srcPlugin, zipPath);

    const result = await installFromZip(readFileSync(zipPath), { pluginDir: installDir, replace: true });
    assert.equal(result.ok, true);
    assert.equal(result.plugin.version, '2.0.0');
    const persisted = JSON.parse(readFileSync(join(installDir, 'over', 'plugin.json'), 'utf8'));
    assert.equal(persisted.version, '2.0.0');
    assert.equal(persisted.displayName, 'NEW');
  } finally {
    rmSync(stage, { recursive: true, force: true });
    rmSync(installDir, { recursive: true, force: true });
  }
});

test('refuses non-Buffer input', async () => {
  const r1 = await installFromZip('not bytes');
  assert.match(r1.error, /expected Buffer bytes/);
  const r2 = await installFromZip(null);
  assert.match(r2.error, /expected Buffer bytes/);
});

test('refuses empty body', async () => {
  const r = await installFromZip(Buffer.alloc(0));
  assert.match(r.error, /empty zip/);
});

test('refuses oversized body (>5 MB)', async () => {
  const big = Buffer.alloc(5 * 1024 * 1024 + 1);
  const r = await installFromZip(big);
  assert.match(r.error, /exceeds.*bytes/);
  assert.equal(r.status, 413);
});

test('refuses malformed zip', async () => {
  const r = await installFromZip(Buffer.from('this is not a zip file at all'));
  assert.ok(r.error);
  assert.equal(r.status, 400);
});

test('rejects zip with path-traversal entries', { skip: skipReason || false }, async () => {
  const stage = newTempRoot();
  const installDir = newTempRoot();
  try {
    // Build a zip whose payload sits in ../escapee
    const safe = join(stage, 'safe');
    mkdirSync(safe, { recursive: true });
    writeFileSync(join(safe, 'plugin.json'),
      JSON.stringify({ name: 'p', version: '1.0.0', displayName: 'p' }), 'utf8');
    const zipPath = join(stage, 'pkg.zip');
    // Use `zip -r pkg.zip safe ../sneaky.txt` — first create the sneaky file
    const sneaky = join(stage, '..', 'sneaky.txt');
    writeFileSync(sneaky, 'pwned', 'utf8');
    const r1 = spawnSync('zip', ['-r', zipPath, 'safe'], { cwd: stage });
    if (r1.status !== 0) throw new Error('zip phase 1 failed');
    // zip from outside the staging dir with a relative escape
    // Exit status not checked: the listing below decides whether a
    // traversing entry was actually written.
    spawnSync('zip', ['-g', zipPath, '../sneaky.txt'], { cwd: stage });
    // `zip` strips leading ../ by default, so this test may not produce
    // an actually-traversing entry. If it didn't, skip the assertion.
    const listing = spawnSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' }).stdout || '';
    if (!listing.includes('..')) {
      // Couldn't craft a traversal entry on this system; skip the assertion.
      return;
    }
    const result = await installFromZip(readFileSync(zipPath), { pluginDir: installDir });
    assert.match(result.error, /unsafe path/);
  } finally {
    rmSync(stage, { recursive: true, force: true });
    rmSync(installDir, { recursive: true, force: true });
  }
});

test('uninstall removes installed plugin', { skip: skipReason || false }, async () => {
  const installDir = newTempRoot();
  try {
    mkdirSync(join(installDir, 'gone'), { recursive: true });
    writeFileSync(join(installDir, 'gone', 'plugin.json'),
      JSON.stringify({ name: 'gone', version: '1.0.0', displayName: 'x' }), 'utf8');

    const result = await uninstall('gone', { pluginDir: installDir });
    assert.equal(result.ok, true);
    assert.equal(result.removed, true);
    assert.equal(existsSync(join(installDir, 'gone')), false);
  } finally {
    rmSync(installDir, { recursive: true, force: true });
  }
});

test('uninstall is idempotent (returns ok:true even when missing)', async () => {
  const installDir = newTempRoot();
  try {
    const result = await uninstall('not-there', { pluginDir: installDir });
    assert.equal(result.ok, true);
    assert.equal(result.removed, false);
  } finally {
    rmSync(installDir, { recursive: true, force: true });
  }
});

test('uninstall rejects invalid plugin names', async () => {
  const r1 = await uninstall('Bad Name!');
  assert.match(r1.error, /invalid plugin name/);
  const r2 = await uninstall('../escape');
  assert.match(r2.error, /invalid plugin name/);
  const r3 = await uninstall('');
  assert.match(r3.error, /invalid plugin name/);
});

test('installs a vendor zip whose .claude-plugin/plugin.json sits in a top-level dir', { skip: skipReason || false }, async () => {
  const stage = newTempRoot();
  const installDir = newTempRoot();
  try {
    const srcPlugin = join(stage, 'vendor-plug');
    mkdirSync(join(srcPlugin, '.claude-plugin'), { recursive: true });
    writeFileSync(join(srcPlugin, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'vendor-plug', version: '1.0.0' }), 'utf8');
    mkdirSync(join(srcPlugin, 'skills', 'helper'), { recursive: true });
    writeFileSync(join(srcPlugin, 'skills', 'helper', 'SKILL.md'),
      '---\nname: helper\ndescription: helps\n---\nBody.', 'utf8');
    const zipPath = join(stage, 'pkg.zip');
    zipDirectory(srcPlugin, zipPath, { includeParent: true });

    const result = await installFromZip(readFileSync(zipPath), { pluginDir: installDir });
    assert.equal(result.ok, true, `install failed: ${result.error || ''}`);
    assert.equal(result.plugin.name, 'vendor-plug');
    assert.ok(existsSync(join(installDir, 'vendor-plug', '.claude-plugin', 'plugin.json')));
    const { plugins } = loadPlugins({ pluginDir: installDir });
    const p = plugins.get('vendor-plug');
    assert.equal(p?.format, 'claude');
    assert.equal(p?.skillFiles.length, 1);
  } finally {
    rmSync(stage, { recursive: true, force: true });
    rmSync(installDir, { recursive: true, force: true });
  }
});

test('installs a vendor zip whose manifest sits at the archive root', { skip: skipReason || false }, async () => {
  const stage = newTempRoot();
  const installDir = newTempRoot();
  try {
    const srcPlugin = join(stage, 'root-vendor');
    mkdirSync(join(srcPlugin, '.codex-plugin'), { recursive: true });
    writeFileSync(join(srcPlugin, '.codex-plugin', 'plugin.json'),
      JSON.stringify({ name: 'root-vendor', version: '2.0.0' }), 'utf8');
    const zipPath = join(stage, 'pkg.zip');
    zipDirectory(srcPlugin, zipPath);

    const result = await installFromZip(readFileSync(zipPath), { pluginDir: installDir });
    assert.equal(result.ok, true, `install failed: ${result.error || ''}`);
    assert.equal(result.plugin.version, '2.0.0');
    // The plugin ROOT is the archive root, NOT the .codex-plugin/ dir that
    // happens to be its only top-level entry — installing the manifest dir
    // as the plugin would silently drop every sibling component.
    const { plugins } = loadPlugins({ pluginDir: installDir });
    assert.equal(plugins.get('root-vendor')?.format, 'claude');
  } finally {
    rmSync(stage, { recursive: true, force: true });
    rmSync(installDir, { recursive: true, force: true });
  }
});

// Spec: unsupported vendor components must NOT block installation — they are
// catalogued for display and never executed. The installer treats any loader
// warning as fatal, so the catalogue must not travel as a warning.
test('a vendor zip carrying unsupported components still installs', { skip: skipReason || false }, async () => {
  const stage = newTempRoot();
  const installDir = newTempRoot();
  try {
    const srcPlugin = join(stage, 'themed-plug');
    mkdirSync(join(srcPlugin, '.claude-plugin'), { recursive: true });
    writeFileSync(join(srcPlugin, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'themed-plug', version: '1.0.0' }), 'utf8');
    mkdirSync(join(srcPlugin, 'themes'), { recursive: true });
    writeFileSync(join(srcPlugin, 'themes', 'dark.json'), '{}', 'utf8');
    mkdirSync(join(srcPlugin, 'hooks'), { recursive: true });
    writeFileSync(join(srcPlugin, 'hooks', 'hooks.json'), '{}', 'utf8');
    const zipPath = join(stage, 'pkg.zip');
    zipDirectory(srcPlugin, zipPath, { includeParent: true });

    const result = await installFromZip(readFileSync(zipPath), { pluginDir: installDir });
    assert.equal(result.ok, true, `install failed: ${result.error || ''}`);
    const { plugins } = loadPlugins({ pluginDir: installDir });
    const p = plugins.get('themed-plug');
    assert.deepEqual(p?.unsupportedComponents, ['themes']);
    assert.deepEqual(p?.pendingComponents, ['hooks']);
  } finally {
    rmSync(stage, { recursive: true, force: true });
    rmSync(installDir, { recursive: true, force: true });
  }
});

function buildZip(manifest, hooks) {
  const stage = newTempRoot();
  const src = join(stage, manifest.name);
  writeManifest(src, manifest);
  if (hooks !== undefined) {
    mkdirSync(join(src, 'hooks'), { recursive: true });
    writeFileSync(join(src, 'hooks', 'hooks.json'), hooks, 'utf8');
  }
  const zipPath = join(stage, 'p.zip');
  zipDirectory(src, zipPath);
  const bytes = readFileSync(zipPath);
  rmSync(stage, { recursive: true, force: true });
  return bytes;
}

const META = { name: 'replace-demo', version: '1.0.0', displayName: 'R', description: 'd', author: 'a' };

test('replaced is false on a first install with replace=true', { skip: skipReason || false }, async () => {
  const pluginDir = newTempRoot();
  try {
    const res = await installFromZip(buildZip(META), { replace: true, pluginDir });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.plugin.replaced, false);
    assert.equal(res.plugin.trustReset, false, 'false when trust omitted');
  } finally { rmSync(pluginDir, { recursive: true, force: true }); }
});

test('expectName: a matching package installs', { skip: skipReason || false }, async () => {
  const pluginDir = newTempRoot();
  try {
    const res = await installFromZip(buildZip(META), { replace: true, pluginDir, expectName: META.name });
    assert.equal(res.ok, true, res.error);
  } finally { rmSync(pluginDir, { recursive: true, force: true }); }
});

test('expectName: a package naming another plugin is refused, nothing changes', { skip: skipReason || false }, async () => {
  const pluginDir = newTempRoot();
  try {
    const other = { ...META, name: 'other-demo', version: '1.0.0' };
    await installFromZip(buildZip(META), { pluginDir });
    await installFromZip(buildZip(other), { pluginDir });
    const res = await installFromZip(buildZip({ ...other, version: '2.0.0' }),
      { replace: true, pluginDir, expectName: META.name });
    assert.equal(res.status, 409);
    assert.equal(res.code, 'NAME_MISMATCH');
    assert.match(res.error, /now provides 'other-demo', not 'replace-demo'/);
    const read = (name) => JSON.parse(readFileSync(join(pluginDir, name, 'plugin.json'), 'utf8')).version;
    assert.equal(read('replace-demo'), '1.0.0');
    assert.equal(read('other-demo'), '1.0.0');
  } finally { rmSync(pluginDir, { recursive: true, force: true }); }
});

test('replaced is true when a copy existed', { skip: skipReason || false }, async () => {
  const pluginDir = newTempRoot();
  try {
    await installFromZip(buildZip(META), { replace: true, pluginDir });
    const res = await installFromZip(buildZip(META), { replace: true, pluginDir });
    assert.equal(res.plugin.replaced, true);
  } finally { rmSync(pluginDir, { recursive: true, force: true }); }
});

test('trust reset on changed hooks', { skip: skipReason || false }, async () => {
  const pluginDir = newTempRoot();
  try {
    const calls = { trust: [], mcp: [] };
    const trust = { clearTrust: (n) => calls.trust.push(n), clearMcpConsents: (n) => calls.mcp.push(n) };
    await installFromZip(buildZip(META, '{}'), { replace: true, pluginDir, trust });
    calls.trust.length = 0; calls.mcp.length = 0;
    const changed = await installFromZip(buildZip(META, '{"x":1}'), { replace: true, pluginDir, trust });
    assert.equal(changed.plugin.trustReset, true);
    assert.deepEqual(calls, { trust: ['replace-demo'], mcp: ['replace-demo'] });
    calls.trust.length = 0; calls.mcp.length = 0;
    const same = await installFromZip(buildZip(META, '{"x":1}'), { replace: true, pluginDir, trust });
    assert.equal(same.plugin.trustReset, false);
    assert.deepEqual(calls, { trust: [], mcp: [] });
  } finally { rmSync(pluginDir, { recursive: true, force: true }); }
});

test('a failing backup removal still resets trust', { skip: skipReason || false }, async () => {
  const pluginDir = newTempRoot();
  try {
    const calls = { trust: [], mcp: [] };
    const trust = { clearTrust: (n) => calls.trust.push(n), clearMcpConsents: (n) => calls.mcp.push(n) };
    await installFromZip(buildZip(META, '{}'), { replace: true, pluginDir, trust });
    calls.trust.length = 0; calls.mcp.length = 0;
    const res = await installFromZip(buildZip(META, '{"x":1}'), {
      replace: true, pluginDir, trust, removeBackup: async () => { throw new Error('EACCES'); },
    });
    assert.equal(res.ok, true);
    assert.equal(res.plugin.trustReset, true);
    assert.deepEqual(calls, { trust: ['replace-demo'], mcp: ['replace-demo'] });
  } finally { rmSync(pluginDir, { recursive: true, force: true }); }
});

test('a leftover dot-prefixed backup is not loaded as a plugin', { skip: skipReason || false }, async () => {
  const pluginDir = newTempRoot();
  try {
    await installFromZip(buildZip(META, '{}'), { replace: true, pluginDir });
    await installFromZip(buildZip(META, '{"x":1}'), {
      replace: true, pluginDir, removeBackup: async () => { throw new Error('EACCES'); },
    });
    const leftovers = readdirSync(pluginDir).filter((n) => n.includes('.bak-'));
    assert.equal(leftovers.length, 1);
    assert.ok(leftovers[0].startsWith('.'));
    const names = [...loadPlugins({ pluginDir }).plugins.keys()];
    assert.deepEqual(names, ['replace-demo']);
  } finally { rmSync(pluginDir, { recursive: true, force: true }); }
});

// Records every `unzip` call the installer makes, then runs the real binary. Lets a test assert that a
// refused archive was never extracted, which the outcome alone cannot show.
function withUnzipLog(run) {
  const realUnzip = spawnSync('sh', ['-c', 'command -v unzip'], { encoding: 'utf8' }).stdout.trim();
  const shim = newTempRoot();
  const log = join(shim, 'calls.log');
  writeFileSync(join(shim, 'unzip'), `#!/bin/sh\necho "$*" >> '${log}'\nexec '${realUnzip}' "$@"\n`, { mode: 0o755 });
  const savedPath = process.env.PATH;
  process.env.PATH = `${shim}:${savedPath}`;
  return Promise.resolve()
    .then(() => run(log))
    .finally(() => { process.env.PATH = savedPath; rmSync(shim, { recursive: true, force: true }); });
}

const extractionCalls = (log) => (existsSync(log) ? readFileSync(log, 'utf8') : '')
  .split('\n').filter((line) => line.includes('-qq'));

test('a zip carrying a symlink is refused before anything is extracted', { skip: skipReason || false }, async () => {
  const stage = newTempRoot();
  const installDir = newTempRoot();
  const outside = newTempRoot();
  try {
    // Symlink entry pointing outside the staging dir, followed by a file path through that name.
    const src = join(stage, 'link-plug');
    writeManifest(src, { name: 'link-plug', version: '1.0.0', displayName: 'L' });
    symlinkSync(outside, join(src, 'escape'));
    const zipPath = join(stage, 'pkg.zip');
    // `-y` stores the symlink as a symlink entry instead of following it.
    const made = spawnSync('zip', ['-q', '-y', '-r', zipPath, '.'], { cwd: src });
    assert.equal(made.status, 0, 'zip -y failed');
    await withUnzipLog(async (log) => {
      const result = await installFromZip(readFileSync(zipPath), { pluginDir: installDir });
      assert.equal(result.status, 400);
      assert.match(result.error, /symbolic link/);
      assert.deepEqual(extractionCalls(log), [], 'unzip extracted a symlink archive');
    });
  } finally {
    rmSync(stage, { recursive: true, force: true });
    rmSync(installDir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('a zip whose uncompressed size exceeds 50 MB is refused before extraction', { skip: skipReason || false }, async () => {
  const stage = newTempRoot();
  const installDir = newTempRoot();
  try {
    const src = join(stage, 'bomb-plug');
    writeManifest(src, { name: 'bomb-plug', version: '1.0.0', displayName: 'B' });
    writeFileSync(join(src, 'zeros.bin'), Buffer.alloc(51 * 1024 * 1024));
    const zipPath = join(stage, 'pkg.zip');
    zipDirectory(src, zipPath);
    assert.ok(readFileSync(zipPath).length < 5 * 1024 * 1024, 'fixture must fit the compressed-size limit');
    await withUnzipLog(async (log) => {
      const result = await installFromZip(readFileSync(zipPath), { pluginDir: installDir });
      assert.equal(result.status, 400);
      assert.match(result.error, /uncompressed size/);
      assert.deepEqual(extractionCalls(log), [], 'unzip extracted an oversized archive');
    });
  } finally {
    rmSync(stage, { recursive: true, force: true });
    rmSync(installDir, { recursive: true, force: true });
  }
});

test('a zip with more than 5000 entries is refused before extraction', { skip: skipReason || false }, async () => {
  const stage = newTempRoot();
  const installDir = newTempRoot();
  try {
    const src = join(stage, 'many-plug');
    writeManifest(src, { name: 'many-plug', version: '1.0.0', displayName: 'M' });
    for (let i = 0; i <= 5000; i += 1) writeFileSync(join(src, `f${i}.txt`), '');
    const zipPath = join(stage, 'pkg.zip');
    zipDirectory(src, zipPath);
    await withUnzipLog(async (log) => {
      const result = await installFromZip(readFileSync(zipPath), { pluginDir: installDir });
      assert.equal(result.status, 400);
      assert.match(result.error, /entries/);
      assert.deepEqual(extractionCalls(log), []);
    });
  } finally {
    rmSync(stage, { recursive: true, force: true });
    rmSync(installDir, { recursive: true, force: true });
  }
});

// `unzip -Z` output captured from a real Unix-host zip (symlink, directory, file rows).
const UNIX_LISTING = [
  'Archive:  a.zip',
  'Zip file size: 468 bytes, number of entries: 3',
  'lrwxr-xr-x  3.0 unx       10 bx stor 26-Dec-14 18:10 evil',
  'drwxr-xr-x  3.0 unx        0 bx stor 26-Dec-14 18:10 evil/',
  '-rw-r--r--  3.0 unx        6 tx stor 26-Dec-14 18:10 evil/pwned.txt',
  '3 files, 16 bytes uncompressed, 16 bytes compressed:  0.0%',
].join('\n');

// DOS-host row in the same zipinfo layout (7-character attribute string). Written from the format,
// not captured from a DOS-made archive; the parser only reads the first four columns.
const DOS_LISTING = [
  'Archive:  dos.zip',
  'Zip file size: 1400 bytes, number of entries: 2',
  '-rw-a--     2.0 fat     1234 b- defN 24-Jan-01 00:00 a.txt',
  'd---a---    2.0 fat        0 bx stor 24-Jan-01 00:00 sub/',
  '2 files, 1234 bytes uncompressed, 800 bytes compressed:  35.1%',
].join('\n');

test('parseZipDetails reads Unix rows: mode and uncompressed size', () => {
  assert.deepEqual(parseZipDetails(UNIX_LISTING, 3), {
    rows: [
      { mode: 'lrwxr-xr-x', size: 10 },
      { mode: 'drwxr-xr-x', size: 0 },
      { mode: '-rw-r--r--', size: 6 },
    ],
  });
});

test('parseZipDetails reads DOS rows, whose attribute string is 7 characters', () => {
  assert.deepEqual(parseZipDetails(DOS_LISTING, 2), {
    rows: [{ mode: '-rw-a--', size: 1234 }, { mode: 'd---a---', size: 0 }],
  });
});

test('parseZipDetails fails closed when a row is unreadable (count mismatch)', () => {
  const res = parseZipDetails(UNIX_LISTING, 4);
  assert.match(res.error, /Could not read every zip entry \(3 of 4\)/);
  assert.equal(res.rows, undefined);
});

test('scanExtracted sums real file bytes and never follows a symlink', { skip: skipReason || false }, async () => {
  const root = newTempRoot();
  const outside = newTempRoot();
  try {
    writeFileSync(join(outside, 'secret.bin'), Buffer.alloc(4096));
    mkdirSync(join(root, 'dir'), { recursive: true });
    writeFileSync(join(root, 'dir', 'a.txt'), 'hello');
    const clean = await scanExtracted(root);
    assert.equal(clean.symlink, false);
    assert.equal(clean.bytes, 5);
    assert.equal(clean.entries, 2, 'dir + a.txt');
    assert.equal(clean.unreadable, false);

    symlinkSync(outside, join(root, 'link'));
    const linked = await scanExtracted(root);
    assert.equal(linked.symlink, true);
    assert.equal(linked.bytes, 5, 'the link target (4096 bytes outside) is not counted');
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('scanExtracted reports real sizes above the cap, for a tree built on disk', { skip: skipReason || false }, async () => {
  const root = newTempRoot();
  try {
    writeFileSync(join(root, 'big.bin'), Buffer.alloc(51 * 1024 * 1024));
    const scan = await scanExtracted(root);
    assert.ok(scan.bytes > 50 * 1024 * 1024, `bytes=${scan.bytes}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
