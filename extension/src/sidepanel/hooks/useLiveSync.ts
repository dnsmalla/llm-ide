import { useCallback, useEffect, useRef, useState } from 'react';
import { authFetch, getServerUrl } from '../../lib/config';
import { isValidCaption } from '../../content/caption-validation';
import type { TranscriptSegment } from './useTranscript';
import { collectPushes, flushDelay, markPushed } from './live-sync-queue';

const PUSH_DEBOUNCE_MS = 800;
// Under continuous speech the trailing debounce never fires; flush at least this often.
const PUSH_MAX_WAIT_MS = 3000;
const FAILURE_THRESHOLD = 3;
const RETRY_BASE_MS = 2000;
const RETRY_MAX_MS = 30000;

export type SyncStatus = 'idle' | 'synced' | 'error';

export interface LiveSyncState {
  isRecording: boolean;
  sessionId: string;
  meetingTitle?: string;
  segments: TranscriptSegment[];
}

export interface LiveSyncResult {
  syncStatus: SyncStatus;
  consecutiveFailures: number;
  resetSyncError: () => void;
}

export function useLiveSync({ isRecording, sessionId, meetingTitle, segments }: LiveSyncState): LiveSyncResult {
  // Text last pushed for each segment object, so an in-place edit to ANY
  // segment (not just the trailing one) is detected and re-pushed.
  const pushedText = useRef(new WeakMap<object, string>());
  // When the first not-yet-flushed change arrived (drives the max-wait flush).
  const firstChangeAt = useRef<number | null>(null);
  const lastSessionId = useRef('');
  const debounceHandle = useRef<number | null>(null);
  const retryHandle = useRef<number | null>(null);
  const failureCount = useRef(0);
  const [syncStatus, setSyncStatus] = useState<SyncStatus>('idle');
  const [consecutiveFailures, setConsecutiveFailures] = useState(0);

  // Stable refs for the retry timer to read current values without
  // re-registering the effect on every segment change.
  const segmentsRef = useRef(segments);
  segmentsRef.current = segments;
  const meetingTitleRef = useRef(meetingTitle);
  meetingTitleRef.current = meetingTitle;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;

  const clearRetry = useCallback(() => {
    if (retryHandle.current) {
      window.clearTimeout(retryHandle.current);
      retryHandle.current = null;
    }
  }, []);

  const markSuccess = useCallback(() => {
    failureCount.current = 0;
    setConsecutiveFailures(0);
    setSyncStatus('synced');
    clearRetry();
  }, [clearRetry]);

  const markFailure = useCallback(() => {
    failureCount.current += 1;
    setConsecutiveFailures(failureCount.current);
    if (failureCount.current >= FAILURE_THRESHOLD) {
      setSyncStatus('error');
    }
  }, []);

  const scheduleRetry = useCallback(() => {
    clearRetry();
    const delay = Math.min(RETRY_BASE_MS * Math.pow(2, failureCount.current - 1), RETRY_MAX_MS);
    retryHandle.current = window.setTimeout(() => {
      retryHandle.current = null;
      const sid = sessionIdRef.current;
      const segs = segmentsRef.current;
      const title = meetingTitleRef.current;
      if (!sid || segs.length === 0) return;
      pushPendingSegments(sid, segs, title, pushedText)
        .then(markSuccess)
        .catch(() => {
          markFailure();
          scheduleRetry();
        });
    }, delay);
  }, [clearRetry, markSuccess, markFailure]);

  const resetSyncError = useCallback(() => {
    failureCount.current = 0;
    setConsecutiveFailures(0);
    setSyncStatus(isRecording ? 'synced' : 'idle');
    clearRetry();
    // Immediately try pushing queued segments on manual retry.
    if (isRecording) {
      const sid = sessionIdRef.current;
      const segs = segmentsRef.current;
      const title = meetingTitleRef.current;
      if (sid && segs.length > 0) {
        pushPendingSegments(sid, segs, title, pushedText)
          .then(markSuccess)
          .catch(() => {
            markFailure();
            scheduleRetry();
          });
      }
    }
  }, [isRecording, clearRetry, markSuccess, markFailure, scheduleRetry]);

  useEffect(() => {
    if (sessionId !== lastSessionId.current) {
      lastSessionId.current = sessionId;
      pushedText.current = new WeakMap();
      firstChangeAt.current = null;
      failureCount.current = 0;
      setConsecutiveFailures(0);
      setSyncStatus('idle');
      clearRetry();
    }
  }, [sessionId, clearRetry]);

  useEffect(() => {
    if (!isRecording) {
      firstChangeAt.current = null;
      return;
    }
    if (firstChangeAt.current === null) firstChangeAt.current = Date.now();
    if (debounceHandle.current) {
      window.clearTimeout(debounceHandle.current);
    }
    const delay = flushDelay(Date.now() - firstChangeAt.current, PUSH_DEBOUNCE_MS, PUSH_MAX_WAIT_MS);
    debounceHandle.current = window.setTimeout(() => {
      firstChangeAt.current = null;
      pushPendingSegments(sessionId, segments, meetingTitle, pushedText)
        .then(markSuccess)
        .catch(() => {
          markFailure();
          scheduleRetry();
        });
    }, delay);
    return () => {
      if (debounceHandle.current) {
        window.clearTimeout(debounceHandle.current);
        debounceHandle.current = null;
      }
    };
  }, [isRecording, sessionId, segments, meetingTitle, markSuccess, markFailure, scheduleRetry]);

  useEffect(() => {
    if (isRecording || !sessionId) return;
    clearRetry();
    // Only finalize if there is actually something to save.
    // Calling finalize on an empty session creates an orphaned DB row
    // with no transcript that then shows up as a blank meeting card.
    if (segments.length === 0) {
      setSyncStatus('idle');
      return;
    }
    pushPendingSegments(sessionId, segments, meetingTitle, pushedText)
      .catch(() => {})
      .finally(async () => {
        // Finalize is owned by useTranscript.persistSession -> stopCapture: it sends
        // the COMPLETE transcript, so a failed incremental push above cannot make the
        // server's copy short.
        setSyncStatus('idle');
      });
    // deps intentionally narrow — re-run only on recording transitions
  }, [isRecording]);

  useEffect(() => clearRetry, [clearRetry]);

  return { syncStatus, consecutiveFailures, resetSyncError };
}

