#!/usr/bin/env node
// Golden evals CLI (extension/evals). Usage:
//   node scripts/eval.mjs --dry-run [--set small|full] [--family F]     validate cases, no model call
//   node scripts/eval.mjs --model ID [--set S] [--family F] [--timeout SECONDS] [--out FILE]
//   node scripts/eval.mjs --compare A.json B.json
// A real run calls a real model and costs money; `make eval MODEL=...` is the usual entry point.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadCases } from '../extension/evals/cases.mjs';
import { runEval, compareEvalRuns } from '../extension/evals/run.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CASES_DIR = path.join(ROOT, 'extension', 'evals', 'cases');
const SETS = ['small', 'full'];
const DEFAULT_TIMEOUT_S = 120;

const USAGE = `usage:
  node scripts/eval.mjs --dry-run [--set small|full] [--family F]
  node scripts/eval.mjs --model ID [--set small|full] [--family F] [--timeout SECONDS] [--out FILE]
  node scripts/eval.mjs --compare A.json B.json`;

class UsageError extends Error {}

/** Parses argv by hand. Throws UsageError on an unknown flag or a bad value. */
export function parseArgs(argv) {
  const opts = { dryRun: false, compare: null, model: null, set: 'small', family: null, timeoutSeconds: DEFAULT_TIMEOUT_S, out: null };
  const value = (i, flag) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new UsageError(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    switch (flag) {
      case '--dry-run': opts.dryRun = true; break;
      case '--compare': {
        const a = value(i, flag);
        const b = argv[i + 2];
        if (b === undefined || b.startsWith('--')) throw new UsageError('--compare needs two files');
        opts.compare = [a, b];
        i += 2;
        break;
      }
      case '--model': opts.model = value(i, flag); i++; break;
      case '--set': opts.set = value(i, flag); i++; break;
      case '--family': opts.family = value(i, flag); i++; break;
      case '--timeout': {
        const n = Number(value(i, flag));
        if (!(n > 0)) throw new UsageError('--timeout must be a positive number of seconds');
        opts.timeoutSeconds = n;
        i++;
        break;
      }
      case '--out': opts.out = value(i, flag); i++; break;
      default: throw new UsageError(`unknown argument: ${flag}`);
    }
  }
  if (!SETS.includes(opts.set)) throw new UsageError(`--set must be small or full, got "${opts.set}"`);
  if (!opts.dryRun && !opts.compare && !opts.model) throw new UsageError('--model is required (or use --dry-run or --compare)');
  return opts;
}

const familyDirs = () => fs.readdirSync(CASES_DIR, { withFileTypes: true })
  .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
  .map((e) => e.name)
  .sort();

function dryRun({ set, family }) {
  const cases = loadCases(CASES_DIR, { set, family });
  const families = family ? [family] : familyDirs();
  for (const fam of families) {
    const n = cases.filter((c) => c.family === fam).length;
    console.log(`eval: ${n} cases (set ${set}) ${fam}`);
  }
  return 0;
}

const TOKEN_KEYS = ['input', 'output', 'cacheRead', 'cacheCreation'];
const tokensOf = (u) => TOKEN_KEYS.reduce((sum, k) => sum + (u?.[k] ?? 0), 0);

function gitHead() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch {
    return null;
  }
}

function summaryLine(run) {
  const t = run.totals;
  return `pass rate ${(t.passRate * 100).toFixed(1)}% (${t.passed}/${run.meta.cases}), mean score ${t.meanScore}, median ${t.medianMs} ms, `
    + `tokens ${t.tokens}, est USD ${t.estimatedUsd}`;
}

function promptsLine(run) {
  const refs = [...new Set(run.results.map((r) => r.prompt).filter(Boolean))];
  return refs.length ? `prompts: ${refs.join(', ')}` : null;
}

function printRunSummary(run) {
  console.log(`eval: model ${run.meta.model}, set ${run.meta.set}${run.meta.family ? `, family ${run.meta.family}` : ''}`);
  console.log(summaryLine(run));
  const prompts = promptsLine(run);
  if (prompts) console.log(prompts);
  for (const r of run.results.filter((x) => !x.passed)) {
    const why = r.error
      ? `error: ${r.error}`
      : r.checks.filter((c) => !c.pass).map((c) => c.detail).join(' | ') || 'no required check passed';
    console.log(`FAIL ${r.id}: ${why}`);
  }
}

async function compare([fileA, fileB]) {
  const a = JSON.parse(fs.readFileSync(fileA, 'utf8'));
  const b = JSON.parse(fs.readFileSync(fileB, 'utf8'));
  const cmp = compareEvalRuns(a, b);
  for (const c of cmp.cases) {
    if (c.change === 'same') continue;
    console.log(`${c.change.padEnd(7)} ${c.id}: ${c.a.passed ? 'pass' : 'fail'} ${c.a.score} -> ${c.b.passed ? 'pass' : 'fail'} ${c.b.score}`);
  }
  const s = cmp.summary;
  if (s.onlyInA.length) console.log(`only in A: ${s.onlyInA.join(', ')}`);
  if (s.onlyInB.length) console.log(`only in B: ${s.onlyInB.join(', ')}`);
  console.log(`A (${s.models.a}): ${summaryLine(a)}`);
  console.log(`B (${s.models.b}): ${summaryLine(b)}`);
  console.log(`compare: better ${s.better}, worse ${s.worse}, same ${s.same}; verdict ${s.verdict}`);
  return 0;
}

