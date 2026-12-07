// Model usage metering + same-provider auto-fallback — the backend half of
// "control all model usage like Claude's settings".
//
// The backend is the single source of truth for two questions:
//   1. "how much have I used this window?"  → usageSummary() (the dashboard)
//   2. "which model should run next?"        → resolveModel() (the auto-switch)
//
// Every dispatch path records into usage_ledger: chat/review via runClaude +
// providers.mjs. Caps are
// user-set per (provider, model); defaults live here in DEFAULT_CHAINS so an
// untouched provider needs no DB rows and the feature stays inert (limit 0 = no
// cap) until the user configures it.
//
// All functions are best-effort on the write side: a metering failure must
// never throw into the model call that triggered it (mirrors activity.mjs).

import { AsyncLocalStorage } from 'node:async_hooks';
import { ANTHROPIC_MODELS, canonicalModel, modelAliases, familyOf, familyFacts } from './model-ids.mjs';
import { emitOsEvent } from '../core/os-events.mjs';
import { mirrorUsageCall } from './agent-usage.mjs';
import { learnFromSnapshot } from './learned-limits.mjs';
import { getMember } from './members.mjs';
import { logger } from '../core/logger.mjs';
import { clampStr } from '../core/values.mjs';

// ---------------------------------------------------------------------------
// Built-in fallback chains. Order = default priority (lower index tried first).
// Same-provider only by design — we never auto-switch providers. `custom` has
// no built-ins; its models come from the user's own config.
// ---------------------------------------------------------------------------
// `fast: true` marks the provider's fast/cheap tier for background utility
// calls (mode classify, memory extraction) — an EXPLICIT flag, not a chain
// position: priority order and "fastest" don't coincide (openai's tail is
// o3-mini, a reasoning model whose thinking tokens eat a small
// max_completion_tokens budget and return empty content for structured
// prompts).
// The anthropic chain is NOT written here: Claude model ids live in
// schema/models/anthropic-models.json, the one source shared with
// providers/runtime.mjs and (via the conformance gate) ClaudeLink/ClaudeCLI.swift.
// Three hand-kept copies previously disagreed — the server's own default was an
// id the Mac treated as retired.
const anthropicChain = ANTHROPIC_MODELS.chain.map((entry) => (
  entry.fast
    ? { model: entry.id, label: entry.label, fast: true }
    : { model: entry.id, label: entry.label }
));

const DEFAULT_CHAINS = {
  anthropic: anthropicChain,
  openai: [
    { model: 'gpt-4o',       label: 'GPT-4o' },
    { model: 'gpt-4o-mini',  label: 'GPT-4o mini', fast: true },
    { model: 'o3-mini',      label: 'o3-mini' },
  ],
  google: [
    { model: 'gemini-2.0-flash', label: 'Gemini 2.0 Flash', fast: true },
    { model: 'gemini-1.5-pro',   label: 'Gemini 1.5 Pro' },
    { model: 'gemini-1.5-flash', label: 'Gemini 1.5 Flash' },
  ],
  custom: [],
};

export const PROVIDERS = Object.keys(DEFAULT_CHAINS);

// The fast tier for background/utility calls (mode classify, memory
// extraction): the chain entry flagged `fast: true` (see DEFAULT_CHAINS —
// the flag exists because chain POSITION means priority, not speed), with
// the tail as a fallback should a future chain forget the flag. Derived
// here so no utility caller hard-codes a model literal (a fixed name broke
// non-anthropic setups and goes stale when snapshots retire). Unknown or
// empty-chain providers (custom:<uuid>) return null — callers treat that as
// "no preference".
export function fastModelFor(provider) {
  const chain = DEFAULT_CHAINS[provider];
  if (!Array.isArray(chain) || chain.length === 0) return null;
  return (chain.find((entry) => entry.fast === true) ?? chain.at(-1)).model;
}
/**
 * The model of a small helper call that runs on every chat turn (memory extraction, the mode classifier). Its own
 * setting wins. A GENERAL setting (LLMIDE_MODEL and the like) applies only when it is not a premium model: a helper
 * never inherits Opus, Fable or Mythos from a setting meant for the main work, which would bill every turn's
 * bookkeeping at the top rate. Which families are premium comes from the catalog (`families.*.premium`).
 * Otherwise the provider's fast model.
 */
export function helperModelFor(provider, own, general = []) {
  if (typeof own === 'string' && own.trim()) return own.trim();
  const inherited = general.find((m) => typeof m === 'string' && m.trim() && familyFacts(m)?.premium !== true);
  return inherited ? inherited.trim() : fastModelFor(provider);
}
const VALID_UNITS = new Set(['runs', 'tokens']);
const VALID_WINDOWS = new Set(['daily', 'monthly']);
const VALID_SOURCES = new Set(['api', 'cli', 'auto-task', 'bus']);

// A default (uncustomised) chain entry: enabled, no cap, run-based, daily,
// switch at 90%. limit_value 0 means "unlimited" so nothing blocks until the
// user sets a real number.
const DEFAULT_LIMIT = { enabled: 1, limit_value: 0, unit: 'runs', window_kind: 'daily', threshold_pct: 90 };

// ---------------------------------------------------------------------------
// Window math (pure). Boundaries are in the SERVER'S LOCAL TIMEZONE so they
// line up with usage_ledger.ts (stored via datetime('now','localtime')). The
// `ts >= windowStart` comparison is then apples-to-apples local strings.
// ---------------------------------------------------------------------------
export function windowStart(windowKind, now = new Date()) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);                 // local midnight today
  if (windowKind === 'monthly') d.setDate(1);
  return d;
}

export function resetAt(windowKind, now = new Date()) {
  const d = windowStart(windowKind, now);
  if (windowKind === 'monthly') d.setMonth(d.getMonth() + 1);
  else d.setDate(d.getDate() + 1);
  return d;
}

