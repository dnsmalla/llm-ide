// LLM progress (P5): the evaluation job. Runs the golden small set on the user's standard model and on a detected
// candidate (scripts/eval.mjs, a child process), compares them and stores the numbers. Never applies anything: the
// result is `proposed` (or `failed`) and the user decides. Runs without awaiting in the request; never rejects.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { killGroup, runGrouped, sanitizedEnv } from '../core/process-group.mjs';
import { getDb } from '../kb/db.mjs';
import { setStatus } from '../kb/llm-updates.mjs';
import { getTierRoutingConfig } from '../server/tier-routing.mjs';
import { ANTHROPIC_MODELS } from '../kb/model-ids.mjs';
import { logger } from '../core/logger.mjs';

// The eval process groups still running, so a quitting core can stop them (they are detached and would otherwise keep
// running, and spending, for up to the run's timeout).
const runningGroups = new Set();

/** Shutdown: SIGTERM every running eval process group. Returns how many were signalled. */
export function stopEvaluationsForExit() {
  let n = 0;
  for (const pid of runningGroups) {
    try { killGroup(pid, 'SIGTERM'); n += 1; } catch { /* already gone */ }
  }
  runningGroups.clear();
  return n;
}

export const EVAL_TIMEOUT_MS = 30 * 60 * 1000;
const KILL_GRACE_MS = 5000;
const REASON_CAP = 300;
const STDERR_TAIL = 2000;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const pick = (run) => ({
  model: run.meta?.model ?? null,
  passRate: num(run.totals?.passRate),
  meanScore: num(run.totals?.meanScore),
  medianMs: num(run.totals?.medianMs),
  tokens: num(run.totals?.tokens),
  estimatedUsd: num(run.totals?.estimatedUsd),
});

/** The user's standard model when its provider is anthropic, else the catalog default. */
export function baselineModelFor(userId) {
  const std = getTierRoutingConfig(userId, getDb()).tiers?.standard;
  return std?.provider === 'anthropic' && std.model ? std.model : ANTHROPIC_MODELS.default;
}

/**
 * Default runner: `node scripts/eval.mjs --model M --set S --out FILE` in the source checkout. Resolves with the parsed
 * run; rejects with a reason on a non-zero exit, a timeout or an unreadable result, carrying the stderr tail.
 */
// The eval child gets the sanitized base env plus the credentials its model calls need. Never LLMIDE_* (the server's own).
const CLI_ENV_PREFIXES = ['ANTHROPIC_', 'CLAUDE_'];
export function evalChildEnv(source = process.env) {
  const env = sanitizedEnv(source);
  for (const [k, v] of Object.entries(source)) {
    if (typeof v === 'string' && CLI_ENV_PREFIXES.some((p) => k.startsWith(p))) env[k] = v;
  }
  return env;
}

export async function spawnEvalCli({ cliPath, repoRoot, model, set, timeoutMs }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llmide-llm-eval-'));
  const outFile = path.join(dir, 'run.json');
  const fail = (reason, stderr = '') => Object.assign(new Error(reason), { stderrTail: stderr.slice(-STDERR_TAIL) });
  try {
    let r;
    try {
      // runGrouped kills the whole process group (the CLI's own children too) on timeout: SIGTERM, then SIGKILL after the grace.
      r = await runGrouped(process.execPath, [cliPath, '--model', model, '--set', set, '--out', outFile], {
        cwd: repoRoot, env: evalChildEnv(), signal: AbortSignal.timeout(timeoutMs), graceMs: KILL_GRACE_MS,
        onSpawn: (pid) => runningGroups.add(pid), onExit: (pid) => runningGroups.delete(pid),
      });
    } catch (err) {
      throw fail(`could not start the eval: ${err.message}`);
    }
    if (r.aborted) throw fail(`the eval timed out after ${Math.round(timeoutMs / 60000)} minutes`, r.stderr);
    if (r.code !== 0) throw fail(`the eval exited with code ${r.code}`, r.stderr);
    let run = null;
    try { run = JSON.parse(fs.readFileSync(outFile, 'utf8')); } catch { /* reported below */ }
    if (!run || !Array.isArray(run.results) || !run.totals || !run.meta) throw fail('the eval wrote no readable result', r.stderr);
    return run;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Evaluate candidate `model` against the user's baseline and store the result on update `id`. The row must already be
 * `evaluating`. Resolves to the final status; never rejects.
 */
export async function runLlmEvaluation({ userId, id, model, cliPath, repoRoot, runEvalCli = spawnEvalCli, now = Date.now }) {
  const mark = (status, evalResult) => {
    try { setStatus(userId, id, status, { eval: evalResult, now: now() }); } catch (err) {
      logger.warn('llm_eval_status_failed', { id, status, error: String(err?.message || err).slice(0, 200) });
    }
    return status;
  };
  const failWith = (err) => {
    const out = { error: String(err?.message || err).slice(0, REASON_CAP) };
    if (err?.stderrTail !== undefined) out.stderrTail = String(err.stderrTail).slice(-STDERR_TAIL);
    logger.warn('llm_eval_failed', { id, error: out.error });
    return mark('failed', out);
  };
  try {
    const baseline = baselineModelFor(userId);
    if (model === baseline) return mark('failed', { error: 'the candidate is already your standard model' });
    const run = (m) => runEvalCli({ cliPath, repoRoot, model: m, set: 'small', timeoutMs: EVAL_TIMEOUT_MS });
    const baselineRun = await run(baseline);
    const candidateRun = await run(model);
    // Loaded only when an evaluation runs: evals/ is not in the app bundle (stage-hash SKIP_TOP), and a bundled core
    // must still load this module (its route answers EVAL_UNAVAILABLE there).
    const { compareEvalRuns } = await import('../evals/run.mjs');
    const cmp = compareEvalRuns(baselineRun, candidateRun);
    return mark('proposed', {
      set: 'small',
      baseline: pick(baselineRun),
      candidate: pick(candidateRun),
      verdict: cmp.summary.verdict,
      sameCaseSet: cmp.summary.sameCaseSet,
      changed: cmp.cases.filter((c) => c.change !== 'same').map((c) => ({ id: c.id, change: c.change })),
      finishedAt: new Date(now()).toISOString(),
    });
  } catch (err) {
    return failWith(err);
  }
}
