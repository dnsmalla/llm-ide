// Model facts (migration 0082): each model's context window and max output tokens, as the Agent SDK reports them after
// a turn. Install-wide public facts, not user data, so no user scoping. A normal turn writes nothing: the in-memory map
// holds the last values seen, and a row is only (re)written when it differs.
import { getDb } from './db.mjs';

const MAX_MODEL_CHARS = 128;
const lastWritten = new Map(); // model -> "contextWindow:maxOutputTokens"

// NOTE: the ceilings reject, they do not clamp. A custom Anthropic-compatible gateway that reports an
// absurd limit would otherwise change the install-wide value for every user, so such a row is dropped.
export const MAX_CONTEXT_WINDOW_TOKENS = 10_000_000;
export const MAX_OUTPUT_TOKENS = 1_000_000;

const isPositiveInt = (v) => Number.isInteger(v) && v > 0;

function validRow(r) {
  return r && typeof r.model === 'string' && r.model.length > 0 && r.model.length <= MAX_MODEL_CHARS
    && isPositiveInt(r.contextWindow) && r.contextWindow <= MAX_CONTEXT_WINDOW_TOKENS
    && isPositiveInt(r.maxOutputTokens) && r.maxOutputTokens <= MAX_OUTPUT_TOKENS;
}

/** Upserts the rows whose values differ from what is stored. Returns how many were written. */
export function recordModelFacts(rows, now = Date.now()) {
  if (!Array.isArray(rows)) return 0;
  const db = getDb();
  const sel = db.prepare('SELECT context_window, max_output_tokens FROM model_facts WHERE model = ?');
  const ins = db.prepare(`INSERT INTO model_facts (model, context_window, max_output_tokens, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(model) DO UPDATE SET context_window = excluded.context_window,
      max_output_tokens = excluded.max_output_tokens, updated_at = excluded.updated_at`);
  return db.transaction((list) => {
    let written = 0;
    for (const r of list) {
      if (!validRow(r)) continue;
      const key = `${r.contextWindow}:${r.maxOutputTokens}`;
      if (lastWritten.get(r.model) === key) continue;
      const stored = sel.get(r.model);
      if (stored && stored.context_window === r.contextWindow && stored.max_output_tokens === r.maxOutputTokens) {
        lastWritten.set(r.model, key);
        continue;
      }
      ins.run(r.model, r.contextWindow, r.maxOutputTokens, now);
      lastWritten.set(r.model, key);
      written += 1;
    }
    return written;
  })(rows);
}

/** `{ contextWindow, maxOutputTokens, updatedAt }` for a model, or null when nothing was recorded. */
export function getModelFacts(model) {
  const r = getDb().prepare('SELECT * FROM model_facts WHERE model = ?').get(model);
  return r ? { contextWindow: r.context_window, maxOutputTokens: r.max_output_tokens, updatedAt: r.updated_at } : null;
}

/** Every recorded model, sorted by model id. */
export function listModelFacts() {
  return getDb().prepare('SELECT * FROM model_facts ORDER BY model').all()
    .map((r) => ({ model: r.model, contextWindow: r.context_window, maxOutputTokens: r.max_output_tokens, updatedAt: r.updated_at }));
}
