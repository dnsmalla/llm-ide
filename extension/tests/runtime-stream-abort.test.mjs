// runClaudeStream's buffered fallback must honour the caller's abort signal:
// the CLI child is killed, the call rejects promptly, and no chunk is delivered
// after cancel. A fake `claude` (LLMIDE_ANTHROPIC_CLI) sleeps 4 s; abort at 300 ms.
import path from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';

process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY = 'b'.repeat(48);
process.env.NODE_ENV = 'test';

const { runClaudeStream } = await import('../providers/runtime.mjs');

test('runClaudeStream (no API key, CLI fallback): abort kills the CLI and delivers no chunk', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llmide-stream-abort-'));
  const bin = path.join(dir, 'fake-claude');
  fs.writeFileSync(bin, '#!/bin/sh\nsleep 4\nprintf \'{"type":"result","subtype":"success","is_error":false,"result":"late"}\\n\'\n', { mode: 0o755 });
  const prevCli = process.env.LLMIDE_ANTHROPIC_CLI;
  const prevKey = process.env.ANTHROPIC_API_KEY;
  process.env.LLMIDE_ANTHROPIC_CLI = bin;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    const ac = new AbortController();
    const chunks = [];
    const started = Date.now();
    setTimeout(() => ac.abort(), 300);
    await assert.rejects(
      () => runClaudeStream('hi', { model: 'claude-sonnet-5', signal: ac.signal, onChunk: (t) => chunks.push(t) }),
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2500, `abort must end the call promptly, took ${elapsed} ms`);
    assert.deepEqual(chunks, [], 'no chunk after cancel');
  } finally {
    if (prevCli === undefined) delete process.env.LLMIDE_ANTHROPIC_CLI; else process.env.LLMIDE_ANTHROPIC_CLI = prevCli;
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevKey;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runClaudeStream: a fetch error after abort is not retried through the CLI', async () => {
  const original = globalThis.fetch;
  const prevKey = process.env.ANTHROPIC_API_KEY;
  const prevCli = process.env.LLMIDE_ANTHROPIC_CLI;
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test';
  // A working CLI: if the abort were ignored, the fallback would succeed and deliver a chunk.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llmide-stream-abort-'));
  const bin = path.join(dir, 'fake-claude');
  fs.writeFileSync(bin, '#!/bin/sh\nprintf \'{"type":"result","subtype":"success","is_error":false,"result":"ok"}\\n\'\n', { mode: 0o755 });
  process.env.LLMIDE_ANTHROPIC_CLI = bin;
  const ac = new AbortController();
  globalThis.fetch = async () => { ac.abort(); throw new Error('socket reset'); };
  try {
    const chunks = [];
    await assert.rejects(() => runClaudeStream('hi', { model: 'claude-sonnet-5', signal: ac.signal, onChunk: (t) => chunks.push(t) }));
    assert.deepEqual(chunks, []);
  } finally {
    globalThis.fetch = original;
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevKey;
    if (prevCli === undefined) delete process.env.LLMIDE_ANTHROPIC_CLI; else process.env.LLMIDE_ANTHROPIC_CLI = prevCli;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