// Format a Date as SQLite's local datetime string ('YYYY-MM-DD HH:MM:SS') so it
// compares correctly against the `ts` / `window_start` columns.
export function toSqliteLocal(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
         `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// ---------------------------------------------------------------------------
// Small coercion helpers (defensive — inputs come off HTTP bodies).
// ---------------------------------------------------------------------------
function intOrNull(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}
// Token counts come off an HTTP body (the Mac CLI self-reports them — the
// server can't verify a client-side LLM call). Clamp to a sane non-negative
// range so a buggy or hostile client can't poison this user's own ledger math
// with negatives (which would mask real usage) or an absurd/overflow value.
// Returns null (== "not reported") for missing/invalid input; the cap is far
// above any single request's real token count.
const MAX_TOKENS_PER_EVENT = 100_000_000; // 1e8 — orders above the largest context window
function tokenCountOrNull(v) {
  if (v == null) return null;
  const n = intOrNull(v);
  if (n == null || n < 0) return null;
  return Math.min(n, MAX_TOKENS_PER_EVENT);
}
function clampInt(v, lo, hi, dflt) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, Math.trunc(n)));
}
// ---------------------------------------------------------------------------
// Reads / aggregation
// ---------------------------------------------------------------------------

// Usage for one model in its current window, in its own unit. Returns a number
// (runs or summed tokens). A limit_value of 0 still computes usage so the
// dashboard can show consumption even when uncapped.
export function usedForModel(db, userId, provider, model, unit, windowKind, now = new Date()) {
  const startStr = toSqliteLocal(windowStart(windowKind, now));
  const col = unit === 'tokens'
    // Cache CREATION counts: it is fresh input, billed above the normal rate.
    // Cache READS deliberately do not: they bill at ~0.1x and they are the
    // outcome a well-ordered prompt is trying to produce, so charging them
    // against a cap would penalise the very thing that lowers the bill.
    // `usageSummary` reports all four separately, so the full picture stays
    // visible even though the cap counts the expensive tokens only.
    ? 'COALESCE(SUM(COALESCE(input_tokens,0)+COALESCE(output_tokens,0)+COALESCE(cache_creation_tokens,0)),0)'
    : 'COALESCE(SUM(runs),0)';
  // `…:internal` rows are a chat turn's OTHER models — the ones the Agent SDK
  // called on its own (subagents, Claude Code's helper calls), metered under
  // their real name so their tokens are visible (routes/agent-v2.mjs
  // ledgerRowsForTurn). They are part of the main model's turn, not a use of
  // that model the user chose, so a cap the user set on it must not fill up
  // — or pause the model — because of them.
  // The ledger keeps the id that actually ran; a retired id counts toward
  // its successor (kb/model-ids.mjs).
  const ids = modelAliases(provider, model);
  const row = db.prepare(
    `SELECT ${col} AS n FROM usage_ledger
      WHERE user_id=? AND provider=? AND model IN (${ids.map(() => '?').join(',')}) AND ts>=?
        AND (endpoint IS NULL OR endpoint NOT LIKE '%:internal')`
  ).get(userId, provider, ...ids, startStr);
  return row ? Number(row.n) : 0;
}

/**
 * The four token columns for one model in its window, plus how many rows had
 * no token data at all.
 *
 * Exists because "how many tokens am I burning?" was unanswerable: the ledger
 * carried one number that excluded cache traffic entirely, so the honest
 * answer to a turn with a multi-KB system prompt looked like ~60 tokens.
 * `unknownRows` is not decoration — the CLI dispatch path reports no usage at
 * all (`claude -p` returns text), so a summary without it would present a
 * partial total as a complete one.
 */
export function tokenBreakdown(db, userId, provider, model, windowKind, now = new Date()) {
  const startStr = toSqliteLocal(windowStart(windowKind, now));
  const ids = modelAliases(provider, model);
  const row = db.prepare(
    `SELECT COALESCE(SUM(input_tokens),0)          AS input,
            COALESCE(SUM(output_tokens),0)         AS output,
            COALESCE(SUM(cache_read_tokens),0)     AS cacheRead,
            COALESCE(SUM(cache_creation_tokens),0) AS cacheCreation,
            SUM(CASE WHEN input_tokens IS NULL AND output_tokens IS NULL
                      AND cache_read_tokens IS NULL AND cache_creation_tokens IS NULL
                     THEN 1 ELSE 0 END)            AS unknownRows
       FROM usage_ledger
      WHERE user_id=? AND provider=? AND model IN (${ids.map(() => '?').join(',')}) AND ts>=?`
  ).get(userId, provider, ...ids, startStr) || {};
  const input = Number(row.input || 0);
  const cacheRead = Number(row.cacheRead || 0);
  const cacheCreation = Number(row.cacheCreation || 0);
  const totalInput = input + cacheRead + cacheCreation;
  return {
    input,
    output: Number(row.output || 0),
    cacheRead,
    cacheCreation,
    totalInput,
    // The number worth acting on: how much of this model's input was served
    // from cache. A low rate with a big `cacheCreation` means the prompt
    // prefix is churning between turns.
    cacheHitPct: totalInput > 0 ? Math.round((cacheRead / totalInput) * 100) : null,
    unknownRows: Number(row.unknownRows || 0),
  };
}

function isQuotaFlagged(db, userId, provider, model, windowKind, now) {
  const startStr = toSqliteLocal(windowStart(windowKind, now));
  const row = db.prepare(
    `SELECT 1 FROM quota_state
      WHERE user_id=? AND provider=? AND model=? AND window_start=? AND exhausted=1`
  ).get(userId, provider, canonicalModel(provider, model), startStr);
  return !!row;
}

// Merge the built-in chains with the user's stored overrides. Returns
// { chains: { provider: [ {model,label,priority,enabled,limit_value,unit,
// window_kind,threshold_pct,custom} ] } }, each chain sorted by priority.
export function getLimits(db, userId, { provider } = {}) {
  const want = provider && PROVIDERS.includes(provider) ? [provider] : PROVIDERS;
  const stored = db.prepare(
    `SELECT provider, model, priority, enabled, limit_value, unit, window_kind, threshold_pct
       FROM model_limits WHERE user_id=?`
  ).all(userId).map((r) => ({ ...r, storedModel: r.model, model: canonicalModel(r.provider, r.model) }));
  // A row stored under a retired id answers for its successor, unless the
  // user also has a row under the live id (that one wins).
  const storedByKey = new Map();
  for (const r of stored) {
    const key = `${r.provider}::${r.model}`;
    const prev = storedByKey.get(key);
    if (!prev || r.storedModel === r.model) storedByKey.set(key, r);
  }

  const chains = {};
  for (const prov of want) {
    const defaults = DEFAULT_CHAINS[prov] || [];
    const labelByModel = new Map(defaults.map((d) => [d.model, d.label]));
    // Union of default models + any stored models for this provider (e.g. the
    // user added a custom model, or kept a model the defaults later dropped).
    const models = new Set(defaults.map((d) => d.model));
    for (const r of stored) if (r.provider === prov) models.add(r.model);

    const rows = [...models].map((model, i) => {
      const s = storedByKey.get(`${prov}::${model}`);
      const isDefault = labelByModel.has(model);
      if (s) {
        return {
          provider: prov, model,
          label: labelByModel.get(model) || model,
          priority: Number(s.priority),
          enabled: !!s.enabled,
          limit_value: Number(s.limit_value),
          unit: VALID_UNITS.has(s.unit) ? s.unit : 'runs',
          window_kind: VALID_WINDOWS.has(s.window_kind) ? s.window_kind : 'daily',
          threshold_pct: Number(s.threshold_pct),
          custom: !isDefault,
        };
      }
      return {
        provider: prov, model,
        label: labelByModel.get(model) || model,
        priority: i,
        ...DEFAULT_LIMIT,
        enabled: !!DEFAULT_LIMIT.enabled,
        custom: !isDefault,
      };
    });
    rows.sort((a, b) => a.priority - b.priority || a.model.localeCompare(b.model));
    chains[prov] = rows;
  }
  return { chains };
}

// ---------------------------------------------------------------------------
// Writes (best-effort)
// ---------------------------------------------------------------------------

// Append one usage event. provider+model+userId required; everything else
// optional. CLI/subscription callers pass no tokens (they can't report them) —
// the row still counts as one run.
/**
 * The entry of a per-model usage list that is "the" model of a run — the one
 * that carries the run, as opposed to a subagent or the CLI's internal helper.
 *
 * The name the run reports (`system/init`) and the keys of the SDK's per-model
 * totals do not always agree: the SDK may add a suffix such as "[1m]" on either
 * side. So: exact name, then a prefix match in either direction, then the entry
 * that produced the most output. Shared by the chat and the Loop meters so both
 * pick the same row (routes may not import each other).
 *
 * @param {Array<{model: string, outputTokens?: number}>} rows
 * @param {string|null|undefined} meteredModel
 * @returns {object|null} one of `rows`, or null when it is empty
 */
export function pickMainModelRow(rows, meteredModel) {
  const list = Array.isArray(rows) ? rows.filter((m) => m && typeof m.model === 'string') : [];
  if (!list.length) return null;
  const name = typeof meteredModel === 'string' && meteredModel ? meteredModel : null;
  return (name && list.find((m) => m.model === name))
    || (name && list.find((m) => m.model.startsWith(name)))
    || (name && list.find((m) => name.startsWith(m.model)))
    || [...list].sort((a, b) => (b.outputTokens || 0) - (a.outputTokens || 0))[0];
}

// Per-turn token totals for the classic /code-assist engine. A turn makes many
// model calls (tool loop, subagents, retries) on different paths, and every one
// already lands here — so a request-scoped accumulator collects them without
// threading a counter through the whole loop. The Agent v2 engine reports its
// own usage and does not use this.
const turnTokens = new AsyncLocalStorage();

/**
 * Fresh totals for one turn: `{ inputTokens, outputTokens, cacheReadTokens,
 * cacheCreationTokens, calls, unmeteredCalls }`. `unmeteredCalls` counts model
 * calls that reported no usage (CLI text mode, the CLI streaming reply) — a
 * turn with any is incomplete and must not be reported as a total.
 */
export function newTurnTokenTotals() {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, calls: 0, unmeteredCalls: 0 };
}

/** Run `fn` so every `recordUsage` inside it (any await depth) adds to `totals`. */
export function countTurnTokens(totals, fn) {
  return turnTokens.run(totals, fn);
}

// The project a non-engine model call is charged to (the Talk turn): recordUsage reads it when its caller names none,
// so the project's monthly cap sums the call like an engine turn's rows.
const projectUsageScope = new AsyncLocalStorage();

/** Run `fn` so every `recordUsage` inside it (any await depth) without a projectId is charged to `projectId`. */
export function chargeUsageToProject(projectId, fn) {
  return projectUsageScope.run({ projectId: projectId || null }, fn);
}

/** The running turn's totals (the object countTurnTokens was given), or null outside a turn. */
export function currentTurnTokenTotals() {
  return turnTokens.getStore() ?? null;
}

/** Mark a model call that produced no usage at all on the current turn (no-op outside a turn). */
export function noteUnmeteredModelCall() {
  const totals = turnTokens.getStore();
  if (totals) totals.unmeteredCalls += 1;
}

/**
 * The response fields for a turn's totals — `{ inputTokens, outputTokens,
 * cacheReadTokens?, cacheCreationTokens?, modelCalls }` — or null when the
 * turn made no metered call or any call went unmetered (fail closed: the
 * client shows nothing rather than a partial sum presented as the whole turn).
 */
export function turnTokenUsageFields(totals) {
  if (!totals || totals.calls === 0 || totals.unmeteredCalls > 0) return null;
  const fields = { inputTokens: totals.inputTokens, outputTokens: totals.outputTokens };
  if (totals.cacheReadTokens) fields.cacheReadTokens = totals.cacheReadTokens;
  if (totals.cacheCreationTokens) fields.cacheCreationTokens = totals.cacheCreationTokens;
  fields.modelCalls = totals.calls;
  return fields;
}

function addToTurnTotals({ inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens }) {
  const totals = turnTokens.getStore();
  if (!totals) return;
  // Same clamp as the ledger row, so a poisoned count can't reach the client.
  const n = (v) => tokenCountOrNull(v) ?? 0;
  const counts = [n(inputTokens), n(outputTokens), n(cacheReadTokens), n(cacheCreationTokens)];
  if (counts.every((c) => c === 0)) {
    totals.unmeteredCalls += 1;
    return;
  }
  totals.inputTokens += counts[0];
  totals.outputTokens += counts[1];
  totals.cacheReadTokens += counts[2];
  totals.cacheCreationTokens += counts[3];
  totals.calls += 1;
}

export function recordUsage(db, {
  userId, provider, model, source = 'api', endpoint = null,
  inputTokens = null, outputTokens = null, runs = 1, requestId = null,
  // Prompt-cache tokens, kept apart from `inputTokens` because they price
  // differently (~1.25x to write, ~0.1x to read). A caller that knows none
  // of them leaves them null — "unknown", not zero.
  cacheReadTokens = null, cacheCreationTokens = null,
  // Model round trips for the whole run and why it stopped (migration 0039).
  // Null = not reported; a caller that does not know leaves both out.
  turns = null, stopReason = null,
  // The turn's USD cost when the engine reports it (migration 0069). Null = unknown; the monthly
  // member cap sums this column, so an unknown cost under-counts rather than guessing.
  costUsd = null,
  // The project a project-scoped turn was clamped to (migration 0070). Null = no project in scope;
  // such rows never count against a project cap.
  projectId = null,
  // The prompt the call ran, as `id@version` (schema/prompts, migration 0083). Anything else is stored NULL.
  prompt = null,
} = {}) {
  addToTurnTotals({ inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens });
  if (!userId || !provider || !model) return null;
  // R-034 #6: provider turns, Loop runs and one-shot CLI calls report tokens but no USD. Estimate the
  // cost here (once, for every writer) when the caller has no engine-reported cost, so the monthly and
  // project caps see those rows instead of summing NULLs. A caller that reports a cost (including 0)
  // keeps it.
  const reportedCost = costOrNull(costUsd);
  const hasTokens = [inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens]
    .some((n) => Number.isFinite(Number(n)) && Number(n) > 0);
  const ledgerCost = reportedCost == null && hasTokens
    ? estimateTurnCostUsd(model, { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens })
    : reportedCost;
  try {
    // The values as stored. The shadow (Stage 2a) mirrors exactly these, so it
    // never needs to read the ledger back.
    const v = {
      user_id: userId,
      provider: String(provider),
      model: String(model),
      source: VALID_SOURCES.has(source) ? source : 'api',
      endpoint: clampStr(endpoint, 128),
      input_tokens: tokenCountOrNull(inputTokens),
      output_tokens: tokenCountOrNull(outputTokens),
      cache_read_tokens: tokenCountOrNull(cacheReadTokens),
      cache_creation_tokens: tokenCountOrNull(cacheCreationTokens),
      runs: Math.max(1, Math.min(1_000_000, intOrNull(runs) || 1)),
      request_id: clampStr(requestId, 128),
      turns: turns == null ? null : tokenCountOrNull(turns),
      stop_reason: clampStr(stopReason, 40),
      cost_usd: ledgerCost,
      project_id: clampStr(projectId ?? projectUsageScope.getStore()?.projectId ?? null, 128),
      prompt: validPromptRef(prompt),
    };
    // `ts` comes back from the insert itself, so the mirror carries the exact
    // timestamp the ledger stored.
    const info = db.prepare(
      `INSERT INTO usage_ledger
         (user_id, provider, model, source, endpoint, input_tokens, output_tokens,
          cache_read_tokens, cache_creation_tokens, runs, request_id, turns, stop_reason, cost_usd,
          project_id, prompt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING id, ts`
    ).get(
      v.user_id, v.provider, v.model, v.source, v.endpoint,
      v.input_tokens, v.output_tokens, v.cache_read_tokens, v.cache_creation_tokens,
      v.runs, v.request_id, v.turns, v.stop_reason, v.cost_usd, v.project_id, v.prompt,
    );
    const ledgerId = Number(info.id);
    // Shadow (Stage 2a): best-effort, synchronous, and isolated. The mirror
    // resolves its own handle and never throws, but the call is wrapped too so
    // nothing the shadow does can change the return value below.
    try {
      mirrorUsageCall({ ...v, ts: info.ts });
    } catch { /* the shadow never affects the ledger result */ }
    maybePruneLedger(db);
    emitOsEvent(userId, 'usage');
    return ledgerId;
  } catch (err) {
    try {
      logger.warn('usage_record_failed', { userId, model: String(model), reason: String(err?.code || err?.message).slice(0, 200) });
    } catch { /* logging must not break the turn */ }
    return null;
  }
}

const PROMPT_REF_RE = /^[a-z0-9-]+@\d+$/;
function validPromptRef(v) {
  return typeof v === 'string' && v.length <= 80 && PROMPT_REF_RE.test(v) ? v : null;
}

/**
 * Usage grouped by the prompt version it ran (`id@version`), from `since` on (a Date or a local
 * 'YYYY-MM-DD HH:MM:SS' string; default: all rows). Rows without a prompt are left out. `calls` counts
 * ledger rows; `estimatedUsd` is the ledger's cost_usd sum (engine-reported or estimated at write time),
 * null when no row in the group has a cost.
 */
export function usageByPrompt(db, userId, { sinceTs = null } = {}) {
  const since = sinceTs instanceof Date ? toSqliteLocal(sinceTs) : (typeof sinceTs === 'string' ? sinceTs : '');
  const rows = db.prepare(
    `SELECT prompt, COUNT(*) AS calls,
            COALESCE(SUM(input_tokens),0) AS inputTokens,
            COALESCE(SUM(output_tokens),0) AS outputTokens,
            COALESCE(SUM(cache_read_tokens),0) AS cacheReadTokens,
            COALESCE(SUM(cache_creation_tokens),0) AS cacheCreationTokens,
            SUM(cost_usd) AS estimatedUsd
       FROM usage_ledger
      WHERE user_id=? AND prompt IS NOT NULL AND ts>=?
      GROUP BY prompt
      ORDER BY prompt`
  ).all(userId, since);
  return rows.map((r) => ({
    prompt: r.prompt,
    calls: Number(r.calls),
    inputTokens: Number(r.inputTokens),
    outputTokens: Number(r.outputTokens),
    cacheReadTokens: Number(r.cacheReadTokens),
    cacheCreationTokens: Number(r.cacheCreationTokens),
    estimatedUsd: r.estimatedUsd == null ? null : Number(r.estimatedUsd),
  }));
}

// Opportunistic retention: the ledger is append-only and would otherwise grow
// without bound. Window queries only ever look back ≤ 1 month, so anything
// older than the retention horizon is dead weight. Prune every Nth insert
// (cheap amortized cost) rather than on every write.
let _insertsSincePrune = 0;
const PRUNE_EVERY = 500;
const LEDGER_RETENTION_DAYS = 90;
function maybePruneLedger(db) {
  _insertsSincePrune += 1;
  if (_insertsSincePrune < PRUNE_EVERY) return;
  _insertsSincePrune = 0;
  try {
    const cutoff = toSqliteLocal(new Date(Date.now() - LEDGER_RETENTION_DAYS * 86_400_000));
    db.prepare('DELETE FROM usage_ledger WHERE ts < ?').run(cutoff);
  } catch { /* best effort */ }
}

// Replace the stored caps for the providers present in `chains`. Full-control
// semantics: for each provider supplied we delete its existing rows and insert
// the new set, so removing a row in the UI actually removes the override.
// Providers not present in `chains` are left untouched. Runs in one transaction.
export function setLimits(db, userId, chains) {
  if (!userId || !chains || typeof chains !== 'object') return { ok: false };
  const del = db.prepare('DELETE FROM model_limits WHERE user_id=? AND provider=?');
  // ADR 0021: the limits UI stays self-service, but it may not lift the member's own USD ceiling — a
  // usd-unit row above the member cap is clamped to it. 0 = the member has no cap (no clamp).
  const memberCap = Number(getMember(db, userId)?.usdCapMonth);
  const usdCeiling = Number.isFinite(memberCap) && memberCap > 0 ? memberCap : null;
  const ins = db.prepare(
    `INSERT INTO model_limits
       (user_id, provider, model, priority, enabled, limit_value, unit, window_kind, threshold_pct, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now','localtime'))`
  );
  const tx = db.transaction(() => {
    for (const [provider, models] of Object.entries(chains)) {
      if (!PROVIDERS.includes(provider) || !Array.isArray(models)) continue;
      del.run(userId, provider);
      const seen = new Set();
      models.forEach((m, i) => {
        const model = typeof m?.model === 'string' ? canonicalModel(provider, m.model.slice(0, 128)) : '';
        if (!model || seen.has(model)) return;
        seen.add(model);
        // `usd` is not in VALID_UNITS (no client writes it yet), but a supplied usd row is stored as
        // one — usdCapForModel reads that unit — and clamped to the member's monthly cap.
        const unit = m.unit === 'usd' ? 'usd' : (VALID_UNITS.has(m.unit) ? m.unit : 'runs');
        let value = clampInt(m.limit_value, 0, 1_000_000_000, 0);
        if (unit === 'usd' && usdCeiling != null && value > usdCeiling) value = usdCeiling;
        ins.run(
          userId, provider, model,
          clampInt(m.priority, 0, 999, i),
          m.enabled === false ? 0 : 1,
          value,
          unit,
          VALID_WINDOWS.has(m.window_kind) ? m.window_kind : 'daily',
          clampInt(m.threshold_pct, 1, 100, 90),
        );
      });
    }
  });
  try { tx(); return { ok: true }; }
  catch { return { ok: false }; }
}

// Flag a model as quota-exhausted for its current window (reactive path — call
// this when a live 429/quota error fires). Self-expires when the window rolls.
export function flagQuota(db, userId, provider, model, now = new Date()) {
  if (!userId || !provider || !model) return;
  model = canonicalModel(provider, model);
  try {
    const lim = (getLimits(db, userId, { provider }).chains[provider] || [])
      .find((m) => m.model === model);
    const windowKind = lim?.window_kind || 'daily';
    const startStr = toSqliteLocal(windowStart(windowKind, now));
    db.prepare(
      `INSERT INTO quota_state (user_id, provider, model, window_start, exhausted)
       VALUES (?, ?, ?, ?, 1)
       ON CONFLICT(user_id, provider, model, window_start)
       DO UPDATE SET exhausted=1, hit_at=datetime('now','localtime')`
    ).run(userId, provider, model, startStr);
  } catch { /* best effort */ }
}

/** A non-negative finite USD amount, or null ("unknown" — never guessed). */
function costOrNull(v) {
  if (v === null || v === undefined || v === '') return null; // unknown, never zero
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 1e6) / 1e6 : null;
}