async function pushPendingSegments(
  sessionId: string,
  segments: TranscriptSegment[],
  meetingTitle: string | undefined,
  pushedText: { current: WeakMap<object, string> },
) {
  if (!sessionId || segments.length === 0) return;

  // Only NEW or in-place-edited segments are sent; the server dedupes by
  // (speaker, text) within a window anyway. useTranscript merges a caption back
  // into an earlier segment by sessionId, so edits are not only at the tail.
  const toPush = collectPushes(segments, pushedText.current, isValidCaption);
  if (toPush.length === 0) return;

  const serverUrl = await getServerUrl();
  const res = await authFetch(`${serverUrl}/kb/live/${encodeURIComponent(sessionId)}/append`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ captions: toPush, meetingTitle: meetingTitle || '' }),
  });

  // authFetch resolves (does NOT throw) for the breaker-open 503 and for any
  // 4xx/5xx the server returns. Treat a non-ok response as a failed push:
  // throw so the caller's .catch runs markFailure + scheduleRetry, and — most
  // importantly — leave the push cursors UNADVANCED so these segments are
  // re-sent on the next attempt instead of being silently lost while the UI
  // shows "synced".
  if (!res.ok) {
    throw new Error(`live append failed (${res.status})`);
  }

  // Record every segment as pushed only after the server accepted the batch.
  markPushed(segments, pushedText.current);
}
