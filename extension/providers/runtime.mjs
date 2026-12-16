// Shared runtime for Phase-4 agents — Claude CLI wrapper, JSON
// extraction, and language directive.  Kept in its own module so
// planner/risk/code-sync don't each grow their own subtle copy.

import { readFileSync } from 'node:fs';
import { getSecret, isVaultError, claudeKeyUnreadable } from '../server/vault.mjs';
import { getDb } from '../kb/db.mjs';
import { logger } from '../core/logger.mjs';
import { redactWithKey } from '../core/redact-secrets.mjs';
import { markRouteFailed, routeFailure, ROUTE_BROKEN_TTL_MS, ROUTE_TRANSIENT_TTL_MS } from './route-health.mjs';
import { resolveProvider, assertChatProvider, providerApiKey, completeViaApi, runViaCli, cliModelId, customBaseUrl, PROVIDER_IDS, spawnCli, spawnCliStream, minimalCliEnv, formatCliSpawnError, resolveCustomProviderDispatch, DEFAULT_DEEPSEEK_BASE, buildAnthropicCliArgs, extractCliUsage } from './providers.mjs';
import { RETRY_DELAYS_MS, sleep, jittered } from './backoff.mjs';
import { recordUsage, flagQuota, resolveModel as resolveUsageModel, recordRateLimits, noteUnmeteredModelCall } from '../kb/usage.mjs';
import { canonicalModel } from '../kb/model-ids.mjs';
import { fixedHostFetch } from '../server/fixed-host-fetch.mjs';
import { engineOf } from '../core/provider-driver.mjs';

// Best-effort metering wrappers — a ledger write or quota flag must NEVER throw
// into a live model call. Used across the Anthropic HTTP, CLI, and provider
// paths so all model usage lands in usage_ledger (the dashboard's source).
function meterUsage(fields) {
  try { recordUsage(getDb(), fields); } catch { /* never break a model call */ }
}
function meterQuota(userId, provider, model) {
  try { if (userId) flagQuota(getDb(), userId, provider, model); } catch { /* ignore */ }
}

const log = logger.child({ component: 'claude-runtime' });

// No WORK deadline on a CLI attempt: how long a model call legitimately takes
// depends on the prompt, the model, and how much the model decides to think, and
// none of that is knowable in advance. Every cap we picked here (90 s, before
// that 180 s) was wrong for somebody — it killed real answers mid-flight and the
// user got "try again" instead of their result. What endangers the machine is
// resource exhaustion, not elapsed time, so that is what is guarded now (see
// ResourceGuard on the Mac side); a long-running call is the user's to cancel.
//
// `undefined` inherits spawnCli's hang breaker (CLI_TIMEOUT_MS, 30 min) rather
// than passing 0/unlimited: a CLI child holds one of six concurrency slots, so a
// wedged process that never exits must not retire its slot forever. See the
// comment on CLI_TIMEOUT_MS in providers.mjs.
const CLAUDE_TIMEOUT_MS = undefined;

// Last-resort HANG BREAKER for a network socket — deliberately NOT a work
// deadline. A stalled TLS connection produces no bytes and no error: without any
// ceiling the fetch waits forever, the agent loop never returns, and the app
// looks dead — the exact failure this change set exists to prevent. 30 minutes
// sits far above any real completion (the caps that used to cut work off were
// 60-90 s), so it should never be reached by legitimate work; if it fires,
// something is genuinely broken and retrying is correct.
const SOCKET_HANG_BREAKER_MS = 1_800_000;

// Claude model ids live in schema/models/anthropic-models.json — the one source
// shared with kb/usage.mjs and (via scripts/conformance-agent-v2.mjs)
// ClaudeLink/ClaudeCLI.swift. The literal that used to sit here was
// 'claude-sonnet-4-6', which the Mac's own retiredModelIds maps away: the
// server's default was a model the client considered retired.
const DEFAULT_MODEL = process.env.LLMIDE_MODEL || JSON.parse(
  readFileSync(new URL('../../schema/models/anthropic-models.json', import.meta.url), 'utf8'),
).default;
// Floor for the context-overflow retry: halving the output budget below
// this produces summaries/answers too truncated to be useful, so we
// stop retrying and surface the error instead.
const MIN_OVERFLOW_TOKENS = 256;
// A reply cut off at max_tokens is retried once with twice the room, up to this much.
const TRUNCATION_RETRY_MAX_TOKENS = 32_000;

/** The text of a Messages API reply: its text blocks joined (thinking and tool blocks carry no answer text). */
export function responseText(content) {
  if (!Array.isArray(content)) return '';
  // A block with a string `text` and no other type is text; thinking and tool blocks carry none.
  return content.filter((b) => typeof b?.text === 'string' && (b.type === undefined || b.type === 'text')).map((b) => b.text).join('');
}
// Anthropic API version header.  2023-06-01 is the current stable
// version; overridable so a future version bump is a config change,
// not a deploy.  Prompt caching is GA on this version — the old
// `anthropic-beta: prompt-caching-2024-07-31` header is no longer
// needed and has been dropped.
const ANTHROPIC_VERSION = process.env.LLMIDE_ANTHROPIC_VERSION || '2023-06-01';
// Pinned, no redirects (the key rides in x-api-key), capped: a long buffered reply or a whole SSE stream fits.
const ANTHROPIC_HOSTS = ['api.anthropic.com'];
const ANTHROPIC_MAX_BYTES = 32 * 1024 * 1024;

// Caller-supplied model ids reach us straight from the client's picker,
// which can also offer non-Anthropic options (Cursor/Copilot/Gemini) that
// would 404 against the Anthropic API. Accept only well-formed Claude ids;
// anything else (empty, stale, or a foreign provider) falls back to the
// default rather than failing the request. A regex (not a fixed list)
// keeps new Claude models working without a code change here.
const CLAUDE_MODEL_RE = /^claude-[a-z0-9.-]+$/;
// A provider the caller named cannot run (custom provider missing / disabled /
// keyless, keyless DeepSeek). Tagged so a route can tell "your provider
// config" from an upstream failure (ai-routes answers it 400 with this code,
// which the Mac's tier-routed Loop replay retries without the route). The
// messages are user-facing Settings hints, safe to return verbatim.
function providerUnavailable(message) {
  return Object.assign(new Error(message), { code: 'PROVIDER_UNAVAILABLE' });
}

function resolveModel(model) {
  // The picker can carry the SDK's 1M-context id ("claude-opus-5[1m]"); that
  // suffix is a Claude Code convention, not a Messages API model id, so the
  // direct-API path sends the base model.
  const base = typeof model === 'string' ? model.replace(/\[1m\]$/, '') : model;
  // A retired id (an old LLMIDE_MODEL, a saved setting) runs on its successor instead of failing at the API.
  return canonicalModel('anthropic', (typeof base === 'string' && CLAUDE_MODEL_RE.test(base)) ? base : DEFAULT_MODEL);
}

// Anthropic 529 "overloaded" responses usually clear within 5-30s. Retry
// transient capacity errors (529, 503) with the shared jittered backoff
// (providers/backoff.mjs) before bubbling up. Other errors (auth, 4xx, malformed
// JSON) throw on first attempt — masking those would hide real bugs.
// `jittered` is re-exported so the dispatcher keeps importing it from here.

