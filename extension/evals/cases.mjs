// Loads golden eval cases: dir/<family>/*.json, one JSON case per file.

import fs from 'node:fs';
import path from 'node:path';
import { CHECK_TYPES } from './checks.mjs';

const ID_RE = /^[a-z0-9][a-z0-9-]{1,79}$/;
const FAMILY_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
const SETS = ['small', 'full'];
const TYPE_NAMES = ['string', 'number', 'boolean', 'array', 'object', 'null'];
const NON_NEGATIVE_INT_CHECKS = ['minItems', 'maxItems', 'minLength', 'maxLength'];
const VALUE_CHECKS = ['equals', 'includes', 'notIncludes', 'type'];
const MAX_CASE_BYTES = 1024 * 1024;

/** Returns the problems with one check object (its type and path are already known to be well-formed). */
function checkProblems(c, i) {
  const at = `checks[${i}] (${c.type})`;
  const problems = [];
  if (c.required !== undefined && typeof c.required !== 'boolean') problems.push(`${at}: required must be a boolean`);
  if (c.type === 'matches') {
    if (typeof c.pattern !== 'string') {
      problems.push(`${at}: pattern must be a string`);
    } else if (c.flags !== undefined && typeof c.flags !== 'string') {
      problems.push(`${at}: flags must be a string`);
    } else {
      try {
        new RegExp(c.pattern, c.flags ?? '');
      } catch (err) {
        problems.push(`${at}: invalid pattern: ${err.message}`);
      }
    }
  } else if (NON_NEGATIVE_INT_CHECKS.includes(c.type)) {
    if (!(Number.isInteger(c.value) && c.value >= 0)) problems.push(`${at}: value must be a non-negative integer`);
  } else if (c.type === 'oneOf') {
    if (!Array.isArray(c.values)) problems.push(`${at}: values must be an array`);
  } else if (VALUE_CHECKS.includes(c.type)) {
    if (!('value' in c)) {
      problems.push(`${at}: value is required`);
    } else if (c.type === 'type' && !TYPE_NAMES.includes(c.value)) {
      problems.push(`${at}: value must be one of ${TYPE_NAMES.join(', ')}`);
    }
  }
  return problems;
}

/** Returns a list of problems with a parsed case object. Empty list = valid. */
export function validateCase(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return ['case must be a JSON object'];
  const problems = [];
  if (typeof obj.id !== 'string' || !ID_RE.test(obj.id)) problems.push(`id must match ${ID_RE}`);
  if (typeof obj.family !== 'string' || !FAMILY_RE.test(obj.family)) problems.push(`family must match ${FAMILY_RE}`);
  if (!Array.isArray(obj.sets) || obj.sets.length === 0 || !obj.sets.every((s) => SETS.includes(s))) {
    problems.push(`sets must be a non-empty array of ${SETS.join(' or ')}`);
  }
  if (!obj.input || typeof obj.input !== 'object' || Array.isArray(obj.input)) problems.push('input must be an object');
  if (!Array.isArray(obj.checks) || obj.checks.length === 0) {
    problems.push('checks must be a non-empty array');
  } else {
    obj.checks.forEach((c, i) => {
      if (!c || typeof c !== 'object') {
        problems.push(`checks[${i}] must be an object`);
        return;
      }
      if (!CHECK_TYPES.includes(c.type)) problems.push(`checks[${i}].type unknown: ${JSON.stringify(c.type)}`);
      if (typeof c.path !== 'string') problems.push(`checks[${i}].path must be a string`);
      if (CHECK_TYPES.includes(c.type)) problems.push(...checkProblems(c, i));
    });
    if (!obj.checks.some((c) => c && typeof c === 'object' && c.required !== false)) {
      problems.push('checks needs at least one required check (required !== false)');
    }
  }
  return problems;
}

/**
 * Loads and filters cases. Throws one Error listing every invalid file and
 * duplicate id. Returns cases sorted by id.
 */
export function loadCases(dir, { set = 'small', family = null } = {}) {
  if (!SETS.includes(set)) throw new Error(`set must be one of ${SETS.join(', ')}, got "${set}"`);
  const problems = [];
  const seen = new Map();
  const cases = [];
  const families = fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && (!family || e.name === family))
    .map((e) => e.name)
    .sort();
  for (const fam of families) {
    const famDir = path.join(dir, fam);
    const files = fs.readdirSync(famDir).filter((f) => f.endsWith('.json')).sort();
    for (const file of files) {
      const where = path.join(famDir, file);
      const size = fs.statSync(where).size;
      if (size > MAX_CASE_BYTES) {
        problems.push(`${where}: case file is ${size} bytes, over the 1 MiB limit`);
        continue;
      }
      let obj;
      try {
        obj = JSON.parse(fs.readFileSync(where, 'utf8'));
      } catch (err) {
        problems.push(`${where}: invalid JSON (${err.message})`);
        continue;
      }
      const issues = validateCase(obj);
      if (obj?.family !== undefined && obj.family !== fam) issues.push(`family "${obj.family}" must match folder "${fam}"`);
      for (const p of issues) problems.push(`${where}: ${p}`);
      if (issues.length) continue;
      if (seen.has(obj.id)) {
        problems.push(`${where}: duplicate id "${obj.id}" (also in ${seen.get(obj.id)})`);
        continue;
      }
      seen.set(obj.id, where);
      cases.push(obj);
    }
  }
  if (problems.length) {
    throw new Error(`${problems.length} invalid eval case problem(s):\n${problems.join('\n')}`);
  }
  return cases
    .filter((c) => c.sets.includes(set))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
