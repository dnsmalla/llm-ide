// Fixed-height list windowing: which rows to render and where to scroll to reveal one. Pure, so it is
// tested without a DOM; the components render only the rows this returns.

export interface WindowInput {
  total: number;
  rowHeight: number;
  scrollTop: number;
  viewportHeight: number;
  overscan?: number;
}

export interface WindowRange {
  start: number;
  /** Exclusive. */
  end: number;
  /** Space above the first rendered row and below the last, in px. */
  padTop: number;
  padBottom: number;
  totalHeight: number;
}

export function windowRange(i: WindowInput): WindowRange {
  const fin = (n: number): number => (Number.isFinite(n) ? n : 0);
  const overscan = Math.max(0, fin(i.overscan ?? 8));
  const total = Math.max(0, Math.floor(fin(i.total)));
  const rowHeight = Math.max(1, fin(i.rowHeight));
  const first = Math.floor(Math.max(0, fin(i.scrollTop)) / rowHeight);
  const visible = Math.ceil(Math.max(0, fin(i.viewportHeight)) / rowHeight);
  const start = Math.min(total, Math.max(0, first - overscan));
  const end = Math.max(start, Math.min(total, first + visible + overscan));
  return { start, end, padTop: start * rowHeight, padBottom: (total - end) * rowHeight, totalHeight: total * rowHeight };
}

/** Scroll offset that brings row `index` fully into view, or null when it already is (or index < 0). */
export function scrollToReveal(index: number, rowHeight: number, scrollTop: number, viewport: number): number | null {
  if (index < 0) return null;
  const top = index * rowHeight;
  if (top < scrollTop) return top;
  if (top + rowHeight > scrollTop + viewport) return top + rowHeight - viewport;
  return null;
}
