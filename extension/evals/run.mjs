// Runs cases through per-family adapters and compares two runs.
// An adapter is async (input, { model, signal }) => output; it should call the real feature
// with an injected _runClaude that forces the model (see README.md). On timeout the
// signal is aborted so the adapter can stop its work.

import { scoreCase } from './checks.mjs';

const round3 = (x) => Math.round(x * 1000) / 1000;
const MAX_ERROR = 500;
const SCORE_EPSILON = 0.0005;
const DEFAULT_TIMEOUT_MS = 120_000;

function errorText(err) {
  const text = String(err?.message ?? err);
  return text.length > MAX_ERROR ? `${text.slice(0, MAX_ERROR)}...` : text;
}

// Kept local so the eval harness does not depend on the token bench script.
function median(values) {
  const v = values.slice().sort((x, y) => x - y);
  if (!v.length) return 0;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : Math.round((v[mid - 1] + v[mid]) / 2);
}

export async function runEval({ cases, adapters, model, now = () => Date.now(), timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const t0 = now();
  const results = [];
  for (const c of cases) {
    const adapter = adapters?.[c.family];
    if (typeof adapter !== 'function') {
      results.push({ id: c.id, family: c.family, prompt: null, passed: false, score: 0, ms: 0, error: `no adapter for family ${c.family}`, checks: [] });
      continue;
    }
    const prompt = adapter.promptRef ?? null; // the prompt version the adapter's feature runs (schema/prompts)
    const start = now();
    const controller = new AbortController();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`timeout after ${Number((timeoutMs / 1000).toFixed(1))} s`));
      }, timeoutMs);
    });
    let output;
    let error = null;
    try {
      output = await Promise.race([adapter(c.input, { model, signal: controller.signal }), timeout]);
    } catch (err) {
      error = errorText(err);
    } finally {
      clearTimeout(timer);
    }
    const ms = now() - start;
    if (error !== null) {
      results.push({ id: c.id, family: c.family, prompt, passed: false, score: 0, ms, error, checks: [] });
      continue;
    }
    const scored = scoreCase(c.checks, output);
    results.push({ id: c.id, family: c.family, prompt, passed: scored.passed, score: scored.score, ms, error: null, checks: scored.results });
  }
  const n = results.length;
  const passed = results.filter((r) => r.passed).length;
  const errored = results.filter((r) => r.error !== null).length;
  const meanScore = n ? results.reduce((sum, r) => sum + r.score, 0) / n : 0;
  return {
    meta: { model, cases: n, startedAt: new Date(t0).toISOString(), ms: now() - t0 },
    results,
    totals: {
      passed,
      failed: n - passed - errored,
      errored,
      passRate: n ? round3(passed / n) : 0,
      meanScore: round3(meanScore),
      medianMs: median(results.map((r) => r.ms)),
    },
  };
}

function changeOf(a, b) {
  if (b.passed && !a.passed) return 'better';
  if (a.passed && !b.passed) return 'worse';
  if (b.score > a.score + SCORE_EPSILON) return 'better';
  if (a.score > b.score + SCORE_EPSILON) return 'worse';
  return 'same';
}

/**
 * Compares two runs (a = before, b = after). Returns { cases, summary }.
 * verdict: 'worse' if any case got worse or b's passRate is lower; 'better' if
 * none got worse and at least one got better; otherwise 'same'.
 * summary.sameCaseSet is true when both runs have the same case ids.
 */
export function compareEvalRuns(a, b) {
  const aById = new Map(a.results.map((r) => [r.id, r]));
  const bById = new Map(b.results.map((r) => [r.id, r]));
  const cases = [];
  const onlyInA = [];
  for (const [id, ra] of aById) {
    const rb = bById.get(id);
    if (!rb) {
      onlyInA.push(id);
      continue;
    }
    cases.push({
      id,
      a: { passed: ra.passed, score: ra.score },
      b: { passed: rb.passed, score: rb.score },
      change: changeOf(ra, rb),
    });
  }
  const onlyInB = [...bById.keys()].filter((id) => !aById.has(id));
  const count = (kind) => cases.filter((c) => c.change === kind).length;
  const better = count('better');
  const worse = count('worse');
  const same = count('same');
  const passRate = { a: a.totals.passRate, b: b.totals.passRate };
  let verdict = 'same';
  if (worse > 0 || passRate.b < passRate.a) verdict = 'worse';
  else if (better > 0) verdict = 'better';
  const models = { a: a.meta?.model ?? null, b: b.meta?.model ?? null };
  const sameCaseSet = onlyInA.length === 0 && onlyInB.length === 0;
  return {
    cases,
    summary: { better, worse, same, onlyInA, onlyInB, passRate, verdict, models, sameCaseSet },
  };
}