// ---------------------------------------------------------------------------
// Cost estimate for a turn that never reported one (R-013#1)
// ---------------------------------------------------------------------------
//
// A successful turn carries the engine's own `costUsd`. A turn the user stops, or one that fails after
// real work, has its tokens (the engine's usage event / partial totals) but no cost. Charging it the
// member's WHOLE remaining monthly budget — the old conservative fallback — locked a capped member out
// for a month after one Stop click, and wrote spend that never happened into `usage_ledger.cost_usd`.
//
// These rates are an order-of-magnitude ESTIMATE only, never a bill: the caller clamps the result to
// the USD budget the turn was allowed to spend. USD per MILLION tokens, from the published list prices of
// the CURRENT model of each family as of 2026-11 (Fable 5.2 $8/$40, Opus 5.5 $4/$20, Sonnet 5.5 $2/$10,
// Haiku 5.5 $0.10/$0.50 for prompts up to 100K tokens). Cache reads are the published rate where one is
// published (Fable and Opus $0.20, Sonnet $0.10) and 0.1x input for Haiku; cache writes are 1.25x input (the
// 5-minute cache). An older id of a family is priced at its family's current rate: close enough for an
// estimate. The prices live in schema/models/anthropic-models.json `families` (re-check them there when a
// family's price changes). An unknown family falls back to the
// Sonnet rates, the middle tier, never the most expensive one, because this number is money the user is shown.
const priceRow = (p) => Object.freeze({ input: p.input, output: p.output, cacheRead: p.cacheRead, cacheWrite: p.cacheWrite });
// A bad catalog edit fails at boot with a message that names the file, not with a TypeError from below.
if (!ANTHROPIC_MODELS.families?.[ANTHROPIC_MODELS.fallbackFamily]?.prices) {
  throw new Error('schema/models/anthropic-models.json: `families` is missing, or `fallbackFamily` names no family with prices');
}
export const MODEL_FAMILY_PRICES = Object.freeze({
  ...Object.fromEntries(Object.entries(ANTHROPIC_MODELS.families).map(([f, v]) => [f, priceRow(v.prices)])),
  generic: priceRow(ANTHROPIC_MODELS.families[ANTHROPIC_MODELS.fallbackFamily].prices),
});

