// Code evidence for the Issue Generation plan. It never changes a decision on its own: Plan Director remains the
// authority for accepted work, and a new function/file can legitimately have no code yet. It records whether an open
// task points at a real function, an existing file, or a TODO marker, and returns warnings for the artifact reviewer.
import { open } from 'node:fs/promises';
import { containedCodegenRef } from './codegen.mjs';
import { canonicalRoot } from '../kb/projects.mjs';

const TODO_RE = /\b(?:TODO|FIXME|HACK)\b/g;
const MAX_EVIDENCE_BYTES = 256 * 1024;

function symbolOf(fn) {
  const raw = typeof fn === 'string' ? fn.trim() : '';
  if (!raw) return '';
  return raw.replace(/\([^)]*\)\s*$/, '').replace(/[.#].*$/, '').trim();
}

async function readCapped(file) {
  let handle;
  try {
    handle = await open(file, 'r');
    const buffer = Buffer.alloc(MAX_EVIDENCE_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_EVIDENCE_BYTES) return null;
    return buffer.subarray(0, bytesRead).toString('utf8');
  } catch { return null; } finally { if (handle) await handle.close().catch(() => {}); }
}

async function evidenceFor(projectRoot, task, cache) {
  const file = typeof task.file === 'string' ? task.file : '';
  if (!file || file === '(unspecified)') return { fileExists: false, functionFound: false, todoCount: 0, evidence: 'new-file' };
  const root = canonicalRoot(projectRoot);
  if (!root) return { fileExists: false, functionFound: false, todoCount: 0, evidence: 'new-file' };
  const real = containedCodegenRef(file, [root], projectRoot);
  if (!real) return { fileExists: false, functionFound: false, todoCount: 0, evidence: 'new-file' };
  let text = cache.get(real);
  if (text === undefined) { text = await readCapped(real); cache.set(real, text); }
  if (text === null) return { fileExists: true, functionFound: false, todoCount: 0, evidence: 'file' };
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