// `claude -p --output-format json` prints one result object:
// { type: 'result', result: '<text>', is_error, usage, modelUsage, ... }.
// Returns { text, usage: [{ model, inputTokens, outputTokens, cacheReadTokens,
// cacheCreationTokens }] } — or null for anything else (an older CLI, a test
// fake printing plain text), so the caller keeps the raw stdout.
export function parseCliJsonResult(stdout) {
  const raw = String(stdout ?? '').trim();
  if (!raw.startsWith('{')) return null;
  let obj;
  try { obj = JSON.parse(raw); } catch { return null; }
  if (!obj || obj.type !== 'result' || typeof obj.result !== 'string') return null;
  const usage = extractCliUsage(obj);
  return { text: obj.result, usage };
}

export { jittered };

function isCliOverloaded(stderr) {
  if (typeof stderr !== 'string') return false;
  return /\b529\b|\boverloaded\b|\b503\b|\bservice unavailable\b/i.test(stderr);
}

// Redact the in-flight API key from any text before it is surfaced in an
// error message or written to stderr/logs. The Claude CLI and the
// Anthropic HTTP API can echo the key (e.g. "invalid x-api-key: sk-ant-…")
// in their diagnostics; without this a user-scoped key could leak into the
// server logs or be returned to a client in an error envelope. Also masks
// any other sk-ant-* token that happens to appear.
// Key-aware redaction for surfaced Anthropic error bodies. Delegates to the
// single shared implementation so this control can't drift per call site.
const redactKey = redactWithKey;

// Hard cap on prompt length passed to either the HTTP API or the
// CLI.  Server-level /generate-* routes also cap their inputs at
// ~500 k chars, but agent modules (planner, risk, meeting-agent,
// codegen) build their own prompts from KB context + transcript and
// previously had no cap — a hostile transcript could feed an
// unbounded prompt to execFile('claude', ['-p', prompt]) and exhaust
// the ARG_MAX / pipe buffer.  Keep the cap aligned with the server.
const MAX_PROMPT_CHARS = 500_000;

// Run Claude CLI with the caller's prompt.  The `userId` argument is
// optional — when provided we look up the user's stored
// `claude.apiKey` from the vault and inject it as ANTHROPIC_API_KEY,
// so multi-user deployments charge each user's own Anthropic account
// rather than the operator's CLI login.  When userId is omitted (or
// the user has no stored key) we fall back to the operator's CLI auth.
// One warn per (user, provider) per window when a routed call falls back.
const ROUTE_FALLBACK_WARN_MS = 10 * 60_000;
const routeFallbackWarned = new Map();

/**
 * How a ROUTED call's failure is handled — null: rethrow (no fallback);
 * 'paused': fall back, nothing remembered (the user's own usage cap on the
 * routed provider — an unusable route silently uses the default);
 * 'transient': fall back, skip the route ~60 s (429, 5xx after the
 * provider's own retries, network / socket timeout, a CLI that ran and
 * failed); 'broken': fall back, skip the route ~10 min (auth 401/403, 404,
 * a rejected model id, a CLI that cannot run, a provider that is not set up).
 *
 * Never falls back on: a cancelled request; a hang-breaker kill
 * (`err.killed` — re-running a call that already took 30 min is worse than
 * failing); a content 4xx (400/413/422 — the prompt itself was refused, a
 * real failure of a working route); runClaude's own argument errors.
 * Exported for tests.
 */
export function routeFailureClass(err, signal) {
  if (signal?.aborted || err?.name === 'AbortError') return null;
  if (err?.killed) return null;
  if (err?.usagePaused) return 'paused';
  if (/^runClaude:/.test(String(err?.message || ''))) return null;
  if (err?.code === 'PROVIDER_UNAVAILABLE' || err?.cliCantRun || err?.code === 'MODEL_REJECTED') return 'broken';
  const status = err?.status;
  if ([400, 413, 422].includes(status)) return null;
  if (status === 429 || status >= 500) return 'transient';
  if (typeof status === 'number') return 'broken';
  return 'transient';
}

function routeVia(userId, provider) {
  if (String(provider).startsWith('custom:')) return 'key';
  return providerApiKey(userId, provider) ? 'key' : 'cli';
}

/**
 * Run a prompt on the resolved provider (see runClaudeDirect below).
 *
 * `routeFallback` marks a TIER-ROUTED call (providers/tier-routing.mjs
 * routeOpts): it holds the caller's own default options (e.g. `{ model }`).
 * When the routed provider fails (see routeFailureClass) the route is marked
 * failed for (user, provider, model) — route-health.mjs, ~10 min broken /
 * ~60 s transient, also shown in the Settings status — and the call is
 * retried ONCE on that default (no provider, the fallback model). A route
 * already marked failed goes straight to the default, so a JSON-retry right
 * after a failure does not hit it again. Without `routeFallback` nothing
 * changes.
 *
 * `onModel(model, ran)` (optional) is told which model actually answered — the
 * routed one, or the fallback's after a fallback — so a caller that reports
 * "generated by" never names a model that did not run. `model` is the id as
 * requested (undefined = the deployment default); `ran` is `{ provider, model }`
 * resolved the way the call resolves them (the default id filled in, an
 * explicit `custom:<id>` kept rather than re-guessed from the model id). The
 * usage auto-fallback's same-provider model swap is not reflected.
 */
export async function runClaude(prompt, opts = {}) {
  const { routeFallback, onModel, ...rest } = opts;
  const report = (callOpts) => {
    try { onModel?.(callOpts.model, ranOn(callOpts)); } catch { /* reporting only */ }
  };
  if (!routeFallback || !rest.provider) {
    const out = await runClaudeDirect(prompt, rest);
    report(rest);
    return out;
  }
  const fallbackOpts = { ...rest, provider: undefined, model: routeFallback.model };
  const onDefault = async () => {
    const out = await runClaudeDirect(prompt, fallbackOpts);
    report(fallbackOpts);
    return out;
  };
  if (routeFailure(rest.userId, rest.provider, rest.model)) return onDefault();
  let out;
  try {
    out = await runClaudeDirect(prompt, rest);
  } catch (err) {
    const kind = routeFailureClass(err, rest.signal);
    if (!kind) throw err;
    if (kind !== 'paused') {
      markRouteFailed(rest.userId, rest.provider, rest.model, routeVia(rest.userId, rest.provider),
        { ttlMs: kind === 'transient' ? ROUTE_TRANSIENT_TTL_MS : ROUTE_BROKEN_TTL_MS });
    }
    const key = `${rest.userId || ''}|${rest.provider}|${rest.model || ''}`;
    const now = Date.now();
    if (now - (routeFallbackWarned.get(key) || 0) >= ROUTE_FALLBACK_WARN_MS) {
      routeFallbackWarned.set(key, now);
      log.warn('routing_route_failed_fallback', {
        userId: rest.userId, provider: rest.provider, model: rest.model, endpoint: rest.endpoint, kind,
        error: String(err?.message || err).slice(0, 200),
      });
    }
    return onDefault();
  }
  report(rest);
  return out;
}

