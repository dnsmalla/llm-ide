// Deterministic scoring for golden evals. Pure: no I/O, no model calls.
// A check reads one value from a feature's output (by dotted path) and passes or fails.

import { isDeepStrictEqual } from 'node:util';

export const CHECK_TYPES = [
  'equals', 'oneOf', 'includes', 'notIncludes', 'matches',
  'minItems', 'maxItems', 'minLength', 'maxLength', 'type',
];

const short = (x) => {
  const text = x === undefined ? 'undefined' : JSON.stringify(x);
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
};

/** Reads a dotted path ("todos.0.title"). "" returns the whole value; absent paths return undefined. */
export function getPath(value, path) {
  if (!path) return value;
  let cur = value;
  for (const seg of String(path).split('.')) {
    if (cur == null || typeof cur !== 'object' || !Object.hasOwn(cur, seg)) return undefined;
    cur = cur[seg];
  }
  return cur;
}

function contains(actual, value) {
  if (typeof actual === 'string') {
    return typeof value === 'string' && actual.toLowerCase().includes(value.toLowerCase());
  }
  if (Array.isArray(actual)) {
    return actual.some((el) => isDeepStrictEqual(el, value)
      || (typeof el === 'string' && typeof value === 'string' && el.toLowerCase().includes(value.toLowerCase())));
  }
  return false;
}

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

// Each evaluator returns { pass, detail }; detail is only read on failure.
const EVALUATORS = {
  equals: (c, a) => ({ pass: isDeepStrictEqual(a, c.value), detail: `expected ${short(c.value)}, got ${short(a)}` }),
  oneOf: (c, a) => ({
    pass: Array.isArray(c.values) && c.values.some((v) => isDeepStrictEqual(v, a)),
    detail: `expected one of ${short(c.values)}, got ${short(a)}`,
  }),
  includes: (c, a) => ({ pass: contains(a, c.value), detail: `expected to include ${short(c.value)}, got ${short(a)}` }),
  notIncludes: (c, a) => ({ pass: !contains(a, c.value), detail: `expected not to include ${short(c.value)}` }),
  matches: (c, a) => {
    let re;
    try {
      re = new RegExp(c.pattern, c.flags ?? '');
    } catch (err) {
      return { pass: false, detail: `invalid pattern: ${err.message}` };
    }
    return { pass: typeof a === 'string' && re.test(a), detail: `expected to match /${c.pattern}/, got ${short(a)}` };
  },
  minItems: (c, a) => ({ pass: Array.isArray(a) && a.length >= c.value, detail: `expected at least ${c.value} items, got ${Array.isArray(a) ? a.length : short(a)}` }),
  maxItems: (c, a) => ({ pass: Array.isArray(a) && a.length <= c.value, detail: `expected at most ${c.value} items, got ${Array.isArray(a) ? a.length : short(a)}` }),
  minLength: (c, a) => ({ pass: typeof a === 'string' && a.length >= c.value, detail: `expected length at least ${c.value}, got ${typeof a === 'string' ? a.length : short(a)}` }),
  maxLength: (c, a) => ({ pass: typeof a === 'string' && a.length <= c.value, detail: `expected length at most ${c.value}, got ${typeof a === 'string' ? a.length : short(a)}` }),
  type: (c, a) => ({ pass: typeOf(a) === c.value, detail: `expected type ${c.value}, got ${typeOf(a)}` }),
};

/** Runs one check against the whole output. Returns { type, path, pass, detail }. */
export function runCheck(check, output) {
  const type = check?.type;
  const path = typeof check?.path === 'string' ? check.path : '';
  if (!CHECK_TYPES.includes(type)) return { type, path, pass: false, detail: 'unknown check type' };
  const { pass, detail } = EVALUATORS[type](check, getPath(output, path));
  const where = path ? ` at ${path}` : '';
  return { type, path, pass, detail: pass ? '' : `${type}${where}: ${detail}` };
}

/**
 * Scores a case. Every check counts toward `score`; only checks that are not
 * `"required": false` decide `passed`. A case with no checks never passes.
 */
export function scoreCase(checks, output) {
  if (!Array.isArray(checks) || checks.length === 0) return { passed: false, score: 0, results: [] };
  const results = checks.map((c) => ({ ...runCheck(c, output), required: c.required !== false }));
  const hits = results.filter((r) => r.pass).length;
  return {
    passed: results.every((r) => r.pass || !r.required),
    score: Math.round((hits / results.length) * 1000) / 1000,
    results,
  };
}