/** The price row for `model` by its catalog family, else `generic`. */
function priceForModel(model) {
  const f = familyOf(model);
  return f ? MODEL_FAMILY_PRICES[f] : MODEL_FAMILY_PRICES.generic;
}

/**
 * USD estimate for one turn's token counts — `{ inputTokens, outputTokens, cacheReadTokens,
 * cacheCreationTokens }`, the shape of the engine's partial totals. Returns 0 for an empty usage and a
 * non-negative rounded amount otherwise. Never reads or writes the DB; the caller decides whether the
 * estimate applies (only a turn with no engine-reported cost).
 */
export function estimateTurnCostUsd(model, usage) {
  const price = priceForModel(model);
  const tokens = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const usd = (
    tokens(usage?.inputTokens) * price.input
    + tokens(usage?.outputTokens) * price.output
    + tokens(usage?.cacheReadTokens) * price.cacheRead
    + tokens(usage?.cacheCreationTokens) * price.cacheWrite
  ) / 1_000_000;
  return Math.round(usd * 1e6) / 1e6;
}

/**
 * The user's USD spend this month (all providers and models), from `usage_ledger.cost_usd` (migration
 * 0069). The member cap is monthly, so it is enforced against this sum, never against a per-turn budget.
 * A CLI-dispatched turn stores no cost, so such turns are under-counted here.
 *
 * A ledger read error fails CLOSED: the spend is unknown, so this answers +Infinity (any finite cap is
 * already reached) instead of 0, which would silently lift the cap and let an unlimited turn run.
 */
