// useLiveSync scheduling and push selection (src/sidepanel/hooks/live-sync-queue.ts).
// Run: npm test -- tests/live-sync-queue.test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectPushes, flushDelay, markPushed, type SyncSegment } from '../src/sidepanel/hooks/live-sync-queue.ts';

test('flushDelay is the trailing debounce until the max-wait cap is near', () => {
  assert.equal(flushDelay(0, 800, 3000), 800);
  assert.equal(flushDelay(2500, 800, 3000), 500);
  assert.equal(flushDelay(3000, 800, 3000), 0);
  assert.equal(flushDelay(9000, 800, 3000), 0);
});

// Simulate continuous speech: a change every 300 ms, debounce resets each time.
test('continuous changes still flush at least every max-wait window', () => {
  const debounce = 800;
  const maxWait = 3000;
  let firstChange: number | null = null;
  let lastFlush = 0;
  const flushes: number[] = [];
  for (let t = 0; t <= 10000; t += 300) {
    if (firstChange === null) firstChange = t;
    // A pending debounce fires at lastChange + delay; with changes every 300 ms
    // the trailing timer keeps being pushed back, so only the cap can fire it.
    const delay = flushDelay(t - firstChange, debounce, maxWait);
    if (delay === 0) {
      flushes.push(t);
      firstChange = null;
      lastFlush = t;
    }
  }
  assert.ok(flushes.length >= 3, `expected periodic flushes, got ${flushes.length}`);
  let prev = 0;
  for (const f of flushes) {
    assert.ok(f - prev <= maxWait + 300, `gap ${f - prev} exceeds max wait`);
    prev = f;
  }
  assert.equal(lastFlush, flushes[flushes.length - 1]);
});

const isValid = (speaker: string, text: string) => speaker.length > 0 && text.length > 0;

const seg = (text: string, speaker = 'Alice', timestamp = 1): SyncSegment => ({ speaker, text, timestamp });

test('collectPushes sends only new or edited segments', () => {
  const pushed = new WeakMap<object, string>();
  const a = seg('hello there, everyone');
  const b = seg('second line of talk');
  assert.equal(collectPushes([a, b], pushed, isValid).length, 2);
  markPushed([a, b], pushed);
  assert.equal(collectPushes([a, b], pushed, isValid).length, 0);
  const c = seg('third line of talk');
  assert.deepEqual(
    collectPushes([a, b, c], pushed, isValid).map((p) => p.text),
    ['third line of talk'],
  );
  markPushed([a, b, c], pushed);
  // In-place edit of an earlier segment is re-sent.
  const bEdited = { ...b, text: 'second line of talk, extended' };
  assert.deepEqual(
    collectPushes([a, bEdited, c], pushed, isValid).map((p) => p.text),
    ['second line of talk, extended'],
  );
});

test('collectPushes does not resend the whole window after the transcript cap shifts indices', () => {
  const pushed = new WeakMap<object, string>();
  const all: SyncSegment[] = [];
  for (let i = 0; i < 5000; i++) all.push(seg(`caption number ${i} spoken`, 'Bob', i));
  markPushed(all, pushed);
  // Next caption arrives: the transcript appends and drops the oldest one.
  const next = [...all.slice(1), seg('caption number 5000 spoken', 'Bob', 5000)];
  const toSend = collectPushes(next, pushed, isValid);
  assert.equal(toSend.length, 1);
  assert.equal(toSend[0].text, 'caption number 5000 spoken');
});

test('collectPushes skips invalid captions', () => {
  const pushed = new WeakMap<object, string>();
  assert.equal(collectPushes([{ speaker: '', text: 'orphan line here', timestamp: 1 }], pushed, isValid).length, 0);
  assert.equal(collectPushes([{ speaker: 'Alice', text: '', timestamp: 1 }], pushed, isValid).length, 0);
});
