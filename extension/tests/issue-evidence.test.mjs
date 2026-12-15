import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { annotateCodeEvidence } from '../agents/issue-evidence.mjs';

const plan = (tasks) => ({ groups: [{ id: 'g', tasks }] });
const task = (id, file, fn) => ({ id, file, fn, change: 'x', doneWhen: 'done' });

test('code evidence distinguishes a real function, a TODO-backed file, a file-only task and a new file', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-evidence-'));
  try {
    fs.writeFileSync(path.join(root, 'a.js'), 'export function login() {}\n// TODO: old\n');
    fs.writeFileSync(path.join(root, 'b.js'), 'export const other = 1;\n');
    const p = plan([
      task('A1.F1.1', 'a.js', 'login()'),
      task('A1.F1.2', 'a.js', 'missing()'),
      task('A1.F1.3', 'b.js', 'missingInB()'),
      task('A1.F1.4', 'new.js', 'fresh()'),
    ]);
    const out = await annotateCodeEvidence(p, root);
    assert.deepEqual(p.groups[0].tasks.map((t) => t.evidence.evidence), ['code', 'todo', 'file', 'new-file']);
    assert.equal(out.warnings.length, 1);
    assert.match(out.warnings[0], /A1\.F1\.3/);
    assert.deepEqual(p.codeEvidence.counts, { code: 1, todo: 1, file: 1, newFile: 1 });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('code evidence refuses traversal and symlink escapes and caps large files', async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-evidence-bound-'));
  const root = path.join(parent, 'root');
  fs.mkdirSync(root);
  try {
    fs.writeFileSync(path.join(parent, 'secret.js'), 'export function secret() {}\n// TODO\n');
    fs.symlinkSync(path.join(parent, 'secret.js'), path.join(root, 'link.js'));
    fs.writeFileSync(path.join(root, 'big.js'), 'x'.repeat(300 * 1024));
    const p = plan([
      task('A1.F1.1', '../secret.js', 'secret()'),
      task('A1.F1.2', 'link.js', 'secret()'),
      task('A1.F1.3', 'big.js', 'x()'),
    ]);
    const out = await annotateCodeEvidence(p, root);
    assert.deepEqual(p.groups[0].tasks.map((t) => t.evidence.evidence), ['new-file', 'new-file', 'file']);
    assert.equal(out.warnings.length, 1);
    assert.match(out.warnings[0], /A1\.F1\.3/);
  } finally { fs.rmSync(parent, { recursive: true, force: true }); }
});