// The provider + model a call with these options runs on — resolveClaudeCall's
// rule without its key lookup. Exported for a caller that must know the model
// before the call (the status meeting checks that one model's usage limits).
export function ranOn({ model, provider: explicitProvider }) {
  const explicitOk = typeof explicitProvider === 'string'
    && (PROVIDER_IDS.includes(explicitProvider) || /^custom:./.test(explicitProvider));
  const provider = explicitOk ? explicitProvider : resolveProvider(model);
  return { provider, model: (provider === 'anthropic' ? resolveModel(model) : model) ?? null };
}

async function runClaudeDirect(prompt, { userId, model, maxTokens, cacheTranscript, signal, provider: explicitProvider, images, endpoint, requestId, autoFallback = true, mcpConfig, cwd, warm = false, jsonSchema = null, promptRef = null } = {}) {
  if (typeof prompt !== 'string') {
    throw new Error('runClaude: prompt must be a string');
  }
  if (prompt.length > MAX_PROMPT_CHARS) {
    throw new Error(`runClaude: prompt too long (${prompt.length} > ${MAX_PROMPT_CHARS} chars)`);
  }
  // Optional vision input: an array of { mediaType, data(base64) }. Only the
  // Anthropic HTTP path below can carry image content blocks; the CLI and
  // other providers are text-only, so we fail loudly rather than drop them.
  const hasImages = Array.isArray(images) && images.length > 0;
  // Allow callers to pass a tighter max_tokens budget.
  // Meeting-agent question drafts only need ~512 tokens; using 8192
  // for every call over-spends on short structured outputs.
  // Default: 8192 (safe for planning, long-form agent replies).
  const resolvedMaxTokens = (Number.isFinite(maxTokens) && maxTokens > 0) ? maxTokens : 8192;

  // Proactive auto-fallback (opt-in). Before resolving the call, ask the usage
  // ledger which model in this provider's same-provider chain still has budget.
  // A `paused` chain (everything exhausted) stops here with a clear error; a
  // healthy/degraded chain swaps `model` to the resolved one. Off by default so
  // existing callers are unaffected; a resolver/db error never blocks the call.
  if (autoFallback && userId) {
    let decision = null;
    try {
      const prov = explicitProvider || resolveProvider(model);
      // preferModel = the caller's requested model — resolveUsageModel keeps it
      // when healthy and only steps down when it's over threshold / exhausted,
      // so a model the user picked in the composer isn't silently swapped unless
      // it's actually constrained.
      decision = resolveUsageModel(getDb(), userId, prov, new Date(), { preferModel: model });
    } catch { decision = null; }
    if (decision) {
      if (decision.status === 'paused') {
        const e = new Error(
          `All ${decision.provider} models have reached their usage limit.` +
          (decision.resetAt ? ` Resets ${decision.resetAt}.` : '')
        );
        e.usagePaused = true;
        throw e;
      }
      // Only override the caller's model when the chain is actually engaged
      // (a cap is set or a quota flag fired) — an inert chain leaves the choice
      // to the caller.
      if (decision.model && decision.engaged) model = decision.model;
    }
  }

  // Metering context threaded into the provider HTTP path.
  const meter = userId ? { userId, endpoint, requestId, prompt: promptRef } : undefined;

  // Multi-provider routing. An explicit provider (from the client picker)
  // wins — required for `custom`, whose model ids aren't prefix-routable;
  // otherwise infer from the model id. Anthropic keeps the hardened path
  // below (prompt caching, context-overflow retry, operator CLI fallback).
  const { provider, userScopedKey, apiKey, resolvedModel } = resolveClaudeCall({ userId, model, provider: explicitProvider });
  if (hasImages && (provider !== 'anthropic' || !apiKey)) {
    throw new Error('Image input requires an Anthropic API key configured for this account (Settings → Model Providers).');
  }
  if (provider !== 'anthropic') {
    // User-registered custom:<uuid> provider — resolve key + baseUrl via the
    // shared resolver (single source of truth with route.mjs's native loop).
    // The resolver also covers disabled/not-found/no-key with a surfacable
    // message, and degrades a bad vault key to no_key instead of throwing.
    // A provider-catalog connection (custom:cat-…) is completed through the multi-provider adapter: no
    // tools, and every request goes through the pinned fetch like a chat turn does.
    if (engineOf(provider) === 'adapter') {
      const { completeViaAdapter } = await import('./adapter-complete.mjs');
      return completeViaAdapter(provider, { userId, model, prompt, maxTokens: resolvedMaxTokens, signal, meter });
    }
    if (typeof provider === 'string' && provider.startsWith('custom:')) {
      const r = resolveCustomProviderDispatch(provider, userId);
      if (r.error) throw providerUnavailable(r.message);
      return completeViaApi(provider, { apiKey: r.apiKey, model, prompt, maxTokens: resolvedMaxTokens, baseUrl: r.baseUrl, signal, meter });
    }

    const key = providerApiKey(userId, provider);
    if (key) {
      if (provider === 'custom') {
        const baseUrl = customBaseUrl(userId);
        if (!baseUrl) throw providerUnavailable('No base URL configured for the custom provider. Add one in Settings → Model Providers.');
        return completeViaApi(provider, { apiKey: key, model, prompt, maxTokens: resolvedMaxTokens, baseUrl, signal, meter });
      }
      if (provider === 'deepseek') {
        return completeViaApi(provider, { apiKey: key, model, prompt, maxTokens: resolvedMaxTokens, baseUrl: DEFAULT_DEEPSEEK_BASE, signal, meter });
      }
      return completeViaApi(provider, { apiKey: key, model, prompt, maxTokens: resolvedMaxTokens, signal, meter });
    }
    // custom and deepseek have no CLI subscription mode; other providers fall
    // back to their logged-in CLI.
    if (provider === 'custom') {
      throw providerUnavailable('No API key configured for the custom provider. Add one in Settings → Model Providers.');
    }
    if (provider === 'deepseek') {
      throw providerUnavailable('No API key configured for DeepSeek. Add one in Settings → Model Providers.');
    }
    // `cwd` roots the provider's CLI in the caller's workspace. It matters
    // because codex/gemini are agents in their own right: given the project
    // directory they can read it to answer, and without one they inherit the
    // server's cwd and reason about the wrong tree. Anthropic ignores it —
    // that path runs `claude -p` with `--tools ''`, a pure completion.
    // `model` rides the CLI argv as `-m` (validated by cliModelId — an id it
    // refuses is omitted and the CLI runs its own default). A call with no
    // cwd runs in an isolated empty temp dir, never the server's tree.
    // `signal` reaches the spawn, so an aborted request kills the CLI and
    // frees its concurrency slot and temp dir. A CLI that cannot run at all
    // (PROVIDER_UNAVAILABLE + cliCantRun) marks the provider broken for this
    // user, so the Settings status stops offering the route — the Mac's
    // routed callers then retry without it on the 400 this becomes.
    let cliText;
    try {
      cliText = await runViaCli(provider, prompt, { cwd, model, signal });
    } catch (err) {
      if (err?.cliCantRun) markRouteFailed(userId, provider, model, 'cli');
      throw err;
    }
    // Meter the model the CLI was actually told to run — the request's own id
    // (NOT resolvedModel, which normalizes non-Claude ids to the Anthropic
    // default) when the flag was passed, else 'cli-default': naming a model
    // the CLI never received would make the ledger (and quota chains) lie.
    // NOTE: 'cli-default' rows therefore never count against a same-provider
    // quota chain (chains are keyed by real model ids) — by design: the
    // model that ran is unknown.
    meterUsage({ userId, provider, model: cliModelId(provider, model) || 'cli-default', source: 'cli', endpoint, requestId, prompt: promptRef });
    return cliText;
  }

  // A user-scoped key is one stored against this specific userId in the
  // vault.  When such a key is in play, the caller's intent is "bill
  // and quota against THIS user's Anthropic account" — silently
  // falling back to the operator CLI on HTTP failure would (a) charge
  // the wrong account and (b) sidestep the user's own quota/rate
  // limits.  Per-process ANTHROPIC_API_KEY is treated as operator
  // default and is allowed to fall back to the CLI like before.
  // (userScopedKey, apiKey, resolvedModel are set by resolveClaudeCall above.)

  if (apiKey) {
    // Build the messages array. When cacheTranscript is true, use
    // Anthropic's prompt caching: mark the large transcript block
    // with cache_control so repeated calls (notes → chat → re-generate)
    // reuse the cached tokenization. This cuts input token cost by
    // ~90% and reduces TTFT by 1-3s on long transcripts.
    // Prompt caching requires the content to be structured as an array
    // of content blocks (not a plain string).
    let messages;
    if (hasImages) {
      // Vision: text first, then each image as a base64 content block.
      messages = [{ role: 'user', content: [
        { type: 'text', text: prompt },
        ...images.map((img) => ({
          type: 'image',
          source: { type: 'base64', media_type: img.mediaType, data: img.data },
        })),
      ]}];
    } else if (cacheTranscript && prompt.includes('<<<BEGIN>>>')) {
      const splitIdx = prompt.indexOf('<<<BEGIN>>>');
      const systemPart = prompt.slice(0, splitIdx);
      const transcriptPart = prompt.slice(splitIdx);
      messages = [{ role: 'user', content: [
        { type: 'text', text: systemPart },
        { type: 'text', text: transcriptPart, cache_control: { type: 'ephemeral' } },
      ]}];
    } else {
      messages = [{ role: 'user', content: prompt }];
    }

    // HTTP path with backoff on transient 529/503.
    // attemptMaxTokens can be lowered mid-flight: a 400 caused by
    // input + max_tokens exceeding the context window is retried once
    // with a halved output budget (see overflow handling below).
    let attemptMaxTokens = resolvedMaxTokens;
    let overflowRetried = false;
    let truncationRetried = false;
    // Structured output (`output_config.format`): the API guarantees JSON that matches the caller's schema, so a
    // JSON job needs no "strict" re-ask. Direct Anthropic API only; the CLI path keeps the caller's own parsing.
    // Dropped for the rest of the call if the API rejects the schema, so a schema mistake never breaks the job.
    let schema = jsonSchema && typeof jsonSchema === 'object' ? jsonSchema : null;
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
      try {
        const response = await fixedHostFetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
            'x-api-key': apiKey,
            'anthropic-version': ANTHROPIC_VERSION,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            model: resolvedModel,
            max_tokens: attemptMaxTokens,
            messages,
            ...(schema ? { output_config: { format: { type: 'json_schema', schema } } } : {}),
          }),
          // Hang breaker only — see SOCKET_HANG_BREAKER_MS. This used to be a
          // 60 s ceiling, which cut off any completion that legitimately took
          // longer than a minute; it is now far above real work and exists
          // solely so a stalled edge can't wait forever. AbortError surfaces in
          // the catch below and is funnelled through the same retry path as a
          // transient 529/503. A caller-supplied `signal` (user cancellation) is
          // combined in and, per the catch, propagated rather than retried.
          signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(SOCKET_HANG_BREAKER_MS)])
            : AbortSignal.timeout(SOCKET_HANG_BREAKER_MS)
        }, { hosts: ANTHROPIC_HOSTS, maxBytes: ANTHROPIC_MAX_BYTES });

        // Capture Anthropic's API rate-limit headers for the live headroom gauge
        // (API-key mode only — absent on the CLI/subscription path). Best-effort.
        if (userId) {
          try { recordRateLimits(userId, { provider: 'anthropic', model: resolvedModel, headers: response.headers }); }
          catch { /* never break a model call */ }
        }

        if (response.ok) {
          const data = await response.json();
          // The reply's TEXT blocks, not content[0]: current models think by default, and a thinking block (empty
          // when its display is omitted) can come before the text.
          const text = responseText(data.content);
          const stopReason = data.stop_reason ?? null;
          if (data.usage) {
            // Structured usage line so operators can track token spend
            // and spot prompts creeping toward the context window. Every
            // answered call is metered, a refusal or a cut-off one included.
            log.info('runClaude usage', {
              model: resolvedModel, stopReason,
              inputTokens: data.usage.input_tokens, outputTokens: data.usage.output_tokens,
              cacheReadTokens: data.usage.cache_read_input_tokens ?? 0,
            });
            meterUsage({
              userId, provider: 'anthropic', model: resolvedModel, source: 'api', endpoint, requestId, prompt: promptRef,
              inputTokens: data.usage.input_tokens, outputTokens: data.usage.output_tokens,
              cacheReadTokens: data.usage.cache_read_input_tokens,
              cacheCreationTokens: data.usage.cache_creation_input_tokens,
            });
          }
          // A refusal is an answer, not content: never return its text as the result, never re-ask the CLI.
          if (stopReason === 'refusal') {
            const category = typeof data.stop_details?.category === 'string' ? ` (${data.stop_details.category})` : '';
            throw Object.assign(new Error(`The model declined this request${category}`), { code: 'MODEL_REFUSED', status: 422 });
          }
          // Cut off at the output limit (thinking counts toward it): one retry with twice the room, so a JSON
          // caller is not handed half an object to "repair" under the same limit.
          if (stopReason === 'max_tokens' && !truncationRetried && attemptMaxTokens < TRUNCATION_RETRY_MAX_TOKENS) {
            truncationRetried = true;
            attemptMaxTokens = Math.min(TRUNCATION_RETRY_MAX_TOKENS, attemptMaxTokens * 2);
            log.warn('runClaude output cut off at max_tokens, retrying with more room', { model: resolvedModel, maxTokens: attemptMaxTokens });
            continue;
          }
          if (text) {
            if (stopReason === 'max_tokens') log.warn('runClaude output is cut off at max_tokens', { model: resolvedModel, maxTokens: attemptMaxTokens });
            return text;
          }
          if (userScopedKey) {
            throw new Error('Anthropic API returned empty content for user-scoped key');
          }
          // Empty content on HTTP 200 is abnormal (stop_reason quirk or
          // extreme context pressure) — log loudly before the CLI
          // fallback so the condition is visible, not silent.
          log.warn('runClaude HTTP 200 with empty content, falling back to CLI', { model: resolvedModel, stopReason: data.stop_reason ?? null });
          break; // fall through to CLI for operator default
        }

        // Reactive fallback: a 429 on the Anthropic HTTP path flags this model
        // exhausted for its window so the next autoFallback resolve routes
        // around it. (Anthropic 429s aren't retried inline — they fall to CLI.)
        if (response.status === 429) meterQuota(userId, 'anthropic', resolvedModel);

        const transient = response.status === 529 || response.status === 503;
        if (transient && attempt < RETRY_DELAYS_MS.length) {
          const delay = jittered(RETRY_DELAYS_MS[attempt]);
          log.warn('runClaude retry', { attempt: attempt + 1, status: response.status, delayMs: delay });
          await sleep(delay);
          continue;
        }

        // 400s carry an explanation in the body. Two cases deserve
        // dedicated handling instead of a generic failure:
        //   - context overflow where max_tokens + input exceeds the
        //     window → retry once with a halved output budget;
        //   - model not found (retired/typo'd model id) → name the
        //     configured model in the error so the operator can fix
        //     LLMIDE_MODEL instead of chasing a generic 400.
        if (response.status === 400 || response.status === 404) {
          let bodyText = '';
          try { bodyText = (await response.text()).slice(0, 500); } catch { /* ignore */ }
          if (schema && /output_config|json_schema|schema|format/i.test(bodyText)) {
            schema = null;
            log.warn('runClaude structured-output schema rejected, retrying without it', { model: resolvedModel, detail: redactKey(bodyText.slice(0, 200), apiKey) });
            continue;
          }
          const overflow = /max_tokens|too long|context/i.test(bodyText);
          if (overflow && !overflowRetried && attemptMaxTokens > MIN_OVERFLOW_TOKENS) {
            overflowRetried = true;
            attemptMaxTokens = Math.max(MIN_OVERFLOW_TOKENS, Math.floor(attemptMaxTokens / 2));
            log.warn('runClaude context overflow, retrying with reduced max_tokens', { maxTokens: attemptMaxTokens });
            continue;
          }
          const modelRejected = /model/i.test(bodyText) && /not found|invalid|unknown|deprecat/i.test(bodyText);
          if (userScopedKey) {
            // `.status` lets a routed caller tell a content refusal (no
            // fallback) from a rejected model id (MODEL_REJECTED: the route
            // itself is wrong — fall back).
            throw Object.assign(new Error(modelRejected
              ? `Anthropic API rejected model '${resolvedModel}' (${response.status}): ${redactKey(bodyText.slice(0, 200), apiKey)} — check LLMIDE_MODEL`
              : `Anthropic API failed (${response.status}) for user-scoped key: ${redactKey(bodyText.slice(0, 200), apiKey)}`),
            { status: response.status, ...(modelRejected ? { code: 'MODEL_REJECTED' } : {}) });
          }
          const logFields = { status: response.status, detail: redactKey(bodyText.slice(0, 200), apiKey) };
          if (modelRejected) {
            log.error(`runClaude model '${resolvedModel}' rejected by API — check LLMIDE_MODEL; falling back to CLI`, logFields);
          } else {
            log.warn('runClaude HTTP API failed, falling back to CLI', logFields);
          }
          break;
        }

        if (userScopedKey) {
          let detail = '';
          try { detail = redactKey((await response.text()).slice(0, 200), apiKey); } catch { /* ignore */ }
          throw Object.assign(new Error(`Anthropic API failed (${response.status}) for user-scoped key${detail ? `: ${detail}` : ''}`),
            { status: response.status });
        }
        log.warn('runClaude HTTP API failed, falling back to CLI', { status: response.status });
        break;
      } catch (err) {
        // Caller's deadline fired mid-flight — propagate immediately.
        // Retrying with backoff or falling through to the CLI would
        // overrun the very loop deadline the signal exists to enforce.
        if (signal?.aborted) throw err;
        // A refusal is final on every path: the CLI would be asked the same thing under another account.
        if (err?.code === 'MODEL_REFUSED') throw err;
        // AbortSignal.timeout fires a DOMException named 'TimeoutError'
        // (also surfaced as AbortError in some runtimes). Treat the
        // 60 s ceiling as a transient failure and retry with backoff,
        // matching the 529/503 path above.
        const isAbort = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
        if (isAbort && attempt < RETRY_DELAYS_MS.length) {
          const delay = jittered(RETRY_DELAYS_MS[attempt]);
          log.warn('runClaude retry', { attempt: attempt + 1, reason: 'abort', delayMs: delay });
          await sleep(delay);
          continue;
        }
        if (userScopedKey) {
          throw err;
        }
        log.warn('runClaude HTTP API threw error, falling back to CLI', { error: redactKey(err.message, apiKey) });
        break;
      }
    }
  }

  // CLI path with backoff on stderr-detected overload.
  // Don't start (or continue) the CLI fallback once the caller's deadline
  // has passed — a fresh `claude` spawn would overrun it.
  if (signal?.aborted) throw new Error('runClaude: deadline reached before CLI fallback');
  let lastError;
  // The same schema on the CLI path: `--json-schema` makes `claude -p` return the validated JSON as its result
  // (confirmed against a real run, with `--tools ''`). An older `claude` without the flag fails naming it; the
  // schema is then dropped for the rest of the call, as on the API path.
  let cliSchema = jsonSchema && typeof jsonSchema === 'object' ? jsonSchema : null;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      // Pass a minimal allowlist rather than spreading all of process.env.
      // Spreading the full env exposes every secret the server was started
      // with (JWT_SECRET, LLMIDE_VAULT_KEY, DB path, etc.) to the Claude CLI
      // subprocess and any logging it performs. minimalCliEnv() owns that
      // allowlist (shared with the provider CLI paths); here we add the two
      // Anthropic-specific extras (base URL + the resolved key, when present).
      // Empty values are stripped by minimalCliEnv.
      const env = minimalCliEnv({
        ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL || '',
        ...(apiKey ? { ANTHROPIC_API_KEY: apiKey } : {}),
      });
      // spawnCli is the single source of truth for HOW `claude` is invoked:
      // `--strict-mcp-config` (no --mcp-config) loads zero MCP servers so a
      // cold spawn skips booting every configured MCP server (the dominant
      // per-call cost), and `--tools ''` disables built-in tools so `claude -p`
      // behaves as a single text completion instead of a full autonomous agent
      // (which on a heavy prompt would read files / web-fetch / shell out to
      // `gh` — work that blew past CLAUDE_TIMEOUT_MS and surfaced as a 502).
      // This server runs its own tool loop, so the CLI must answer, not act.
      // spawnCli also closes the child's stdin (else the CLI blocks ~3s on
      // piped input and warns on stderr) and forwards `signal` so an in-flight
      // call is killed when the caller's deadline fires.
      const schemaArgs = cliSchema ? ['--json-schema', JSON.stringify(cliSchema)] : [];
      const { stdout } = await spawnCli('anthropic', prompt, {
        env,
        timeoutMs: CLAUDE_TIMEOUT_MS,
        signal,
        // When mcpConfig is present ({ mcpConfigJson }), register the user's
        // enabled+consented MCP servers via `--mcp-config` and allow mcp__*
        // tools; otherwise buildAnthropicCliArgs returns today's exact argv
        // (--strict-mcp-config, zero servers) — no behavior change for the
        // common no-MCP case. SP1: MCP reaches the CLI fallback only; the
        // Anthropic HTTP API (the fetch branch above) cannot carry
        // --mcp-config, so this argsOverride is deliberately NOT applied there.
        // `--output-format json` makes the CLI report its own token usage
        // (these calls — the mode classifier, memory extraction, nested
        // agent hops — used to land in the ledger as runs with no tokens at
        // all). parseCliJsonResult falls back to the raw text for anything
        // that isn't the JSON result object.
        // Warm pool (classifier only): same argv, same env, same user → an
        // idle `claude` already running answers; see providers/warm-cli-pool.mjs.
        warm,
        userId,
        args: [...schemaArgs, '--output-format', 'json', ...buildAnthropicCliArgs(prompt, mcpConfig, resolvedModel)],
      });
      const parsed = parseCliJsonResult(stdout);
      meterUsage({
        userId, provider: 'anthropic', model: resolvedModel, source: 'cli', endpoint, requestId, prompt: promptRef,
        ...(parsed?.usage?.length ? {
          inputTokens: parsed.usage.reduce((n, u) => n + u.inputTokens, 0),
          outputTokens: parsed.usage.reduce((n, u) => n + u.outputTokens, 0),
          cacheReadTokens: parsed.usage.reduce((n, u) => n + u.cacheReadTokens, 0),
          cacheCreationTokens: parsed.usage.reduce((n, u) => n + u.cacheCreationTokens, 0),
        } : {}),
      });
      return parsed ? parsed.text : stdout;
    } catch (err) {
      if (err.code === 'ENOENT') {
        throw new Error('Claude CLI not found. Install: npm install -g @anthropic-ai/claude-code');
      }
      if (cliSchema && /json-schema|unknown option|schema/i.test(`${err.stderr ?? ''} ${err.stdout ?? ''} ${err.message ?? ''}`)) {
        cliSchema = null;
        log.warn('runClaude CLI rejected --json-schema, retrying without it');
        attempt -= 1; // not a retry of the work: the same call, minus the flag
        continue;
      }
      const e = new Error(`Claude error: ${formatCliSpawnError(err, { bin: err.bin || 'claude', apiKey })}`);
      // A hang-breaker kill must not be re-run on a route fallback.
      if (err.killed) e.killed = true;
      e.overloaded = isCliOverloaded(err.stderr) || isCliOverloaded(err.stdout);
      lastError = e;
      if (e.overloaded && attempt < RETRY_DELAYS_MS.length) {
        const delay = jittered(RETRY_DELAYS_MS[attempt]);
        log.warn('runClaude CLI retry', { attempt: attempt + 1, reason: 'overloaded', delayMs: delay });
        await sleep(delay);
        continue;
      }
      throw e;
    }
  }
  throw lastError;
}