export function usedUsdMonth(db, userId, now = new Date()) {
  if (!userId) return 0;
  try {
    const start = toSqliteLocal(windowStart('monthly', now));
    const row = db.prepare(
      'SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM usage_ledger WHERE user_id = ? AND ts >= ?',
    ).get(String(userId), start);
    const n = Number(row?.usd);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return Number.POSITIVE_INFINITY; // unknown spend: assume the cap is reached (fail closed)
  }
}

/**
 * What is left of the member's monthly USD cap, or `null` when the member has none (cap 0, or no members
 * row). The cap is monthly, so a turn is bounded by this remainder, never by the cap itself (ADR 0021).
 * A member read or spend read failure answers 0 (fail closed): the route clamp already refuses at the line.
 */
export function remainingMonthlyUsd(db, userId, now = new Date()) {
  if (!userId) return null;
  try {
    const memberCap = Number(getMember(db, userId)?.usdCapMonth);
    if (!Number.isFinite(memberCap) || memberCap <= 0) return null;
    return Math.max(0, memberCap - usedUsdMonth(db, userId, now));
  } catch {
    return 0;
  }
}

// Per-query USD budget for the agent v2 engine (spec 2026-08-18 §7:
// "maxBudgetUsd from the user's model-limits config when set"). The limits
// UI writes runs/tokens caps only (VALID_UNITS), so today this returns null
// for every user — but the read is deliberately RAW: `getLimits` coerces
// unknown units to 'runs' (defensive coercion for HTTP-shaped data), which
// would launder a future usd-unit row into a run count. When the limits
// system grows a USD unit, this is the one query that already serves it.
export function usdCapForModel(db, userId, provider, model) {
  if (!userId || !provider || !model) return null;
  try {
    // Any alias: a row saved under a retired id still caps its successor; the
    // live id's own row wins when both exist.
    const live = canonicalModel(provider, model);
    const ids = modelAliases(provider, model);
    const row = db.prepare(
      `SELECT limit_value FROM model_limits
        WHERE user_id=? AND provider=? AND model IN (${ids.map(() => '?').join(',')}) AND unit='usd' AND enabled=1
        ORDER BY model = ? DESC LIMIT 1`
    ).get(userId, provider, ...ids, live);
    const cap = Number(row?.limit_value);
    const modelCap = Number.isFinite(cap) && cap > 0 ? cap : null;
    // ADR 0021: the member's monthly USD cap bounds the turn by what is LEFT of the month, so one turn
    // can never cross the month line (the clamp refuses a turn once the sum reaches the cap). Both
    // non-zero → the smaller; one non-zero → that one; 0 (or no members row) means "no cap".
    const remaining = remainingMonthlyUsd(db, userId);
    if (modelCap != null && remaining != null) return Math.min(modelCap, remaining);
    return modelCap ?? remaining;
  } catch (err) {
    try { logger.warn('usd_cap_read_failed', { userId, model, reason: String(err?.code || err?.message).slice(0, 200) }); } catch { /* ignore */ }
    return null; // best-effort — a limits read must never fail the turn
  }
}

