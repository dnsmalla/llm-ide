import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CHECK_TYPES, getPath, runCheck, scoreCase } from '../evals/checks.mjs';
import { loadCases, validateCase } from '../evals/cases.mjs';
import { runEval, compareEvalRuns } from '../evals/run.mjs';

const OUT = { category: 'receipt', tldr: 'Your Invoice is ready', tags: ['Billing', 'urgent'], todos: [{ title: 'Pay invoice' }], count: 3 };

test('getPath reads nested, indexed and top-level values; absent paths are undefined', () => {
  assert.equal(getPath(OUT, 'category'), 'receipt');
  assert.equal(getPath(OUT, 'todos.0.title'), 'Pay invoice');
  assert.equal(getPath(OUT, ''), OUT);
  assert.equal(getPath(OUT, 'todos.1.title'), undefined);
  assert.equal(getPath(OUT, 'missing.deep'), undefined);
  assert.equal(getPath(null, 'a'), undefined);
  assert.equal(getPath(OUT, 'category.length'), undefined);
});

test('getPath ignores inherited properties and reads own __proto__ keys', () => {
  assert.equal(getPath({}, '__proto__'), undefined);
  assert.equal(getPath({}, 'constructor.name'), undefined);
  assert.equal(getPath(JSON.parse('{"__proto__":{"a":1}}'), '__proto__.a'), 1);
  assert.equal(getPath([[1]], '0.0'), 1);
});

test('equals passes on deep equality and fails with detail', () => {
  assert.deepEqual(runCheck({ type: 'equals', path: 'todos', value: [{ title: 'Pay invoice' }] }, OUT), { type: 'equals', path: 'todos', pass: true, detail: '' });
  const bad = runCheck({ type: 'equals', path: 'category', value: 'work' }, OUT);
  assert.equal(bad.pass, false);
  assert.match(bad.detail, /expected "work", got "receipt"/);
});

test('oneOf passes when the value is in the list', () => {
  assert.equal(runCheck({ type: 'oneOf', path: 'category', values: ['receipt', 'work'] }, OUT).pass, true);
  assert.equal(runCheck({ type: 'oneOf', path: 'category', values: ['work'] }, OUT).pass, false);
});

test('includes: substring (case-insensitive), array element, and string-array substring', () => {
  assert.equal(runCheck({ type: 'includes', path: 'tldr', value: 'INVOICE' }, OUT).pass, true);
  assert.equal(runCheck({ type: 'includes', path: 'tags', value: 'billing' }, OUT).pass, true);
  assert.equal(runCheck({ type: 'includes', path: 'tags', value: 'bill' }, OUT).pass, true);
  assert.equal(runCheck({ type: 'includes', path: 'todos', value: { title: 'Pay invoice' } }, OUT).pass, true);
  const miss = runCheck({ type: 'includes', path: 'tags', value: 'nope' }, OUT);
  assert.equal(miss.pass, false);
  assert.match(miss.detail, /expected to include "nope"/);
  assert.equal(runCheck({ type: 'includes', path: 'count', value: 3 }, OUT).pass, false);
});

test('notIncludes is the negation of includes', () => {
  assert.equal(runCheck({ type: 'notIncludes', path: 'tldr', value: 'refund' }, OUT).pass, true);
  const bad = runCheck({ type: 'notIncludes', path: 'tags', value: 'URGENT' }, OUT);
  assert.equal(bad.pass, false);
  assert.match(bad.detail, /expected not to include/);
});

test('matches uses a RegExp built from pattern and flags; invalid pattern fails with detail', () => {
  assert.equal(runCheck({ type: 'matches', path: 'tldr', pattern: '^your\\s+invoice', flags: 'i' }, OUT).pass, true);
  assert.equal(runCheck({ type: 'matches', path: 'tldr', pattern: '^invoice' }, OUT).pass, false);
  assert.equal(runCheck({ type: 'matches', path: 'count', pattern: '3' }, OUT).pass, false);
  const bad = runCheck({ type: 'matches', path: 'tldr', pattern: '(' }, OUT);
  assert.equal(bad.pass, false);
  assert.match(bad.detail, /invalid pattern/);
});