/**
 * Streaming variant of runClaude. Calls `onChunk(text)` for each text
 * delta as it arrives from the Anthropic API. Returns the full
 * concatenated text when done.
 *
 * Falls back gracefully:
 *   - No API key → CLI (buffered, single onChunk at end)
 *   - Transient 529/503 → one retry, then CLI fallback
 *   - Non-transient API error → CLI fallback (operator key only)
 *   - `signal` aborted → reader cancelled, partial text returned
 */
export async function runClaudeStream(prompt, { userId, model, maxTokens, cacheTranscript, onChunk, signal, provider: explicitProvider, routeFallback } = {}) {
  if (typeof onChunk !== 'function') {
    return runClaude(prompt, { userId, model, maxTokens, cacheTranscript, provider: explicitProvider, routeFallback, signal });
  }
  if (typeof prompt !== 'string') throw new Error('runClaudeStream: prompt must be a string');
  if (prompt.length > MAX_PROMPT_CHARS) throw new Error(`runClaudeStream: prompt too long`);

  const resolvedMaxTokens = (Number.isFinite(maxTokens) && maxTokens > 0) ? maxTokens : 8192;

  // Shared key-lookup + provider-routing (same order as runClaude).
  const { provider: streamProvider, userScopedKey, apiKey, resolvedModel } = resolveClaudeCall({ userId, model, provider: explicitProvider });

  // Helper: buffered fallback via runClaude. Delivers the entire result
  // as a single chunk so the caller still gets onChunk() called. `signal`
  // reaches the CLI spawn so a cancelled turn kills the child, and no chunk
  // is delivered once the caller has aborted.
  const fallbackBuffered = async () => {
    // A routed call keeps its one retry on the caller's default (routeFallback), as on the buffered path.
    const result = await runClaude(prompt, { userId, model, maxTokens, cacheTranscript, provider: explicitProvider, routeFallback, signal });
    if (!signal?.aborted) onChunk(result);
    return result;
  };

  // Non-Anthropic models have no streaming adapter yet — route them
  // through the buffered path (runClaude → provider HTTP), delivered as a
  // single chunk. An explicit non-anthropic provider (e.g. "custom", which
  // isn't prefix-routable) also takes this path. Without this, the streaming
  // code below would send a foreign id to the Anthropic API.
  if (streamProvider !== 'anthropic') return fallbackBuffered();

  if (!apiKey) return fallbackBuffered();

  // Build messages (same caching logic as runClaude).
  let messages;
  if (cacheTranscript && prompt.includes('<<<BEGIN>>>')) {
    const splitIdx = prompt.indexOf('<<<BEGIN>>>');
    const systemPart = prompt.slice(0, splitIdx);
    const transcriptPart = prompt.slice(splitIdx);
    messages = [{ role: 'user', content: [
      { type: 'text', text: systemPart },
      { type: 'text', text: transcriptPart, cache_control: { type: 'ephemeral' } },
    ]}];
  } else {
    messages = [{ role: 'user', content: prompt }];
  }

  // Retry once on transient 529/503, then fall back to buffered.
  for (let attempt = 0; attempt < 2; attempt++) {
    if (signal?.aborted) throw new Error('runClaudeStream: aborted');
    let response;
    try {
      response = await fixedHostFetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': ANTHROPIC_VERSION,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: resolvedModel,
          max_tokens: resolvedMaxTokens,
          stream: true,
          messages,
        }),
        // Was a 90 s total cap, which killed any stream that ran longer than a
        // minute and a half — a work deadline in all but name. Hang breaker only.
        signal: signal || AbortSignal.timeout(SOCKET_HANG_BREAKER_MS),
      }, { hosts: ANTHROPIC_HOSTS, maxBytes: ANTHROPIC_MAX_BYTES });
    } catch (err) {
      // Network error or abort — fall back to buffered, unless the caller cancelled.
      if (signal?.aborted) throw err;
      if (userScopedKey) throw err;
      log.warn('runClaudeStream fetch threw, falling back to buffered', { error: err?.message });
      return fallbackBuffered();
    }

    if (response.ok) {
      return _readAnthropicStream(response, onChunk, signal, (u) => meterUsage({
        userId, provider: 'anthropic', model: resolvedModel, source: 'api', ...u,
      }));
    }

    const transient = response.status === 529 || response.status === 503;
    if (transient && attempt === 0) {
      const delay = jittered(2_000);
      log.warn('runClaudeStream retry', { status: response.status, delayMs: delay });
      await sleep(delay);
      continue;
    }

    let detail = '';
    try { detail = redactKey((await response.text()).slice(0, 300), apiKey); } catch { /* */ }
    // Context overflow: the buffered path can recover (runClaude retries
    // with a halved output budget), so route BOTH key types through it
    // instead of failing the stream. The user key stays in play —
    // fallbackBuffered passes the same userId through to runClaude.
    if (response.status === 400 && /max_tokens|too long|context/i.test(detail)) {
      log.warn('runClaudeStream context overflow, retrying via buffered path', { status: response.status });
      return fallbackBuffered();
    }
    if (userScopedKey) {
      throw new Error(`Anthropic streaming failed (${response.status})${detail ? `: ${detail}` : ''}`);
    }
    log.warn('runClaudeStream API failed, falling back to buffered', { status: response.status });
    return fallbackBuffered();
  }

  // Should not reach here, but just in case.
  return fallbackBuffered();
}