// ---------------------------------------------------------------------------
// Resolution — the auto-switch brain.
// ---------------------------------------------------------------------------

// Pure chain-walker, separated for testing. `annotated` is the enabled chain
// with per-model {used, limit, pct, quota, exhausted, overThreshold} computed.
//   1. primary  — first model under its threshold and not exhausted
//   2. degraded — first model not exhausted (past threshold but under 100%)
//   3. paused   — all exhausted → stop until the earliest window reset
export function pickFromChain(annotated, { provider, now = new Date() } = {}) {
  if (!Array.isArray(annotated) || annotated.length === 0) {
    return { provider, model: null, status: 'unconfigured', resetAt: null,
             reason: 'No fallback chain configured.' };
  }
  const top = annotated[0];

  let pick = annotated.find((m) => !m.exhausted && !m.overThreshold);
  let status = 'ok';
  if (!pick) { pick = annotated.find((m) => !m.exhausted); status = 'degraded'; }

  if (!pick) {
    const reset = annotated
      .map((m) => resetAt(m.window_kind, now).getTime())
      .sort((a, b) => a - b)[0];
    return {
      provider, model: null, status: 'paused',
      resetAt: reset ? new Date(reset).toISOString() : null,
      reason: `All ${provider} models have hit their limit.`,
    };
  }

  const switched = pick.model !== top.model;
  const reason = switched
    ? `${top.label || top.model} at ${Math.round(top.pct)}% → using ${pick.label || pick.model}`
    : `${pick.label || pick.model}${pick.limit > 0 ? ` (${Math.round(pick.pct)}% used)` : ''}`;

  return {
    provider, model: pick.model, status,
    resetAt: resetAt(pick.window_kind, now).toISOString(),
    reason, used: pick.used, limit: pick.limit, pct: pick.pct, unit: pick.unit,
  };
}

