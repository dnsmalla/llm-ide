// LLM progress (Loop C, P5): GET /kb/llm-updates, POST /kb/llm-updates/scan, POST /kb/llm-updates/:id/decide.
// Always on. A scan only records what it found; a model accept points a routing tier at the model; an SDK accept
// is recorded and the client then runs the existing SDK update route (`next`). Nothing is applied without a decision.
import { getDb } from '../kb/db.mjs';
import { recordScan, listUpdates, getUpdate, canTransition, decideUpdate } from '../kb/llm-updates.mjs';
import { listSdkModels } from '../llm_agent/sdk/models.mjs';
import { sdkStatus, compareVersions } from '../llm_agent/sdk/updater.mjs';
import { getTierRoutingConfig, syncTierRouting, ROUTING_TIERS } from '../server/tier-routing.mjs';
import { sendJSON, readBody, parseJSON } from '../core/utils.mjs';

const ID_RE = /^(model|sdk):[A-Za-z0-9._:\-[\]]{1,128}$/;
// A model update's subject is a Claude id from the SDK; tier routing accepts it under the same shape.
const CLAUDE_ID_RE = /^claude-[A-Za-z0-9._-]{1,100}(\[1m\])?$/;
const DECIDE_PATH = /^\/kb\/llm-updates\/([^/]+)\/decide$/;
const BODY_CAP = 4096;

const DEFAULT_DEPS = Object.freeze({
  listModels: async (userId) => (await listSdkModels(userId)).map((m) => m.id),
  sdkStatus: (opts) => sdkStatus(opts),
});

const fail = (res, status, code, message, details) => sendJSON(res, status, {
  error: details === undefined ? { code, message } : { code, message, details },
});

const errText = (err) => String(err?.message || err).slice(0, 200);

export async function handleLlmUpdatesRoutes(req, res, { userId, url, deps = DEFAULT_DEPS, now = Date.now }) {
  const path = String(url || '').split('?')[0];

  if (req.method === 'GET' && path === '/kb/llm-updates') {
    sendJSON(res, 200, { updates: listUpdates(userId) });
    return true;
  }

  if (req.method === 'POST' && path === '/kb/llm-updates/scan') {
    const errors = {};
    let models = null;
    try { models = await deps.listModels(userId); } catch (err) { errors.models = errText(err); }
    let sdk = null;
    try {
      // The cached registry answer is enough to tell the user a newer release exists.
      const s = await deps.sdkStatus();
      if (s.error) errors.sdk = errText(s.error);
      // Only a release newer than the installed one is news (kb/ cannot import the SDK updater).
      if (s.installed && s.latest && compareVersions(s.latest, s.installed) > 0) sdk = { installed: s.installed, latest: s.latest };
    } catch (err) { errors.sdk = errText(err); }
    const created = recordScan(userId, { models, sdk }, now());
    sendJSON(res, 200, { created, errors });
    return true;
  }

  const m = DECIDE_PATH.exec(path);
  if (req.method === 'POST' && m) {
    let id;
    try { id = decodeURIComponent(m[1]); } catch { id = ''; }
    if (!ID_RE.test(id)) { fail(res, 400, 'VALIDATION_FAILED', 'Invalid update id'); return true; }
    const body = parseJSON(await readBody(req, BODY_CAP));
    if (!body || typeof body !== 'object' || Array.isArray(body)) { fail(res, 400, 'VALIDATION_FAILED', 'Body must be a JSON object'); return true; }
    const { decision, tier } = body;
    if (decision !== 'accept' && decision !== 'dismiss') { fail(res, 400, 'VALIDATION_FAILED', 'decision must be accept or dismiss'); return true; }
    const row = getUpdate(userId, id);
    if (!row) { fail(res, 404, 'NOT_FOUND', 'No such LLM update'); return true; }
    const target = decision === 'accept' ? 'accepted' : 'dismissed';
    if (!canTransition(row.status, target)) {
      fail(res, 409, 'TRANSITION_NOT_ALLOWED', `This update is already ${row.status}`, { status: row.status });
      return true;
    }
    if (decision === 'accept' && row.kind === 'model') {
      if (!ROUTING_TIERS.includes(tier)) { fail(res, 400, 'VALIDATION_FAILED', 'tier must be one of the routing tiers'); return true; }
      if (!CLAUDE_ID_RE.test(row.subject)) { fail(res, 400, 'VALIDATION_FAILED', 'This update names no Claude model'); return true; }
      // Synchronous from here to the decision: no other request can change the row or the config in between.
      const cfg = getTierRoutingConfig(userId, getDb());
      syncTierRouting({
        tiers: { ...cfg.tiers, [tier]: { provider: 'anthropic', model: row.subject } },
        features: cfg.features,
      }, userId, getDb());
    }
    const updated = decideUpdate(userId, id, decision, now());
    const out = { update: updated };
    if (decision === 'accept' && row.kind === 'sdk') out.next = 'POST /kb/agent-sdk/update';
    sendJSON(res, 200, out);
    return true;
  }

  return false;
}