/**
 * Provider-agnostic streaming entry point for a single "final answer" model
 * call (used by /code-assist's synthesis turn — NOT the agent loop's
 * intermediate delegate/tool-call turns, which stay on plain `runClaude`).
 * Tries, in order:
 *   1. Direct Anthropic API streaming (`runClaudeStream`, unchanged — already
 *      streams for real when a personal API key is configured).
 *   2. CLI incremental streaming (`spawnCliStream`) for the resolved provider.
 *   3. Fully-buffered `runClaude`, delivered as ONE `onChunk` call — the
 *      guaranteed fallback, so this function can never be worse than the
 *      pre-streaming behavior.
 * Images or any provider `runClaude` itself routes to a non-Anthropic HTTP
 * API (custom/deepseek) skip straight to the buffered path — those cases
 * don't need real-time streaming for this feature and reusing `runClaude`'s
 * already-hardened routing avoids duplicating its retry/fallback logic.
 *
 * `_testSpawnCliStream`/`_testRunClaude` are test seams only — real callers
 * never pass them; production code always uses the real `spawnCliStream`/
 * `runClaude`.
 */
export async function streamModelReply(prompt, {
  userId, model, maxTokens, cacheTranscript, onChunk, signal,
  provider: explicitProvider, images, tools, mcpConfig, endpoint,
  _testSpawnCliStream, _testRunClaude,
} = {}) {
  const runBuffered = _testRunClaude || runClaude;
  const doSpawnCliStream = _testSpawnCliStream || spawnCliStream;

  if (Array.isArray(images) && images.length > 0) {
    const text = await runBuffered(prompt, { userId, model, maxTokens, cacheTranscript, signal, provider: explicitProvider, images, tools, mcpConfig });
    if (typeof onChunk === 'function') onChunk(text);
    return text;
  }

  const { provider, apiKey, resolvedModel } = resolveClaudeCall({ userId, model, provider: explicitProvider });

  if (provider === 'anthropic' && apiKey) {
    // Direct-API path already streams for real — unmodified. SP1: the
    // Anthropic HTTP API can't carry --mcp-config, so mcpConfig is
    // deliberately dropped here (same scoping as runClaude's HTTP branch).
    return runClaudeStream(prompt, { userId, model, maxTokens, cacheTranscript, onChunk, signal, provider: explicitProvider });
  }

  if (provider === 'anthropic' || provider === 'openai' || provider === 'google') {
    let deliveredAnyChunk = false;
    const wrappedOnChunk = typeof onChunk === 'function'
      ? (text) => { deliveredAnyChunk = true; onChunk(text); }
      : undefined;
    // mcpConfig only means anything for the anthropic CLI's own argv shape
    // (buildAnthropicCliArgs); openai/google keep their default argv.
    const argsOverride = provider === 'anthropic' ? buildAnthropicCliArgs(prompt, mcpConfig, model) : undefined;
    try {
      // apiKey is never truthy here for the anthropic case — if it were, the
      // direct-API branch above would already have returned. No provider's
      // CLI needs ANTHROPIC_API_KEY injected via this path.
      const { stdoutText, usage } = await doSpawnCliStream(provider, prompt, { env: minimalCliEnv(), signal, onChunk: wrappedOnChunk, argsOverride });
      // The claude stream's terminal result line reports the turn's tokens
      // (the same numbers the buffered `--output-format json` path meters).
      // The codex/gemini parsers yield text only, and a claude stream that
      // ended without a result line has none either — then the turn total
      // must know a call went unmetered or it reports the side calls alone.
      if (provider === 'anthropic' && usage?.length) {
        meterUsage({
          userId, provider: 'anthropic', model: resolvedModel, source: 'cli', endpoint,
          inputTokens: usage.reduce((n, u) => n + u.inputTokens, 0),
          outputTokens: usage.reduce((n, u) => n + u.outputTokens, 0),
          cacheReadTokens: usage.reduce((n, u) => n + u.cacheReadTokens, 0),
          cacheCreationTokens: usage.reduce((n, u) => n + u.cacheCreationTokens, 0),
        });
      } else {
        noteUnmeteredModelCall();
      }
      return stdoutText;
    } catch (err) {
      if (deliveredAnyChunk) {
        // Some of the reply already reached the caller before the stream
        // failed — falling back to buffered would deliver the WHOLE text
        // again on top of those partial chunks (this codebase's chunk
        // consumers only ever append, never replace), producing duplicated,
        // garbled output. Worse than doing nothing, so propagate the error
        // instead of masking it with a "fallback."
        throw err;
      }
      log.warn('streamModelReply CLI stream failed before delivering anything, falling back to buffered', { provider, error: err?.message });
      // Fall through to the buffered path below — safe here because nothing
      // has been shown to the user yet.
    }
  }

  const text = await runBuffered(prompt, { userId, model, maxTokens, cacheTranscript, signal, provider: explicitProvider, tools, mcpConfig });
  if (typeof onChunk === 'function') onChunk(text);
  return text;
}

