// Code evidence for the Issue Generation plan. It never changes a decision on its own: Plan Director remains the
// authority for accepted work, and a new function/file can legitimately have no code yet. It records whether an open
// task points at a real function, an existing file, or a TODO marker, and returns warnings for the artifact reviewer.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const TODO_RE = /\b(?:TODO|FIXME|HACK)\b/g;

function symbolOf(fn) {
  const raw = typeof fn === 'string' ? fn.trim() : '';
  if (!raw) return '';
  return raw.replace(/\([^)]*\)\s*$/, '').replace(/[.#].*$/, '').trim();
}

async function evidenceFor(projectRoot, task, cache) {
  const file = typeof task.file === 'string' ? task.file : '';
  if (!file || file === '(unspecified)') return { fileExists: false, functionFound: false, todoCount: 0, evidence: 'new-file' };
  let text = cache.get(file);
  if (text === undefined) {
    try { text = await readFile(path.join(projectRoot, file), 'utf8'); } catch { text = null; }
    cache.set(file, text);
  }
  if (text === null) return { fileExists: false, functionFound: false, todoCount: 0, evidence: 'new-file' };
  const symbol = symbolOf(task.fn);
  const functionFound = symbol ? new RegExp(`\\b${symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(text) : false;
  const todoCount = (text.match(TODO_RE) ?? []).length;
  const evidence = functionFound ? 'code' : todoCount > 0 ? 'todo' : 'file';
  return { fileExists: true, functionFound, todoCount, evidence };
}

/** Annotate every open task and return the evidence map; warnings flag an existing file whose named function and TODO evidence are both absent. */
export async function annotateCodeEvidence(plan, projectRoot) {
  const cache = new Map();
  const map = new Map();
  const warnings = [];
  const counts = { code: 0, todo: 0, file: 0, newFile: 0 };
  for (const group of plan.groups ?? []) {
    for (const task of group.tasks ?? []) {
      const e = await evidenceFor(projectRoot, task, cache);
      map.set(task.id, e);
      task.evidence = e;
      if (e.evidence === 'code') counts.code += 1;
      else if (e.evidence === 'todo') counts.todo += 1;
      else if (e.evidence === 'file') {
        counts.file += 1;
        warnings.push(`${task.id}: the file exists but neither ${task.fn ?? 'the named function'} nor a TODO/FIXME marker was found`);
      } else counts.newFile += 1;
    }
  }
  plan.codeEvidence = { counts, warnings };
  return { map, warnings };
}

/** Apply an evidence map to an already built plan (the task writes the plan artifact after this). */
export function attachCodeEvidence(plan, { map = new Map(), warnings = [] } = {}) {
  for (const group of plan.groups ?? []) {
    for (const task of group.tasks ?? []) {
      const e = map.get(task.id);
      if (e) task.evidence = e;
    }
  }
  plan.codeEvidence = { counts: { code: 0, todo: 0, file: 0, newFile: 0 }, warnings, ...(plan.codeEvidence ?? {}) };
  return plan;
}