// Annotate a provider's enabled chain with live usage, then pick. Used by the
// Auto Tasks path (GET /kb/usage/resolve) and the chat/review dispatch.
export function resolveModel(db, userId, provider, now = new Date(), { preferModel } = {}) {
  const chain = (getLimits(db, userId, { provider }).chains[provider] || [])
    .filter((m) => m.enabled);
  const annotated = chain.map((m) => {
    const used = usedForModel(db, userId, provider, m.model, m.unit, m.window_kind, now);
    const quota = isQuotaFlagged(db, userId, provider, m.model, m.window_kind, now);
    const limit = m.limit_value;
    const pct = limit > 0 ? (used / limit) * 100 : 0;
    return {
      ...m, used, limit, pct, quota,
      exhausted: quota || (limit > 0 && used >= limit),
      overThreshold: limit > 0 && pct >= m.threshold_pct,
    };
  });
  // Respect a caller's requested model: start the walk at it so we never
  // "upgrade" to a higher-priority (costlier) model than asked for — only step
  // DOWN when the requested model is over threshold / exhausted. An absent or
  // unknown preferModel walks the whole chain from the top (Auto Tasks default).
  let candidates = annotated;
  if (preferModel) {
    const want = canonicalModel(provider, preferModel);
    const idx = annotated.findIndex((m) => m.model === want);
    if (idx >= 0) candidates = annotated.slice(idx);
  }
  const result = pickFromChain(candidates, { provider, now });
  // `engaged` = the feature is actually governing this provider (a cap is set
  // or a live quota flag fired). When false the chain is inert — callers should
  // NOT override the user's own model choice, so enabling the feature with no
  // caps changes nothing (matches the "inert until configured" design rule).
  result.engaged = annotated.some((m) => m.limit > 0 || m.quota);
  return result;
}

// Full dashboard payload: every model's live usage + status, plus the resolved
// active model per provider. Powers the "Model & Limits" UI.
export function usageSummary(db, userId, { provider, now = new Date() } = {}) {
  const { chains } = getLimits(db, userId, { provider });
  const out = {};
  for (const [prov, models] of Object.entries(chains)) {
    const rows = models.map((m) => {
      const used = usedForModel(db, userId, prov, m.model, m.unit, m.window_kind, now);
      const quota = isQuotaFlagged(db, userId, prov, m.model, m.window_kind, now);
      const limit = m.limit_value;
      const pct = limit > 0 ? Math.min(999, (used / limit) * 100) : null;
      const exhausted = quota || (limit > 0 && used >= limit);
      const over = limit > 0 && pct >= m.threshold_pct;
      const state = exhausted ? 'exhausted' : (over ? 'warning' : 'ok');
      return {
        model: m.model, label: m.label, enabled: m.enabled, custom: m.custom,
        priority: m.priority, unit: m.unit, window_kind: m.window_kind,
        limit, threshold_pct: m.threshold_pct,
        used, pct, state, quota,
        tokens: tokenBreakdown(db, userId, prov, m.model, m.window_kind, now),
        resetAt: resetAt(m.window_kind, now).toISOString(),
      };
    });
    out[prov] = { active: resolveModel(db, userId, prov, now), models: rows };
  }
  return { providers: out };
}