/** Parse an Anthropic SSE stream and call onChunk for each text delta. */
async function _readAnthropicStream(response, onChunk, signal, onUsage) {
  let fullText = '';
  // Usage arrives in `message_start` (input + cache) and `message_delta`
  // (cumulative output); reported once the stream completes.
  const usage = { inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheCreationTokens: null };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  // If the caller's signal fires, cancel the reader so we stop
  // consuming tokens from the Anthropic API.
  const onAbort = () => {
    reader.cancel().catch((err) => {
      // A failed cancel can leak the socket — surface it instead of
      // swallowing so FD-exhaustion shows up in logs.
      log.warn('runClaudeStream reader cancel failed', { error: err?.message });
    });
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const events = buffer.split('\n\n');
      buffer = events.pop() || '';

      for (const event of events) {
        if (signal?.aborted) break;
        if (!event.trim()) continue;
        const dataLine = event.split('\n').find(l => l.startsWith('data: '));
        if (!dataLine) continue;
        const jsonStr = dataLine.slice(6);
        if (jsonStr === '[DONE]') continue;

        try {
          const parsed = JSON.parse(jsonStr);
          if (parsed.type === 'content_block_delta' && parsed.delta?.text) {
            fullText += parsed.delta.text;
            onChunk(parsed.delta.text);
          }
          if (parsed.type === 'message_start' && parsed.message?.usage) {
            const u = parsed.message.usage;
            usage.inputTokens = u.input_tokens ?? null;
            usage.outputTokens = u.output_tokens ?? usage.outputTokens;
            usage.cacheReadTokens = u.cache_read_input_tokens ?? null;
            usage.cacheCreationTokens = u.cache_creation_input_tokens ?? null;
          }
          if (parsed.type === 'message_delta' && parsed.usage?.output_tokens != null) {
            usage.outputTokens = parsed.usage.output_tokens;
          }
          // Anthropic sends an error event when something goes wrong
          // mid-stream (e.g. context window exceeded).
          if (parsed.type === 'error') {
            throw new Error(`Anthropic stream error: ${parsed.error?.message || JSON.stringify(parsed.error)}`);
          }
        } catch (e) {
          // Propagate real errors; skip JSON parse failures.
          if (e instanceof SyntaxError) continue;
          throw e;
        }
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }

  if (!fullText) {
    throw new Error('Anthropic streaming returned no content');
  }
  try { onUsage?.(usage); } catch { /* metering must never break a reply */ }
  return fullText;
}

function safeLookupApiKey(userId) {
  try {
    return getSecret(getDb(), userId, 'claude.apiKey');
  } catch (err) {
    if (isVaultError(err)) throw claudeKeyUnreadable(err); // a stored key: never silently swap credentials
    return null;
  }
}

/**
 * Resolve the provider, API key, and model for a Claude call.  Shared by
 * runClaude and runClaudeStream so the lookup + fallback order is defined
 * in exactly one place.
 *
 * Returns:
 *   { provider, userScopedKey, apiKey, resolvedModel }
 *
 * `provider`      — the effective provider id ('anthropic', 'openai', …)
 * `userScopedKey` — the key stored in the vault for this userId, or null.
 *                   When non-null the caller MUST NOT silently fall back to
 *                   the operator CLI — the user's own Anthropic account is
 *                   in play.
 * `apiKey`        — userScopedKey ?? process.env.ANTHROPIC_API_KEY, or null.
 * `resolvedModel` — validated model id (falls back to DEFAULT_MODEL).
 */
function resolveClaudeCall({ userId, model, provider: explicitProvider }) {
  // A user-registered `custom:<uuid>` is honoured as given (case preserved —
  // the registry is keyed by the Mac's exact id); its model ids are not
  // prefix-routable, so dropping it sent tier-routed calls to Anthropic.
  const explicitOk = typeof explicitProvider === 'string'
    && (PROVIDER_IDS.includes(explicitProvider) || /^custom:./.test(explicitProvider));
  const provider = explicitOk ? explicitProvider : resolveProvider(model);
  // A decision-only provider (jev) never answers a prompt — refuse here, the
  // one resolver runClaude / runClaudeStream / streamModelReply all share,
  // before any key lookup or spawn.
  assertChatProvider(provider);
  const userScopedKey = userId ? safeLookupApiKey(userId) : null;
  const apiKey = userScopedKey || process.env.ANTHROPIC_API_KEY;
  const resolvedModel = provider === 'anthropic' ? resolveModel(model) : model;
  return { provider, userScopedKey, apiKey, resolvedModel };
}

export function tryParseJSON(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) s = fence[1].trim();
  const first = s.indexOf('{');
  const lastBrace = s.lastIndexOf('}');
  const firstBracket = s.indexOf('[');
  const lastBracket = s.lastIndexOf(']');
  // Pick whichever delimiter pair encloses more content — handles both
  // top-level objects and arrays without a separate code path.
  const objSpan = first !== -1 && lastBrace > first ? lastBrace - first : -1;
  const arrSpan = firstBracket !== -1 && lastBracket > firstBracket ? lastBracket - firstBracket : -1;
  if (objSpan < 0 && arrSpan < 0) return null;
  const slice = arrSpan > objSpan
    ? s.slice(firstBracket, lastBracket + 1)
    : s.slice(first, lastBrace + 1);
  try { return JSON.parse(slice); } catch { return null; }
}

