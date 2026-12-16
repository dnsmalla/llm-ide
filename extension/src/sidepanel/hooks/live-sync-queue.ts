// Pure helpers for useLiveSync: when to flush, and which segments are new.
// No imports on purpose: tests load this file with plain Node.

export interface SyncSegment {
  speaker?: string;
  text?: string;
  timestamp: number;
}

export interface PushCaption {
  speaker: string;
  text: string;
  ts: number;
  source: string;
}

/** Ms to wait before the next flush: the trailing debounce, capped so a
 *  continuous stream of changes still flushes once `maxWaitMs` has passed
 *  since the first unsent change. */
export function flushDelay(sinceFirstChangeMs: number, debounceMs: number, maxWaitMs: number): number {
  return Math.max(0, Math.min(debounceMs, maxWaitMs - sinceFirstChangeMs));
}

/** Segments that are new or whose text changed since they were last pushed.
 *  Keyed by segment object identity, not index: the transcript drops its oldest
 *  segments at the MAX_SEGMENTS cap, which shifts every index and would
 *  otherwise make all of them look changed on every push. */
export function collectPushes(
  segments: SyncSegment[],
  pushedText: WeakMap<object, string>,
  isValid: (speaker: string, text: string) => boolean,
): PushCaption[] {
  const out: PushCaption[] = [];
  for (const s of segments) {
    if (!s.speaker || !s.text) continue;
    if (!isValid(s.speaker, s.text)) continue;
    if (pushedText.get(s) !== s.text) {
      out.push({ speaker: s.speaker, text: s.text, ts: s.timestamp, source: 'extension-cc' });
    }
  }
  return out;
}

/** Record every segment as pushed (call only after the server accepted the push). */
export function markPushed(segments: SyncSegment[], pushedText: WeakMap<object, string>): void {
  for (const s of segments) pushedText.set(s, s.text || '');
}