test('minItems / maxItems check array length', () => {
  assert.equal(runCheck({ type: 'minItems', path: 'tags', value: 2 }, OUT).pass, true);
  assert.equal(runCheck({ type: 'minItems', path: 'tags', value: 3 }, OUT).pass, false);
  assert.equal(runCheck({ type: 'maxItems', path: 'tags', value: 2 }, OUT).pass, true);
  assert.equal(runCheck({ type: 'maxItems', path: 'tags', value: 1 }, OUT).pass, false);
  assert.equal(runCheck({ type: 'minItems', path: 'tldr', value: 0 }, OUT).pass, false);
});

test('minLength / maxLength check string length', () => {
  assert.equal(runCheck({ type: 'minLength', path: 'category', value: 7 }, OUT).pass, true);
  assert.equal(runCheck({ type: 'minLength', path: 'category', value: 8 }, OUT).pass, false);
  assert.equal(runCheck({ type: 'maxLength', path: 'category', value: 7 }, OUT).pass, true);
  const bad = runCheck({ type: 'maxLength', path: 'category', value: 3 }, OUT);
  assert.equal(bad.pass, false);
  assert.match(bad.detail, /expected length at most 3, got 7/);
});

test('type checks the JSON type, with array and null distinct from object', () => {
  assert.equal(runCheck({ type: 'type', path: 'tags', value: 'array' }, OUT).pass, true);
  assert.equal(runCheck({ type: 'type', path: 'tags', value: 'object' }, OUT).pass, false);
  assert.equal(runCheck({ type: 'type', path: 'count', value: 'number' }, OUT).pass, true);
  assert.equal(runCheck({ type: 'type', path: 'nothere', value: 'null' }, OUT).pass, false);
  assert.equal(runCheck({ type: 'type', path: 'tldr', value: 'string' }, { tldr: null }).pass, false);
  assert.equal(runCheck({ type: 'type', path: 'x', value: 'null' }, { x: null }).pass, true);
  assert.equal(runCheck({ type: 'type', path: 'x', value: 'boolean' }, { x: true }).pass, true);
});

test('every check type in CHECK_TYPES is handled (no unknown-type fallback)', () => {
  for (const type of CHECK_TYPES) {
    assert.notEqual(runCheck({ type, path: '', value: 1, values: [1], pattern: 'a' }, 'a').detail, 'unknown check type', type);
  }
  assert.deepEqual([...CHECK_TYPES].sort(), ['equals', 'includes', 'matches', 'maxItems', 'maxLength', 'minItems', 'minLength', 'notIncludes', 'oneOf', 'type']);
});

test('unknown check type fails with "unknown check type"', () => {
  assert.deepEqual(runCheck({ type: 'judge', path: '', value: 1 }, OUT), { type: 'judge', path: '', pass: false, detail: 'unknown check type' });
});

test('scoreCase: required failures fail the case, optional failures only lower the score', () => {
  const checks = [
    { type: 'equals', path: 'category', value: 'receipt' },
    { type: 'includes', path: 'tags', value: 'nope', required: false },
  ];
  const s = scoreCase(checks, OUT);
  assert.equal(s.passed, true);
  assert.equal(s.score, 0.5);
  assert.equal(s.results.length, 2);
  const req = scoreCase([{ type: 'equals', path: 'category', value: 'work' }, { type: 'equals', path: 'count', value: 3 }], OUT);
  assert.equal(req.passed, false);
  assert.equal(req.score, 0.5);
});

test('scoreCase: score is rounded to 3 decimals; zero checks never pass', () => {
  const checks = [{ type: 'type', path: 'tags', value: 'array' }, { type: 'type', path: 'tags', value: 'object' }, { type: 'type', path: 'tags', value: 'object' }];
  assert.equal(scoreCase(checks, OUT).score, 0.333);
  assert.deepEqual(scoreCase([], OUT), { passed: false, score: 0, results: [] });
});

