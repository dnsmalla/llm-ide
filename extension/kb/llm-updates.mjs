// LLM progress per user (Loop C, P5): detected Claude models and Agent SDK releases, kept as updates the user
// accepts or dismisses. Nothing here applies a change; the route does, after the decision.
import { getDb, requireUser } from './db.mjs';

const ID_RE = /^[A-Za-z0-9._:\-[\]]{1,120}$/;
const STATUSES = new Set(['new', 'evaluating', 'proposed', 'failed', 'accepted', 'dismissed']);
const LIST_CAP = 200;
// Allowed status moves. A decision (accepted / dismissed) is final.
const TRANSITIONS = Object.freeze({
  new: ['evaluating', 'accepted', 'dismissed'],
  evaluating: ['proposed', 'failed'],
  failed: ['evaluating', 'accepted', 'dismissed'],
  proposed: ['accepted', 'dismissed'],
  accepted: [],
  dismissed: [],
});
const DECIDED = new Set(['accepted', 'dismissed']);

export function canTransition(from, to) {
  return (TRANSITIONS[from] ?? []).includes(to);
}

function transitionError(current, to) {
  const err = new Error(`cannot move an LLM update from ${current} to ${to}`);
  err.code = 'LLM_UPDATE_TRANSITION';
  err.current = current;
  return err;
}

function safeParse(s, dflt) {
  if (!s) return dflt;
  try { return JSON.parse(s); } catch { return dflt; }
}

function rowOut(r) {
  return {
    id: r.id,
    kind: r.kind,
    subject: r.subject,
    detail: safeParse(r.detail, null),
    status: r.status,
    eval: safeParse(r.eval, null),
    detectedAt: r.detected_at,
    decidedAt: r.decided_at ?? null,
  };
}

/**
 * Record one scan. `models` is the live model id list, or null when that source failed (no model check).
 * `sdk` is `{ installed, latest }` only when `latest` is newer than `installed` (the caller compares; kb may not
 * import llm_agent), or null. A fresh user's first model list seeds `llm_known_models` and creates no update.
 * Returns the updates this scan created.
 */
export function recordScan(userId, { models = null, sdk = null } = {}, now = Date.now()) {
  requireUser(userId);
  const db = getDb();
  const created = [];
  db.transaction(() => {
    if (Array.isArray(models)) {
      const known = new Set(db.prepare('SELECT model FROM llm_known_models WHERE user_id = ?').all(userId).map((r) => r.model));
      const seeding = known.size === 0;
      const insKnown = db.prepare('INSERT OR IGNORE INTO llm_known_models (user_id, model, seen_at) VALUES (?, ?, ?)');
      const insUpdate = db.prepare(`
        INSERT OR IGNORE INTO llm_updates (user_id, id, kind, subject, detail, status, detected_at)
        VALUES (?, ?, 'model', ?, NULL, 'new', ?)
      `);
      for (const model of new Set(models)) {
        if (typeof model !== 'string' || !ID_RE.test(model) || known.has(model)) continue;
        insKnown.run(userId, model, now);
        known.add(model);
        // Only a Claude model can be accepted (it becomes a tier's model); any other listed id is remembered, not proposed.
        if (seeding || !model.startsWith('claude-')) continue;
        const id = `model:${model}`;
        if (insUpdate.run(userId, id, model, now).changes === 1) created.push({ id, kind: 'model', subject: model });
      }
    }
    if (sdk && typeof sdk.latest === 'string' && ID_RE.test(sdk.latest)) {
      const id = `sdk:${sdk.latest}`;
      const detail = JSON.stringify({ installed: sdk.installed ?? null });
      const res = db.prepare(`
        INSERT OR IGNORE INTO llm_updates (user_id, id, kind, subject, detail, status, detected_at)
        VALUES (?, ?, 'sdk', ?, ?, 'new', ?)
      `).run(userId, id, sdk.latest, detail, now);
      if (res.changes === 1) created.push({ id, kind: 'sdk', subject: sdk.latest });
    }
  })();
  return created;
}

/** The user's updates, newest first (at most 200). */
export function listUpdates(userId) {
  requireUser(userId);
  return getDb().prepare(`
    SELECT * FROM llm_updates WHERE user_id = ? ORDER BY detected_at DESC, id LIMIT ?
  `).all(userId, LIST_CAP).map(rowOut);
}

/** One of the user's updates, or null. Another user's id is never found. */
export function getUpdate(userId, id) {
  requireUser(userId);
  const r = getDb().prepare('SELECT * FROM llm_updates WHERE user_id = ? AND id = ?').get(userId, id);
  return r ? rowOut(r) : null;
}

/**
 * Move one update to `status` (the evaluation task uses evaluating / proposed / failed; a decision uses accepted /
 * dismissed). Returns the updated update, null when the user has no such id. An illegal move throws with
 * `code: 'LLM_UPDATE_TRANSITION'` and `current` set to the status it was in.
 */
export function setStatus(userId, id, status, { eval: evalResult, now = Date.now() } = {}) {
  requireUser(userId);
  if (!STATUSES.has(status)) throw new Error(`unknown LLM update status: ${status}`);
  const db = getDb();
  return db.transaction(() => {
    const row = db.prepare('SELECT * FROM llm_updates WHERE user_id = ? AND id = ?').get(userId, id);
    if (!row) return null;
    if (!canTransition(row.status, status)) throw transitionError(row.status, status);
    db.prepare(`
      UPDATE llm_updates
         SET status = ?,
             eval = CASE WHEN ? THEN ? ELSE eval END,
             decided_at = CASE WHEN ? THEN ? ELSE decided_at END
       WHERE user_id = ? AND id = ?
    `).run(
      status,
      evalResult !== undefined ? 1 : 0, evalResult !== undefined ? JSON.stringify(evalResult) : null,
      DECIDED.has(status) ? 1 : 0, now,
      userId, id,
    );
    return rowOut(db.prepare('SELECT * FROM llm_updates WHERE user_id = ? AND id = ?').get(userId, id));
  })();
}

/** A user's decision: 'accept' → accepted, 'dismiss' → dismissed. Same return and errors as setStatus. */
export function decideUpdate(userId, id, decision, now = Date.now()) {
  if (decision !== 'accept' && decision !== 'dismiss') throw new Error(`unknown decision: ${decision}`);
  return setStatus(userId, id, decision === 'accept' ? 'accepted' : 'dismissed', { now });
}

/**
 * Boot: an evaluation whose core quit mid-run can never finish, so every `evaluating` row (all users) becomes failed.
 * Returns how many rows changed. Install-wide, like reopenOrphanedIncidents.
 */
export function failInterruptedEvaluations() {
  return getDb().prepare(`
    UPDATE llm_updates SET status = 'failed', eval = ? WHERE status = 'evaluating'
  `).run(JSON.stringify({ error: 'interrupted: the app quit during the evaluation' })).changes;
}
