// In-step checks for a headless Loop agent run (API 181).
//
// A Loop agent has file tools only. Its `run-checks` tool asks for the loop's own checks to run on the current files;
// the app's Loop runner, the only side that may run the loop's approved Verify commands (through the host), takes
// the ask over POST /kb/loop/checks/next and answers over POST /kb/loop/checks/result. The core never receives a
// command, only "run your checks" and the result text, so this adds no way to run anything the loop did not approve.
//
// One channel per agent run, named by the app (a random id) and owned by the user who started the run. Everything
// is in memory: a channel lives exactly as long as its agent run.
import { randomUUID } from 'node:crypto';

export const CHECK_CHANNEL_RE = /^[A-Za-z0-9_-]{16,64}$/;
export const MAX_CHECK_OUTPUT_CHARS = 12_000;
/** How long POST /kb/loop/checks/next holds an empty answer open. */
export const CHECK_POLL_WAIT_MS = 20_000;

const channels = new Map();
const keyOf = (userId, channel) => `${userId}\n${channel}`;

/** True while one of this user's runs holds the channel. */
export function checkChannelInUse(userId, channel) {
  return channels.has(keyOf(userId, channel));
}

/**
 * Opens a channel for one agent run, or null when the same user already has one by that name. `ask(timeoutMs)`
 * resolves with the app's `{ ok, exitCode, output }`, or null when nobody answered in time or the channel closed.
 */
export function openCheckChannel(userId, channel) {
  const key = keyOf(userId, channel);
  if (channels.has(key)) return null;
  const ch = { asks: [], waiters: [] };
  channels.set(key, ch);
  const wake = () => { const w = ch.waiters.shift(); if (w) w(); };
  return {
    ask(timeoutMs) {
      return new Promise((resolve) => {
        const entry = { id: randomUUID(), taken: false, resolve: null };
        const timer = setTimeout(() => done(null), timeoutMs);
        function done(result) {
          clearTimeout(timer);
          ch.asks = ch.asks.filter((a) => a !== entry);
          resolve(result);
        }
        entry.resolve = done;
        ch.asks.push(entry);
        wake();
      });
    },
    close() {
      if (channels.get(key) !== ch) return;
      channels.delete(key);
      for (const a of [...ch.asks]) a.resolve(null);
      for (const w of ch.waiters.splice(0)) w();
    },
  };
}

/**
 * The next ask the app has not taken yet: `{ id }`, null when none came within `waitMs`, or 'unknown' when the channel
 * does not exist (never opened, or its run has ended) so the app stops asking.
 */
export async function nextCheck(userId, channel, waitMs = CHECK_POLL_WAIT_MS, signal = null) {
  const ch = channels.get(keyOf(userId, channel));
  if (!ch || signal?.aborted) return signal?.aborted ? null : 'unknown';
  const take = () => {
    const a = ch.asks.find((x) => !x.taken);
    if (!a) return null;
    a.taken = true;
    return { id: a.id };
  };
  const now = take();
  if (now) return now;
  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ch.waiters = ch.waiters.filter((w) => w !== wake);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, waitMs);
    function wake() { finish(); }
    signal?.addEventListener('abort', finish, { once: true });
    ch.waiters.push(wake);
  });
  if (signal?.aborted) return null;
  if (channels.get(keyOf(userId, channel)) !== ch) return 'unknown';
  return take();
}

/** Delivers the app's result for a taken ask. False when the channel or the ask is unknown (ended, timed out, answered). */
export function answerCheck(userId, channel, id, result) {
  const ch = channels.get(keyOf(userId, channel));
  const a = ch?.asks.find((x) => x.id === id && x.taken);
  if (!a) return false;
  a.resolve({
    ok: result.ok === true,
    exitCode: Number.isInteger(result.exitCode) ? result.exitCode : null,
    output: String(result.output ?? '').slice(-MAX_CHECK_OUTPUT_CHARS),
  });
  return true;
}