test('validateCase accepts a good case and reports each problem', () => {
  const good = { id: 'email-invoice-1', family: 'email-classify', sets: ['small'], input: {}, checks: [{ type: 'equals', path: 'a', value: 1 }] };
  assert.deepEqual(validateCase(good), []);
  assert.ok(validateCase(null).length > 0);
  const bad = { id: 'A', family: 'x', sets: ['medium'], input: [], checks: [{ type: 'nope', path: 3 }, 'str'] };
  const problems = validateCase(bad);
  assert.ok(problems.some((p) => p.startsWith('id ')));
  assert.ok(problems.some((p) => p.startsWith('family ')));
  assert.ok(problems.some((p) => p.startsWith('sets ')));
  assert.ok(problems.some((p) => p.startsWith('input ')));
  assert.ok(problems.some((p) => p.includes('checks[0].type unknown')));
  assert.ok(problems.some((p) => p.includes('checks[0].path must be a string')));
  assert.ok(problems.some((p) => p.includes('checks[1] must be an object')));
  assert.ok(validateCase({ ...good, checks: [] }).some((p) => p.startsWith('checks ')));
});

test('validateCase checks each check type\'s arguments at load time', () => {
  const base = { id: 'ok-case', family: 'fam', sets: ['small'], input: {} };
  const check = (c) => validateCase({ ...base, checks: [{ path: 'a', ...c }, { type: 'equals', path: 'a', value: 1 }] });
  const expectProblem = (c, text) => {
    const problems = check(c);
    assert.ok(problems.some((p) => p.includes(`checks[0] (${c.type}): ${text}`)), `${c.type}: ${JSON.stringify(problems)}`);
  };
  // matches
  expectProblem({ type: 'matches', pattern: 5 }, 'pattern must be a string');
  expectProblem({ type: 'matches', pattern: '(' }, 'invalid pattern: ');
  expectProblem({ type: 'matches', pattern: 'a', flags: 1 }, 'flags must be a string');
  assert.deepEqual(check({ type: 'matches', pattern: '^a', flags: 'i' }), []);
  // minItems, maxItems, minLength, maxLength
  for (const type of ['minItems', 'maxItems', 'minLength', 'maxLength']) {
    expectProblem({ type, value: -1 }, 'value must be a non-negative integer');
    expectProblem({ type, value: 1.5 }, 'value must be a non-negative integer');
    expectProblem({ type, value: '2' }, 'value must be a non-negative integer');
    assert.deepEqual(check({ type, value: 0 }), []);
  }
  // oneOf
  expectProblem({ type: 'oneOf', values: 'a' }, 'values must be an array');
  // equals, includes, notIncludes, type need a value
  for (const type of ['equals', 'includes', 'notIncludes', 'type']) {
    expectProblem({ type }, 'value is required');
  }
  // type value must be a JSON type name
  expectProblem({ type: 'type', value: 'integer' }, 'value must be one of string, number, boolean, array, object, null');
  assert.deepEqual(check({ type: 'type', value: 'null' }), []);
  // required must be a boolean
  expectProblem({ type: 'equals', value: 1, required: 'yes' }, 'required must be a boolean');
  // at least one required check
  const optionalOnly = validateCase({ ...base, checks: [{ type: 'equals', path: 'a', value: 1, required: false }] });
  assert.ok(optionalOnly.some((p) => p.startsWith('checks needs at least one required check')));
});

function caseFile(root, family, id, extra = {}) {
  const dir = path.join(root, family);
  fs.mkdirSync(dir, { recursive: true });
  const obj = { id, family, sets: ['small'], input: { x: 1 }, checks: [{ type: 'equals', path: 'x', value: 1 }], ...extra };
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(obj));
  return obj;
}

