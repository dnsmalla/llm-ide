// Section splitting for long transcripts (row windowing itself lives in the kit).

/** Splits `n` items into consecutive section ranges of at most `size` items. */
export function sectionRanges(n: number, size: number): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  const sz = Math.max(1, Math.floor(size));
  for (let s = 0; s < n; s += sz) out.push({ start: s, end: Math.min(n, s + sz) });
  return out;
}