async function run({ model, set, family, timeoutSeconds, out }) {
  const cases = loadCases(CASES_DIR, { set, family });
  if (!cases.length) throw new Error(`no cases for set ${set}${family ? ` family ${family}` : ''}`);
  // Isolate the run: a temp data dir for the DB, and no inherited DB path that would point at real data.
  for (const k of ['LLMIDE_DB_PATH', 'LLMIDE_AGENT_DB_PATH', 'LLMIDE_BACKUP_DIR']) delete process.env[k];
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llmide-eval-'));
  process.env.LLMIDE_DATA_DIR = dataDir;
  // Throwaway JWT and vault keys: with both set, config never reads the checkout's kb/.dev-secrets.json.
  process.env.LLMIDE_JWT_SECRET ||= crypto.randomBytes(24).toString('hex');
  process.env.LLMIDE_VAULT_KEY ||= crypto.randomBytes(24).toString('hex');
  const outFile = out ?? path.join(os.tmpdir(), `eval-${model.replace(/[^A-Za-z0-9._-]/g, '_')}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  // Ctrl-C or a kill must not leave the temp data dir behind.
  const bail = () => {
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* best effort */ }
    process.exit(130);
  };
  process.once('SIGINT', bail);
  process.once('SIGTERM', bail);
  try {
    // Dynamic imports: config reads LLMIDE_DATA_DIR at load time, so these must come after it is set.
    const dbMod = await import('../extension/kb/db.mjs');
    const { registerUser } = await import('../extension/server/users.mjs');
    const { runClaude } = await import('../extension/providers/runtime.mjs');
    const usageMod = await import('../extension/kb/usage.mjs');
    const { makeAdapters, FAMILIES } = await import('../extension/evals/adapters.mjs');
    const db = dbMod.getDb();
    const { id: userId } = registerUser(db, { email: 'eval@example.com', password: 'eval-run-12345' });

    const SUM_SQL = 'SELECT COALESCE(SUM(input_tokens),0) AS input, COALESCE(SUM(output_tokens),0) AS output, '
      + 'COALESCE(SUM(cache_read_tokens),0) AS cacheRead, COALESCE(SUM(cache_creation_tokens),0) AS cacheCreation '
      + 'FROM usage_ledger WHERE user_id = ?';
    const readUsage = () => db.prepare(SUM_SQL).get(userId);

    // Usage per case: the ledger delta around each adapter call, keyed by the case's input object (runEval passes it through).
    const usageByInput = new Map();
    const real = makeAdapters({ runClaude, userId });
    const adapters = {};
    for (const fam of FAMILIES) {
      adapters[fam] = async (input, ctx) => {
        const before = readUsage();
        try {
          return await real[fam](input, ctx);
        } finally {
          const after = readUsage();
          const usage = Object.fromEntries(TOKEN_KEYS.map((k) => [k, after[k] - before[k]]));
          const estimatedUsd = usageMod.estimateTurnCostUsd(model, {
            inputTokens: usage.input, outputTokens: usage.output,
            cacheReadTokens: usage.cacheRead, cacheCreationTokens: usage.cacheCreation,
          });
          usageByInput.set(input, { usage, estimatedUsd });
        }
      };
    }

    const result = await runEval({ cases, adapters, model, timeoutMs: timeoutSeconds * 1000 });
    const byId = new Map(cases.map((c) => [c.id, c]));
    for (const r of result.results) {
      const u = usageByInput.get(byId.get(r.id).input);
      if (u) {
        r.usage = u.usage;
        r.estimatedUsd = u.estimatedUsd;
      }
    }
    const tokens = result.results.reduce((s, r) => s + tokensOf(r.usage), 0);
    const estimatedUsd = Math.round(result.results.reduce((s, r) => s + (r.estimatedUsd ?? 0), 0) * 1e6) / 1e6;
    const run = {
      ...result,
      meta: { ...result.meta, set, family: family ?? null, gitHead: gitHead() },
      totals: { ...result.totals, tokens, estimatedUsd },
    };
    fs.writeFileSync(outFile, `${JSON.stringify(run, null, 2)}\n`);
    printRunSummary(run);
    console.log(`wrote ${outFile}`);
    return 0;
  } finally {
    process.removeListener('SIGINT', bail);
    process.removeListener('SIGTERM', bail);
    try { (await import('../extension/kb/db.mjs')).closeDb(); } catch { /* DB never opened */ }
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

export async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    console.error(`eval: ${err.message}\n${USAGE}`);
    return 2;
  }
  try {
    if (opts.compare) return await compare(opts.compare);
    if (opts.dryRun) return dryRun(opts);
    return await run({ ...opts, timeoutSeconds: opts.timeoutSeconds, out: opts.out });
  } catch (err) {
    console.error(`eval: ${err.message}`);
    return 1;
  }
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
