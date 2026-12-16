// Multi-select model for the note list (write side). Pure, so the shift-range rule is testable.

export interface BulkSelection {
  selected: ReadonlySet<string>;
  /** The last row clicked without shift: where a shift-click range starts. */
  anchor: string | null;
}

export const NO_SELECTION: BulkSelection = { selected: new Set(), anchor: null };

/** Click toggles one row; shift-click selects the range from the anchor to the row (over `order`, the visible note order). */
export function toggleRow(s: BulkSelection, rel: string, shift: boolean, order: readonly string[]): BulkSelection {
  const from = shift && s.anchor !== null ? order.indexOf(s.anchor) : -1;
  const to = order.indexOf(rel);
  if (from >= 0 && to >= 0) {
    const next = new Set(s.selected);
    for (const r of order.slice(Math.min(from, to), Math.max(from, to) + 1)) next.add(r);
    return { selected: next, anchor: s.anchor };
  }
  const next = new Set(s.selected);
  if (next.has(rel)) next.delete(rel);
  else next.add(rel);
  return { selected: next, anchor: rel };
}

export function selectAll(order: readonly string[]): BulkSelection {
  return { selected: new Set(order), anchor: null };
}

/** Drop rels that left the list (deleted, or filtered out by a search). */
export function prune(s: BulkSelection, order: readonly string[]): BulkSelection {
  const keep = new Set(order);
  if ([...s.selected].every((r) => keep.has(r))) return s;
  return { selected: new Set([...s.selected].filter((r) => keep.has(r))), anchor: s.anchor !== null && keep.has(s.anchor) ? s.anchor : null };
}
