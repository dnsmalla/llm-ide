// Tests for scripts/eval.mjs: the argument parser and the no-model dry run. Never calls a model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from './eval.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(__dirname, 'eval.mjs');
const FAMILIES = ['email-classify', 'connector-classify', 'summarize'];

test('parseArgs: dry run needs no model and takes defaults', () => {
  const o = parseArgs(['--dry-run']);
  assert.equal(o.dryRun, true);
  assert.equal(o.set, 'small');
  assert.equal(o.family, null);
  assert.equal(o.timeoutSeconds, 120);
});

test('parseArgs: model run reads every value flag', () => {
  const o = parseArgs(['--model', 'claude-x', '--set', 'full', '--family', 'summarize', '--timeout', '30', '--out', 'r.json']);
  assert.deepEqual(
    { model: o.model, set: o.set, family: o.family, timeoutSeconds: o.timeoutSeconds, out: o.out },
    { model: 'claude-x', set: 'full', family: 'summarize', timeoutSeconds: 30, out: 'r.json' },
  );
});

test('parseArgs: compare takes two files', () => {
  assert.deepEqual(parseArgs(['--compare', 'a.json', 'b.json']).compare, ['a.json', 'b.json']);
  assert.throws(() => parseArgs(['--compare', 'a.json']), /two files/);
});

test('parseArgs: rejects a missing model, an unknown flag, a bad set and a bad timeout', () => {
  assert.throws(() => parseArgs([]), /--model is required/);
  assert.throws(() => parseArgs(['--model', 'm', '--bogus']), /unknown argument/);
  assert.throws(() => parseArgs(['--dry-run', '--set', 'huge']), /small or full/);
  assert.throws(() => parseArgs(['--model', 'm', '--timeout', '0']), /positive number/);
  assert.throws(() => parseArgs(['--model']), /needs a value/);
});

test('dry run validates the seed cases and prints a count per family', () => {
  const r = spawnSync(process.execPath, [SCRIPT, '--dry-run'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  for (const fam of FAMILIES) {
    assert.match(r.stdout, new RegExp(`eval: \\d+ cases \\(set small\\) ${fam}`));
  }
});

test('dry run with --set full counts the full set', () => {
  const r = spawnSync(process.execPath, [SCRIPT, '--dry-run', '--set', 'full'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /eval: \d+ cases \(set full\) summarize/);
});

test('no arguments prints usage and exits 2 (no --model)', () => {
  const r = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage:/);
});