test('loadCases loads, sorts by id and filters by set and family', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evals-load-'));
  try {
    caseFile(root, 'email-classify', 'b-case');
    caseFile(root, 'email-classify', 'a-case', { sets: ['full'] });
    caseFile(root, 'other-fam', 'c-case', { sets: ['small', 'full'] });
    assert.deepEqual(loadCases(root).map((c) => c.id), ['b-case', 'c-case']);
    assert.deepEqual(loadCases(root, { set: 'full' }).map((c) => c.id), ['a-case', 'c-case']);
    assert.deepEqual(loadCases(root, { family: 'other-fam' }).map((c) => c.id), ['c-case']);
    assert.deepEqual(loadCases(root, { family: 'missing-fam' }), []);
    assert.throws(() => loadCases(root, { set: 'huge' }), /set must be one of/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('loadCases throws one error listing an invalid file with its path', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evals-bad-'));
  try {
    caseFile(root, 'email-classify', 'good-one');
    caseFile(root, 'email-classify', 'bad-one', { sets: ['medium'] });
    fs.writeFileSync(path.join(root, 'email-classify', 'broken.json'), '{nope');
    assert.throws(() => loadCases(root), (err) => {
      assert.match(err.message, /bad-one\.json: sets must be/);
      assert.match(err.message, /broken\.json: invalid JSON/);
      assert.doesNotMatch(err.message, /good-one/);
      return true;
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('loadCases skips a case file over 1 MiB and names its size', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evals-big-'));
  try {
    caseFile(root, 'email-classify', 'small-one');
    const size = 1024 * 1024 + 1;
    fs.writeFileSync(path.join(root, 'email-classify', 'big-one.json'), 'x'.repeat(size));
    assert.throws(() => loadCases(root), (err) => {
      assert.match(err.message, new RegExp(`big-one\\.json: case file is ${size} bytes, over the 1 MiB limit`));
      assert.doesNotMatch(err.message, /small-one/);
      return true;
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('loadCases rejects a case whose family differs from its folder', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evals-fam-'));
  try {
    caseFile(root, 'email-classify', 'wrong-folder', { family: 'other-fam' });
    assert.throws(() => loadCases(root), /must match folder "email-classify"/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('loadCases rejects duplicate ids across families', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evals-dup-'));
  try {
    caseFile(root, 'email-classify', 'same-id');
    caseFile(root, 'other-fam', 'same-id');
    assert.throws(() => loadCases(root), /duplicate id "same-id"/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runEval: pass, failed check, throw, and missing adapter', async () => {
  const cases = [
    { id: 'a-pass', family: 'fam', input: { n: 1 }, checks: [{ type: 'equals', path: 'n', value: 1 }] },
    { id: 'b-fail', family: 'fam', input: { n: 2 }, checks: [{ type: 'equals', path: 'n', value: 1 }] },
    { id: 'c-throw', family: 'fam', input: {}, checks: [{ type: 'equals', path: 'n', value: 1 }] },
    { id: 'd-noadapter', family: 'ghost', input: {}, checks: [{ type: 'equals', path: 'n', value: 1 }] },
  ];
  const seen = [];
  const adapters = {
    fam: async (input, { model }) => {
      seen.push(model);
      if (input.n === undefined) throw new Error('boom'.repeat(200));
      return { n: input.n };
    },
  };
  let t = 1000;
  const run = await runEval({ cases, adapters, model: 'm-1', now: () => (t += 10) });
  assert.deepEqual(seen, ['m-1', 'm-1', 'm-1']);
  assert.equal(run.meta.model, 'm-1');
  assert.equal(run.meta.cases, 4);
  assert.equal(run.meta.startedAt, new Date(1010).toISOString());
  const [pass, fail, thrown, noad] = run.results;
  assert.equal(pass.passed, true);
  assert.equal(pass.score, 1);
  assert.equal(pass.error, null);
  assert.equal(fail.passed, false);
  assert.equal(fail.score, 0);
  assert.equal(fail.checks[0].pass, false);
  assert.equal(thrown.error.length, 503);
  assert.ok(thrown.error.endsWith('...'));
  assert.equal(thrown.passed, false);
  assert.equal(noad.error, 'no adapter for family ghost');
  assert.equal(noad.ms, 0);
  assert.deepEqual(run.totals, {
    passed: 1, failed: 1, errored: 2, passRate: 0.25, meanScore: 0.25, medianMs: 10,
  });
});

test('runEval: a case that never settles is aborted at timeoutMs and recorded as timed out', async () => {
  let received;
  const cases = [{ id: 'hang', family: 'fam', input: {}, checks: [{ type: 'equals', path: 'n', value: 1 }] }];
  const adapters = {
    fam: (input, opts) => {
      received = opts.signal;
      return new Promise(() => {});
    },
  };
  const run = await runEval({ cases, adapters, model: 'm', timeoutMs: 50 });
  const [r] = run.results;
  assert.equal(r.error, 'timeout after 0.1 s');
  assert.equal(r.passed, false);
  assert.equal(r.score, 0);
  assert.equal(received.aborted, true, 'the adapter signal is aborted on timeout');
  assert.equal(run.totals.errored, 1);
});

test('compareEvalRuns: better, worse, same, onlyIn, and verdicts', () => {
  const r = (id, passed, score) => ({ id, passed, score });
  const mk = (results) => ({ results, totals: { passRate: results.filter((x) => x.passed).length / results.length } });
  const a = mk([r('x', false, 0.5), r('y', true, 1), r('z', true, 1), r('gone', true, 1)]);
  const b = mk([r('x', true, 1), r('y', true, 1), r('z', true, 1), r('new', true, 1)]);
  const cmp = compareEvalRuns(a, b);
  assert.deepEqual(cmp.cases.map((c) => c.change), ['better', 'same', 'same']);
  assert.deepEqual(cmp.cases[0], { id: 'x', a: { passed: false, score: 0.5 }, b: { passed: true, score: 1 }, change: 'better' });
  assert.deepEqual(cmp.summary.onlyInA, ['gone']);
  assert.deepEqual(cmp.summary.onlyInB, ['new']);
  assert.equal(cmp.summary.sameCaseSet, false);
  assert.deepEqual(cmp.summary.models, { a: null, b: null }, 'runs without meta have no model');
  assert.equal(cmp.summary.better, 1);
  assert.equal(cmp.summary.worse, 0);
  assert.equal(cmp.summary.same, 2);
  assert.deepEqual(cmp.summary.passRate, { a: 0.75, b: 1 });
  assert.equal(cmp.summary.verdict, 'better');

  const worseRun = mk([r('x', false, 0.5), r('y', false, 0.9), r('z', true, 1)]);
  const w = compareEvalRuns(a, worseRun);
  assert.equal(w.cases.find((c) => c.id === 'y').change, 'worse');
  assert.equal(w.summary.verdict, 'worse');

  const scoreUp = compareEvalRuns(mk([r('p', false, 0.2)]), mk([r('p', false, 0.6)]));
  assert.equal(scoreUp.cases[0].change, 'better');
  const scoreDown = compareEvalRuns(mk([r('p', false, 0.6)]), mk([r('p', false, 0.2)]));
  assert.equal(scoreDown.cases[0].change, 'worse');
  const tiny = compareEvalRuns(mk([r('p', false, 0.5)]), mk([r('p', false, 0.5004)]));
  assert.equal(tiny.cases[0].change, 'same');

  const same = compareEvalRuns(a, a);
  assert.equal(same.summary.verdict, 'same');
  assert.equal(same.summary.sameCaseSet, true);
  const withModels = compareEvalRuns({ ...a, meta: { model: 'opus-x' } }, { ...b, meta: { model: 'sonnet-y' } });
  assert.deepEqual(withModels.summary.models, { a: 'opus-x', b: 'sonnet-y' });
  assert.equal(compareEvalRuns(mk([r('p', true, 1)]), mk([r('p', true, 1)])).summary.sameCaseSet, true);
  assert.equal(same.summary.better + same.summary.worse + same.summary.same, 4);

  // Pass-rate drop with no per-case worse still gives 'worse'.
  const fewer = { results: [r('x', true, 1), r('y', true, 1)], totals: { passRate: 0.5 } };
  const more = { results: [r('x', true, 1), r('y', true, 1)], totals: { passRate: 0.75 } };
  assert.equal(compareEvalRuns(more, fewer).summary.verdict, 'worse');
});