// ---------------------------------------------------------------------------
// API rate-limit snapshot (in-memory; latest per user).
//
// Anthropic returns `anthropic-ratelimit-*` headers on every Messages
// response. These reflect API-KEY rate limits (per-minute/rolling windows) —
// NOT Claude subscription usage (which has no public API). We keep only the
// latest snapshot per user; it repopulates on the next API call and resets on
// server restart, so no persistence is needed for a live gauge. CLI/
// subscription dispatch returns no such headers, so the snapshot stays null.
// ---------------------------------------------------------------------------
const _rateLimits = new Map();   // `${userId}::${provider}` → snapshot
function rlKey(userId, provider) { return `${userId}::${provider || 'anthropic'}`; }

function numOrNullStr(v) { const n = Number(v); return Number.isFinite(n) ? n : null; }

export function recordRateLimits(userId, { provider, model, headers } = {}) {
  if (!userId || !headers) return;
  const prov = provider || 'anthropic';
  const get = (k) => {
    try { return typeof headers.get === 'function' ? headers.get(k) : (headers[k] ?? null); }
    catch { return null; }
  };
  // Two header naming schemes:
  //   Anthropic           → anthropic-ratelimit-<prefix>-<limit|remaining|reset>
  //   OpenAI-compatible   → x-ratelimit-<limit|remaining|reset>-<prefix>
  // (Google's Gemini API returns no standard rate-limit headers — buckets stay null.)
  const bucket = (prefix) => {
    let limit, remaining, reset;
    if (prov === 'anthropic') {
      limit = get(`anthropic-ratelimit-${prefix}-limit`);
      remaining = get(`anthropic-ratelimit-${prefix}-remaining`);
      reset = get(`anthropic-ratelimit-${prefix}-reset`);
    } else {
      limit = get(`x-ratelimit-limit-${prefix}`);
      remaining = get(`x-ratelimit-remaining-${prefix}`);
      reset = get(`x-ratelimit-reset-${prefix}`);
    }
    const L = numOrNullStr(limit);
    const R = numOrNullStr(remaining);
    if (L == null && R == null && !reset) return null;
    return { limit: L, remaining: R, reset: reset || null };
  };
  const requests = bucket('requests');
  const tokens = bucket('tokens');
  // Anthropic also splits input/output token windows; OpenAI doesn't.
  const inputTokens = prov === 'anthropic' ? bucket('input-tokens') : null;
  const outputTokens = prov === 'anthropic' ? bucket('output-tokens') : null;
  // Nothing useful (e.g. CLI/subscription path) — don't overwrite a prior good snapshot.
  if (!requests && !tokens && !inputTokens && !outputTokens) return;
  try {
    const snapshot = {
      capturedAt: new Date().toISOString(),
      provider: prov,
      model: model || null,
      requests, tokens, inputTokens, outputTokens,
    };
    _rateLimits.set(rlKey(userId, prov), snapshot);
    // K1 P6b: per-key limits for connections getLimits does not know (no-op unless LLMIDE_ROUTER_LEARN=on).
    learnFromSnapshot(null, userId, prov, model, snapshot);
  } catch { /* best effort */ }
}

export function getRateLimits(userId, provider) {
  if (!userId) return null;
  return _rateLimits.get(rlKey(userId, provider)) || null;
}

// ---------------------------------------------------------------------------
// Claude subscription limit signal (in-memory; latest per user).
//
// The Agent SDK's `rate_limit_event` is the one REAL signal for subscription
// limits (the header snapshot above covers API keys only). It is ADDITIVE: it
// is recorded and readable, and nothing in budget enforcement (getLimits,
// resolveModel, quota_state, flagQuota) reads it. Changing which model runs on
// a rejected signal is a separate, bench-gated decision.
//
// Fail closed: an unrecognised status is stored as 'unknown', never as
// 'allowed', and a malformed event stores nothing.
// ---------------------------------------------------------------------------
const _subscriptionLimit = new Map();   // userId → latest signal
const SUBSCRIPTION_STATUSES = new Set(['allowed', 'allowed_warning', 'rejected']);

/** Record the latest signal; returns the stored entry, or null if unusable. */
export function recordSubscriptionLimit(userId, info, now = new Date()) {
  if (!userId || !info || typeof info !== 'object') return null;
  const status = SUBSCRIPTION_STATUSES.has(info.status) ? info.status : 'unknown';
  const num = (v) => (Number.isFinite(v) ? v : null);
  const entry = {
    capturedAt: now.toISOString(),
    status,
    rateLimitType: typeof info.rateLimitType === 'string' ? info.rateLimitType.slice(0, 40) : null,
    resetsAt: num(info.resetsAt),
    utilization: num(info.utilization),
    isUsingOverage: info.isUsingOverage === true,
  };
  _subscriptionLimit.set(String(userId), entry);
  // Bounded: one entry per user, and users are few; still never unbounded.
  while (_subscriptionLimit.size > 1000) _subscriptionLimit.delete(_subscriptionLimit.keys().next().value);
  return entry;
}

/** The latest subscription limit signal for this user, or null. */
export function getSubscriptionLimit(userId) {
  if (!userId) return null;
  return _subscriptionLimit.get(String(userId)) || null;
}
