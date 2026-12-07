/** Case-insensitive substring filter that keeps the original order. Empty query returns the input. */
export function filterBy<T>(items: readonly T[], query: string, text: (t: T) => string): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return items.slice();
  return items.filter((t) => text(t).toLowerCase().includes(q));
}