const LANGUAGE_NAMES = {
  ja: 'Japanese', en: 'English', 'en-US': 'English', 'en-GB': 'English',
  'zh-CN': 'Simplified Chinese', 'zh-TW': 'Traditional Chinese',
  ko: 'Korean', hi: 'Hindi', 'ne-NP': 'Nepali',
  es: 'Spanish', fr: 'French', de: 'German',
  'pt-BR': 'Brazilian Portuguese', it: 'Italian', ru: 'Russian',
  ar: 'Arabic', th: 'Thai', vi: 'Vietnamese', id: 'Indonesian',
  ms: 'Malay', tl: 'Filipino',
};

const langName = (code) => {
  const base = code.split('-')[0];
  if (Object.hasOwn(LANGUAGE_NAMES, code)) return LANGUAGE_NAMES[code];
  return Object.hasOwn(LANGUAGE_NAMES, base) ? LANGUAGE_NAMES[base] : null;
};

export function languageDirective(code) {
  if (typeof code !== 'string') return { name: null, line: '' };
  const name = langName(code);
  if (!name) return { name: null, line: '' };
  return {
    name,
    line: `Write all string VALUES (titles, descriptions, owner, riskReason, etc.) in ${name}. JSON KEYS stay exactly as shown. Do not translate code identifiers, file paths, or quotes from the transcript.`,
  };
}

