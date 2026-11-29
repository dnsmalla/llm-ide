// readRawBody: an oversized upload answers 413 and is drained only up to a cap, then the sender is cut off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY = 'b'.repeat(48);
process.env.NODE_ENV = 'test';
process.env.LLMIDE_LOG_FILE = 'none';
const { readRawBody } = await import('../server/route-http.mjs');

function fakeReq() {
  const req = new EventEmitter();
  req.destroyed = false;
  req.resume = () => {};
  req.destroy = () => { req.destroyed = true; };
  return req;
}

test('a body within the limit is returned whole', async () => {
  const req = fakeReq();
  const p = readRawBody(req, 10);
  req.emit('data', Buffer.from('hello'));
  req.emit('end');
  assert.equal((await p).toString(), 'hello');
});

test('an oversized body is a 413, drained, and the sender cut off past the drain cap', async () => {
  const req = fakeReq();
  const p = readRawBody(req, 10);
  req.emit('data', Buffer.alloc(11));
  await assert.rejects(p, (e) => e.status === 413);
  assert.equal(req.destroyed, false, 'drained at first, so the 413 can still be sent');
  const mb = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < 9; i++) req.emit('data', mb);
  assert.equal(req.destroyed, true, 'cut off once it streamed past the cap');
});
