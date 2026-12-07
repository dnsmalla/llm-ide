// Seeds ticket rows into the sources index (the removed manual ticket importer, kept for fixtures only).
// Import it dynamically after the test has set its data dir: it opens the kb db on load.
const { ingestSources } = await import('../../kb/db.mjs');

export function indexTicketsJson(userId, { tickets, provider = 'manual' }) {
  const items = tickets.map((t, i) => ({
    kind: 'ticket',
    ref: String(t.url || t.id || `manual-${Date.now()}-${i}`),
    chunkIdx: 0,
    title: String(t.title || t.id || `Ticket ${i + 1}`).slice(0, 500),
    body: String(t.body || '').slice(0, 50_000),
    meta: { provider, ...(t.meta || {}) },
  }));
  return { count: items.length, chunks: ingestSources(userId, items) };
}
