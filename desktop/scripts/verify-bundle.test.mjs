import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
import { BUNDLE_ID, checkInfo, checkLayout } from './verify-bundle.mjs';

const good = {
  CFBundleIdentifier: BUNDLE_ID, CFBundleName: 'LLM-IDE', CFBundleExecutable: 'llmide-desktop',
  NSDesktopFolderUsageDescription: 'LLM-IDE reads project files on the Desktop.',
  NSDocumentsFolderUsageDescription: 'LLM-IDE reads project files in Documents.',
  NSDownloadsFolderUsageDescription: 'LLM-IDE reads project files in Downloads.',
};

test('a good Info.plist passes; the Swift app id, a missing usage text or a wrong name fail', () => {
  assert.deepEqual(checkInfo(good), []);
  assert.match(checkInfo({ ...good, CFBundleIdentifier: 'com.llmide.macapp' }).join('|'), /collides/);
  assert.match(checkInfo({ ...good, NSDocumentsFolderUsageDescription: undefined }).join('|'), /Documents/);
  assert.match(checkInfo({ ...good, CFBundleName: 'LLM-IDE Desktop PoC' }).join('|'), /CFBundleName/);
});

function fakeApp({ sdk = false, db = false } = {}) {
  const app = mkdtempSync(join(tmpdir(), 'bundle-')) + '/LLM-IDE.app';
  const core = join(app, 'Contents', 'Resources', 'core');
  for (const d of [join(app, 'Contents', 'MacOS'), join(core, 'node'), join(core, 'root', 'extension', 'node_modules', 'better-sqlite3'), join(core, 'root', 'schema', 'models'), join(core, 'root', 'schema', 'prompts')]) mkdirSync(d, { recursive: true });
  writeFileSync(join(app, 'Contents', 'Info.plist'), '');
  writeFileSync(join(app, 'Contents', 'MacOS', 'x'), '');
  writeFileSync(join(core, 'node', 'node'), ''); chmodSync(join(core, 'node', 'node'), 0o755);
  writeFileSync(join(core, 'root', 'extension', 'server.mjs'), '');
  writeFileSync(join(core, 'root', 'schema', 'models', 'anthropic-models.json'), '{}');
  writeFileSync(join(core, 'root', 'schema', 'prompts', 'summarize.md'), '');
  for (const f of ['THIRD-PARTY-NOTICES.md', 'THIRD-PARTY-LICENSES.md']) writeFileSync(join(core, f), '');
  writeFileSync(join(core, 'STAGE.json'), '{}');
  if (sdk) { mkdirSync(join(core, 'root', 'extension', 'node_modules', '@anthropic-ai', 'claude-agent-sdk-darwin-arm64'), { recursive: true }); }
  if (db) writeFileSync(join(core, 'root', 'extension', 'data.db'), 'x');
  return app;
}

test('layout: a complete core passes; an SDK claude package or a database file fails', () => {
  const a = fakeApp();
  assert.deepEqual(checkLayout(a), []);
  assert.match(checkLayout(fakeApp({ sdk: true })).join('|'), /SDK binary package/);
  assert.match(checkLayout(fakeApp({ db: true })).join('|'), /data\.db/);
  const empty = mkdtempSync(join(tmpdir(), 'bundle-')) + '/X.app';
  assert.match(checkLayout(empty).join('|'), /missing: bundled node/);
  rmSync(a, { recursive: true, force: true });
});

test('run as a script from a path with a space: the main guard still runs and prints usage', () => {
  const d = mkdtempSync(join(tmpdir(), 'bundle main '));
  mkdirSync(join(d, 'scripts'));
  for (const f of ['verify-bundle.mjs', 'stage-filter.mjs', 'sdk-binary.mjs']) writeFileSync(join(d, 'scripts', f), readFileSync(join(HERE, f)));
  const r = spawnSync(process.execPath, [join(d, 'scripts', 'verify-bundle.mjs'), join(d, 'missing.app')], { encoding: 'utf8' });
  rmSync(d, { recursive: true, force: true });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /usage: node scripts\/verify-bundle\.mjs/);
});
