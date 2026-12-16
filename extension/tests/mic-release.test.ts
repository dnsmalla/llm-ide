// Mic release on Stop/error/unmount (src/sidepanel/hooks/mic-release.ts).
// Run: npm test -- tests/mic-release.test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { releaseMic } from '../src/sidepanel/hooks/mic-release.ts';

test('releaseMic stops the raw input tracks, disconnects the source and closes the context', async () => {
  const log: string[] = [];
  const track = (name: string) => ({ stop: () => log.push(`stop ${name}`) });
  const stream = { getTracks: () => [track('raw-mic')] };
  const source = { disconnect: () => log.push('disconnect') };
  const ctx = { close: async () => void log.push('close') };
  releaseMic({ stream, source, ctx });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(log, ['stop raw-mic', 'disconnect', 'close']);
});

test('releaseMic tolerates missing resources and an already-disconnected source', () => {
  assert.doesNotThrow(() => releaseMic({}));
  assert.doesNotThrow(() =>
    releaseMic({
      source: {
        disconnect: () => {
          throw new Error('InvalidStateError');
        },
      },
    }),
  );
});
