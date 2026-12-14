import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore, checkPath } from '../connectors/sync-store/index.mjs';
import { runSyncStoreContract } from './helpers/sync-store-contract.mjs';

runSyncStoreContract(test, assert, async () => createMemoryStore(), 'memory');

test('checkPath returns segments', () => {
  assert.deepEqual(checkPath('a/b.bin'), ['a', 'b.bin']);
});

test('withTimeouts drops names checkPath would refuse, so cleanup loops never throw on a planted file', async () => {
  const { withTimeouts } = await import('../connectors/sync-store/index.mjs');
  const raw = {
    async list() { return [{ name: 'ok.bin', size: 1, mtimeMs: 0 }, { name: 'a b.bin', size: 1, mtimeMs: 0 }, { name: 'ñ.bin', size: 1, mtimeMs: 0 }, { name: '..', size: 0, mtimeMs: 0 }]; },
  };
  const names = (await withTimeouts(raw).list('d/x/s')).map((f) => f.name);
  assert.deepEqual(names, ['ok.bin']);
});
