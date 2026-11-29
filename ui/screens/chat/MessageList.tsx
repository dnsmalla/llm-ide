// Virtualised message list: only the messages near the viewport are in the DOM. Follows a running stream
// while the user is at the bottom, pages older history in near the top (keeping the scroll position).
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { MessageView, type CollapseProps, type MessageHost } from "./MessageView";
import type { Message } from "./state";
import { prependScrollAdjust, shouldAutoLoadOlder, showJumpToLatest } from "./virtual";
import { useVirtualList } from "./hooks";
import { describeError } from "./transport";

export const MESSAGE_ESTIMATE_PX = 120;

interface Props extends MessageHost {
  messages: readonly Message[];
  hasMoreOlder: boolean;
  /** Pages older messages in; resolves with how many were added. */
  onLoadOlder: () => Promise<number>;
  /** Restore this scrollTop on mount (per-chat position); null = bottom. */
  initialScrollTop: number | null;
  onScrollState: (scrollTop: number, stick: boolean) => void;
  empty?: React.ReactNode;
}

function Row({ index, message, host, measure, collapsed, collapsible, onToggle }: { index: number; message: Message; host: MessageHost; measure: (i: number, h: number) => void } & CollapseProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    measure(index, el.offsetHeight);
    if (typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(() => measure(index, el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, [index, measure]);
  return <div ref={ref} role="listitem" className="chat-row"><MessageView m={message} host={host} collapsed={collapsed} collapsible={collapsible} onToggle={onToggle} /></div>;
}

/** The Mac's "Jump to latest" (ChatMessageList: `!isPinnedToBottom, engine.busy`): only while a reply is still
 *  streaming, and only once the reader has scrolled away from the end. Pure. */
export function jumpPillVisible(messages: readonly Message[], scrollTop: number, viewport: number, total: number): boolean {
  const tail = messages[messages.length - 1];
  return tail?.role === "assistant" && tail.status === "streaming" && showJumpToLatest(scrollTop, viewport, total);
}

export function MessageList({ messages, hasMoreOlder, onLoadOlder, initialScrollTop, onScrollState, onOpenLink, onCopy, files, onFullHistoryNext, onRetry, onEdit, onResend, empty }: Props) {
  const keyOf = useCallback((i: number) => messages[i]?.id ?? String(i), [messages]);
  const { scrollRef, range, measure, offsets, scrollTop, viewport } = useVirtualList(messages.length, keyOf, MESSAGE_ESTIMATE_PX);
  const stick = useRef(initialScrollTop === null);
  const loading = useRef(false);
  // A failed older page stays a visible error with a Retry; scrolling alone does not hammer the core again.
  const [olderError, setOlderError] = useState<string | null>(null);
  const firstId = useRef<string | null>(null);
  const lastCount = useRef(0);
  const host = useMemo<MessageHost>(() => ({ onOpenLink, onCopy, files, onFullHistoryNext, onRetry, onEdit, onResend }), [onOpenLink, onCopy, files, onFullHistoryNext, onRetry, onEdit, onResend]);
  // The Mac folds every assistant reply except the latest into a preview; the reader expands the ones they want.
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const lastAssistantId = useMemo(() => { for (let i = messages.length - 1; i >= 0; i--) if (messages[i]!.role === "assistant") return messages[i]!.id; return null; }, [messages]);
  const setExpandedId = useCallback((id: string, on: boolean) => setExpanded((prev) => {
    if (prev.has(id) === on) return prev;
    const next = new Set(prev);
    if (on) next.add(id); else next.delete(id);
    return next;
  }), []);

  // Report position upward (per-chat scroll memory) and track "following the stream".
  useEffect(() => {
    stick.current = !showJumpToLatest(scrollTop, viewport, offsets[messages.length] ?? 0);
    onScrollState(scrollTop, stick.current);
  }, [scrollTop, viewport, offsets, messages.length, onScrollState]);
  const away = jumpPillVisible(messages, scrollTop, viewport, offsets[messages.length] ?? 0);
  const jumpToLatest = () => {
    const el = scrollRef.current;
    stick.current = true;
    if (el) el.scrollTop = el.scrollHeight;
  };

  // Restore on mount.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && initialScrollTop !== null) el.scrollTop = initialScrollTop;
    else if (el) el.scrollTop = el.scrollHeight;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Follow the stream, or keep the anchor when older messages were prepended.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const id = messages[0]?.id ?? null;
    const prepended = firstId.current !== null && id !== firstId.current && messages.length > lastCount.current;
    if (prepended) {
      const oldFirst = messages.findIndex((m) => m.id === firstId.current);
      if (oldFirst > 0) el.scrollTop += prependScrollAdjust(offsets, oldFirst);
    } else if (stick.current) {
      el.scrollTop = el.scrollHeight;
    }
    firstId.current = id;
    lastCount.current = messages.length;
  }, [messages, offsets, scrollRef]);

  // Load older history when scrolled near the top.
  const loadOlderPage = useCallback(() => {
    if (loading.current) return;
    loading.current = true;
    setOlderError(null);
    onLoadOlder()
      .catch((e: unknown) => setOlderError(describeError(e).message))
      .finally(() => { loading.current = false; });
  }, [onLoadOlder]);
  useEffect(() => {
    if (shouldAutoLoadOlder(scrollTop, hasMoreOlder, loading.current, olderError !== null)) loadOlderPage();
  }, [scrollTop, hasMoreOlder, olderError, loadOlderPage]);

  return (
    <div ref={scrollRef} className="chat-scroll" role="log" aria-label="Conversation" aria-live="off" tabIndex={0}>
      {messages.length === 0 ? (empty ?? null) : (
        <>
        {hasMoreOlder && (olderError !== null
          ? <p className="chat-muted chat-older" role="alert">Earlier messages could not be loaded: {olderError} <button type="button" className="chat-link-btn" onClick={loadOlderPage}>Retry</button></p>
          : <p className="chat-muted chat-older" role="status">Loading earlier messages…</p>)}
        <div role="list" className="chat-list" style={{ paddingTop: range.padTop, paddingBottom: range.padBottom }}>
          {messages.slice(range.start, range.end).map((m, k) => (
            <Row key={m.id} index={range.start + k} message={m} host={host} measure={measure}
              collapsed={m.role === "assistant" && m.id !== lastAssistantId && !expanded.has(m.id)}
              collapsible={m.role === "assistant" && m.id !== lastAssistantId} onToggle={setExpandedId} />
          ))}
        </div>
        {away && <button type="button" className="chat-jump" onClick={jumpToLatest}>Jump to latest</button>}
        </>
      )}
    </div>
  );
}
