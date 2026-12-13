// The logger caps its stdout when that stdout is a regular file opened for append (SSH server mode
// writes `>>core.log 2>&1`). A pipe is never truncated. Each case runs in a child process because the
// cap acts on fd 1 of the process.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const loggerUrl = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'core', 'logger.mjs')).href;
const LINES = 3000;
const CAP = 4096;
// Written in the child, one JSON line each: a pad field makes every line ~110 bytes.
const script = `
  const { logger } = await import(${JSON.stringify(loggerUrl)});
  for (let i = 0; i < ${LINES}; i++) logger.info('cap-line', { i, pad: 'x'.repeat(60) });
`;
const env = { ...process.env, LLMIDE_STDOUT_CAP_BYTES: String(CAP), LLMIDE_LOG_FILE: '', LLMIDE_LOG_LEVEL: 'info' };
const hasProcFdinfo = fs.existsSync('/proc/self/fdinfo/1');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'logger-cap-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('a regular file opened for append is cut at the cap, with a notice and no NUL holes', { skip: !hasProcFdinfo && 'needs /proc/self/fdinfo (Linux); the cap is off elsewhere' }, () => {
  const file = path.join(tmp, 'core.log');
  const fd = fs.openSync(file, 'a');
  let res;
  try {
    res = spawnSync(process.execPath, ['-e', script], { env, stdio: ['ignore', fd, fd] });
  } finally {
    fs.closeSync(fd);
  }
  assert.equal(res.status, 0, String(res.stderr));
  const total = LINES * 110; // approximate bytes written without a cap
  const buf = fs.readFileSync(file);
  assert.ok(buf.length < total / 4, `file ${buf.length} bytes should be far below ${total}`);
  // check interval is 200 writes, so the file can exceed the cap by one interval of lines
  assert.ok(buf.length < CAP + 200 * 200, `file ${buf.length} bytes should be near the cap ${CAP}`);
  assert.ok(!buf.includes(0), 'no NUL bytes: the append offset must not leave a hole');
  const lines = buf.toString('utf8').trim().split('\n');
  assert.ok(lines.some((l) => l.includes('log cut at cap')), 'the cut notice is written');
  const last = JSON.parse(lines[lines.length - 1]); // a complete, valid line at the end
  assert.equal(last.msg, 'cap-line');
});

test('a pipe is never truncated: every line arrives', () => {
  const res = spawnSync(process.execPath, ['-e', script], { env, encoding: 'utf8' });
  assert.equal(res.status, 0, String(res.stderr));
  const lines = res.stdout.trim().split('\n');
  assert.equal(lines.length, LINES);
  assert.ok(!res.stdout.includes('log cut at cap'));
});