/// Prose-shaped variant of `languageDirective` for endpoints whose
/// LLM output is markdown / freeform text instead of JSON.  Same
/// LANGUAGE_NAMES table; the directive sentence is what differs.
/// Used by /generate-notes, /chat, /generate-questions, etc.
export function resolveLanguage(raw) {
  if (typeof raw !== 'string') return { name: null, directive: '' };
  const code = raw.trim();
  if (!code) return { name: null, directive: '' };
  const name = langName(code);
  if (!name) return { name: null, directive: '' };
  return {
    name,
    directive: `Write your entire response in ${name}. All headings, bullet points, proper names transliterated as needed, and examples must be in ${name}. Do not translate the transcript itself; quote it verbatim where quoting.`,
  };
}

// Compact a KB context block down to a budget so the prompt stays under
// Claude's effective context.  Each row contributes its title + the
// first ~200 chars of body.  Rows are presented as a markdown bullet
// list with a kind tag — the LLM can reference them by index.
export function formatContext(label, rows, perRow = 200, max = 8) {
  if (!Array.isArray(rows) || rows.length === 0) return '';
  const trimmed = rows.slice(0, max).map((r, i) => {
    const body = (r.body || '').replace(/\s+/g, ' ').slice(0, perRow);
    const title = (r.title || '').replace(/\s+/g, ' ').slice(0, 200);
    return `  ${i + 1}. [${r.kind}] ${title}${body ? ` — ${body}` : ''}`;
  });
  return `### ${label}\n${trimmed.join('\n')}\n`;
}
