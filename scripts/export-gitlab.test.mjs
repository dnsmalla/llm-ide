// The export script deletes its output folder, so its guard must refuse anything that is not a previous export.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, 'export-gitlab.sh');
const skip = process.platform === 'win32' ? 'POSIX shell only' : false;
const scriptText = readFileSync(SCRIPT, 'utf8').replaceAll('\r\n', '\n');
const fnText = scriptText.match(/^refuse_unsafe_out\(\) \{[\s\S]*?^\}/m)[0];

// Runs the guard the way the script does: set -euo pipefail, then the call with <out> and <src>.
function guard(out, src, { strict = false } = {}) {
  const body = (strict ? 'set -euo pipefail\n' : '') + fnText + '\nrefuse_unsafe_out "$1" "$2"';
  return spawnSync('bash', ['-c', body, 'bash', out, src], { encoding: 'utf8' });
}

function assertAllowed(r) {
  assert.equal(r.status, 0, r.stderr);
}

function assertRefused(r) {
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /^export-gitlab: refusing/);
}

test('the guard allows and refuses the right output folders', { skip }, () => {
  const root = mkdtempSync(join(tmpdir(), 'export-guard-'));
  try {
    const src = join(root, 'src');
    mkdirSync(src);
    writeFileSync(join(src, 'README.md'), 'source');
    mkdirSync(join(root, 'empty'));
    mkdirSync(join(root, 'full'));
    writeFileSync(join(root, 'full', 'notes.txt'), 'other work');
    mkdirSync(join(root, 'prev', '.git'), { recursive: true });
    writeFileSync(join(root, 'prev', '.git', 'export-paths'), 'extension\n');

    // 1. a path that does not exist yet, inside an existing folder
    assertAllowed(guard(join(root, 'new-out'), src));
    // 2. an existing empty folder
    assertAllowed(guard(join(root, 'empty'), src));
    // 3. a folder with other work in it
    assertRefused(guard(join(root, 'full'), src));
    // 4. a previous export, recognised by the file this script writes
    assertAllowed(guard(join(root, 'prev'), src));
    // 5. the source checkout itself
    assertRefused(guard(src, src));
    // 6. the parent of the source checkout
    assertRefused(guard(root, src));
    // 7. an empty string
    assertRefused(guard('', src));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the guard refuses a file, the filesystem root, and a path that resolves to it', { skip }, () => {
  const root = mkdtempSync(join(tmpdir(), 'export-guard-'));
  try {
    const src = join(root, 'src');
    mkdirSync(src);
    writeFileSync(join(root, 'plain.txt'), 'not a folder');
    assertRefused(guard(join(root, 'plain.txt'), src));
    assertRefused(guard('/', src));
    assertRefused(guard(join(root, 'src', '..', '..', '..', '..', '..'), src));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a missing parent folder is allowed under set -e and does not hide the next step', { skip }, () => {
  const root = mkdtempSync(join(tmpdir(), 'export-guard-'));
  try {
    const src = join(root, 'src');
    mkdirSync(src);
    assertAllowed(guard(join(root, 'missing', 'child'), src, { strict: true }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the guard runs before rm -rf on the output folder', { skip }, () => {
  const guardCall = scriptText.indexOf('refuse_unsafe_out "$OUT" "$SRC"');
  const removal = scriptText.indexOf('rm -rf "$OUT"');
  assert.ok(guardCall > 0, 'guard call missing');
  assert.ok(removal > guardCall, 'rm -rf must come after the guard');
});
