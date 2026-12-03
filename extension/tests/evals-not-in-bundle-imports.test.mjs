// extension/evals is left out of the desktop app bundle (desktop/scripts/stage-hash.mjs SKIP_TOP). A module that IS
// bundled must therefore never import it statically, or the bundled core fails to start. Only a dynamic import()
// inside code that runs in a source checkout is allowed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP = new Set(['node_modules', 'tests', 'evals', 'src', 'dist', 'docs', 'scripts']);
const STATIC_EVALS = /^\s*(?:import|export)\s[^;'"]*?\bfrom\s*["'][^"']*\/evals\/[^"']*["']/m;

function modules(dir, depth = 0) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.') || (depth === 0 && SKIP.has(e.name)) || e.name === 'node_modules') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...modules(p, depth + 1));
    else if (e.name.endsWith('.mjs')) out.push(p);
  }
  return out;
}

test('no bundled core module imports extension/evals statically', () => {
  const files = modules(ROOT);
  assert.ok(files.some((f) => f.endsWith(path.join('routes', 'llm-eval-job.mjs'))), 'the scan covers the eval job');
  const bad = files.filter((f) => STATIC_EVALS.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(ROOT, f));
  assert.deepEqual(bad, [], 'use a dynamic import() for extension/evals in bundled code');
});
