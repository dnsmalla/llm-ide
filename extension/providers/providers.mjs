// Multi-provider model routing.
//
// `providers/runtime.mjs` keeps the hardened Anthropic HTTP + CLI path. This
// module adds the model→provider routing plus OpenAI and Google HTTP
// adapters so the same agent prompts can run against whichever provider a
// user has configured. Credentials per provider come from the vault
// (`<provider>.apiKey`) with an operator env fallback; when no key is set
// the caller can fall back to that provider's locally-logged-in CLI
// ("subscription mode" — same auth the claude/codex/gemini CLIs use).

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { lookup } from 'node:dns/promises';
import { getSecret } from '../server/vault.mjs';
import { ipRefusal } from '../server/ip-classifier.mjs';
import { makePinnedFetch } from '../server/pinned-fetch.mjs';
import { getCustomProvider } from '../server/custom-providers.mjs';
import { getDb } from '../kb/db.mjs';
import { config } from '../core/config.mjs';
import { logger } from '../core/logger.mjs';
import { resolveClaudeExecutable, CLAUDE_INSTALL_MESSAGE } from './claude-path.mjs';
import { RETRY_DELAYS_MS, sleep, jittered } from './backoff.mjs';
import { Semaphore } from '../core/semaphore.mjs';
import { recordUsage, estimateTurnCostUsd, flagQuota, recordRateLimits, resolveModel as resolveUsageModel, noteUnmeteredModelCall } from '../kb/usage.mjs';
import { recordActivity } from '../kb/activity.mjs';
import { redactWithKey } from '../core/redact-secrets.mjs';
import { isWarmCliEnabled, spawnWithWarm } from './warm-cli-pool.mjs';

// Throttle fallback activity events to one per (user, provider, fromModel) per
// 10 min, so a sustained quota-exhaustion loop doesn't flood the feed.
const _fallbackNotified = new Map();
function shouldNotifyFallback(userId, provider, fromModel) {
  const key = `${userId}::${provider}::${fromModel}`;
  const now = Date.now();
  const last = _fallbackNotified.get(key) || 0;
  if (now - last < 10 * 60_000) return false;
  _fallbackNotified.set(key, now);
  return true;
}

const log = logger.child({ component: 'providers' });

// Per-provider config: vault key name, operator env fallback, and the CLI
// binary used for subscription (no-key) mode.
export const PROVIDERS = {
  anthropic: { vaultKey: 'claude.apiKey',    env: 'ANTHROPIC_API_KEY',   cli: 'claude' },
  openai:    { vaultKey: 'openai.apiKey',    env: 'OPENAI_API_KEY',      cli: 'codex'  },
  google:    { vaultKey: 'google.apiKey',    env: 'GOOGLE_API_KEY',      cli: 'gemini' },
  deepseek:  { vaultKey: 'deepseek.apiKey',  env: 'DEEPSEEK_API_KEY',    cli: null     },
  glm:       { vaultKey: 'glm.apiKey',       env: 'GLM_API_KEY',         cli: null     },
  // Generic OpenAI-compatible endpoint — covers OpenRouter, Ollama/LM Studio
  // (local), Mistral, Together, etc. The base URL is user-supplied
  // (vault `custom.baseUrl`); it is NOT id-prefix routable, so callers must
  // select it explicitly (the picker passes provider="custom").
  custom:    { vaultKey: 'custom.apiKey',    env: 'OPENAI_COMPAT_API_KEY', cli: null  },
  // Jev (jev-ai.pro) is a hosted DECISION API, not a chat model: it answers
  // structured yes/no / pick-one / score questions about given material and
  // returns calibrated probabilities. It is reachable ONLY through the
  // `decide` path (providers/jev.mjs ← llm_agent/tools/decide.mjs); every
  // chat/completion dispatch that names it is refused with
  // DECISION_ONLY_MESSAGE (assertChatProvider) — see the guards in
  // runtime.mjs resolveClaudeCall, completeViaApi
  // and llm_agent/sdk/engine.mjs, plus the tier resolver's `decision_only`.
  jev:       { vaultKey: 'jev.apiKey',       env: 'JEV_AI_API_KEY',      cli: null,  decisionOnly: true },
};

export const PROVIDER_IDS = Object.keys(PROVIDERS);

// The user-facing refusal for a chat/completion call that names a
// decision-only provider. One string so every guard reads the same.
export const DECISION_ONLY_MESSAGE =
  "Jev is a decision provider — it can't answer chat; use it for the Decisions role.";

/** True for a provider that only serves the `decide` path (today: jev). */
export function isDecisionOnlyProvider(provider) {
  return typeof provider === 'string' && PROVIDERS[provider]?.decisionOnly === true;
}

/**
 * Throw when `provider` cannot answer a chat/completion call. Tagged
 * PROVIDER_UNAVAILABLE (+ `decisionOnly`) so /code-assist answers the same
 * 400 a misconfigured provider gets — the Mac's tier-routed callers then
 * retry once without the route — instead of a generic 502.
 */
export function assertChatProvider(provider) {
  if (!isDecisionOnlyProvider(provider)) return;
  throw Object.assign(new Error(DECISION_ONLY_MESSAGE), { code: 'PROVIDER_UNAVAILABLE', decisionOnly: true });
}

const DEFAULT_OPENAI_BASE = 'https://api.openai.com/v1';
// DeepSeek's API root. Exported because the same literal was otherwise
// re-typed at every call site (runtime.mjs's completeViaApi call,
// the removed classic native loop's base) — one of which is how this
// constant ended up declared-but-unused in the first place.
export const DEFAULT_DEEPSEEK_BASE = 'https://api.deepseek.com';

// ── SSRF guard ────────────────────────────────────────────────────────
//
// Custom base URLs are user-supplied and must not be forwarded to
// internal/private addresses. We require HTTPS and block:
//   • loopback:    127.0.0.0/8, ::1, localhost
//   • link-local:  169.254.0.0/16, fe80::/10
//   • RFC-1918:    10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16

/**
 * Throw a clear Error if `url` is not safe to use as a custom base URL.
 * Rules: https only, no query or fragment, hostname not localhost, and an IP
 * literal in ANY spelling (IPv4-mapped IPv6, hex, decimal, ULA, link-local, …)
 * must be a public address: the one classifier in server/ip-classifier.mjs.
 */
export function assertSafeBaseUrl(url) {
  let parsed;
  try { parsed = new URL(url); } catch {
    throw new Error(`SSRF guard: invalid base URL: ${url}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`SSRF guard: base URL must use https: (got ${parsed.protocol})`);
  }
  if (/[?#]/.test(String(url))) throw new Error('SSRF guard: base URL must not contain a query string or fragment');
  const hostname = parsed.hostname.toLowerCase();
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    throw new Error('SSRF guard: base URL hostname must not be localhost');
  }
  const why = ipRefusal(hostname, { allowPrivate: false });
  if (why) throw new Error(`SSRF guard: base URL resolves to a private/loopback address: ${why}`);
}

/**
 * Full SSRF guard for a base URL that is about to be fetched: the synchronous
 * literal checks above PLUS a DNS-resolution check that rejects a hostname
 * whose A/AAAA record points at a private/loopback/link-local address (the
 * "domain → internal IP" attack the literal regex can't catch). Call this at
 * EVERY network entry point, not just the vault setter — the verify route
 * forwards a raw, user-supplied baseUrl straight to fetch.
 *
 * Residual: this doesn't pin the connection to the validated IP, so a rebind
 * between this lookup and fetch's own resolution isn't fully closed; it does
 * block the practical static-resolution case. Full pinning would need a custom
 * agent/socket (cf. email-source.mjs resolveSafeHost).
 */
export async function assertSafeBaseUrlResolved(url) {
  assertSafeBaseUrl(url);                          // protocol + literal-IP checks
  const { hostname } = new URL(url);
  let addrs;
  try { addrs = await lookup(hostname, { all: true }); }
  catch { return; }                                // unresolvable → fetch will error; not an SSRF path
  for (const { address } of addrs) {
    const why = ipRefusal(String(address), { allowPrivate: false });
    if (why) throw new Error(`SSRF guard: base URL host ${hostname} resolves to a private/loopback address: ${why}`);
  }
}

// Base URL for the custom OpenAI-compatible provider: user's vault value
// first, then an operator env fallback. Trailing slashes stripped. null when
// unset (the caller then reports "configure a base URL").
// Always validated against the SSRF guard before returning.
export function customBaseUrl(userId) {
  let url = null;
  if (userId) {
    try { url = getSecret(getDb(), userId, 'custom.baseUrl') || null; } catch { url = null; }
  }
  url = url || process.env.LLMIDE_OPENAI_COMPAT_BASE_URL || null;
  if (!url) return null;
  const stripped = url.replace(/\/+$/, '');
  assertSafeBaseUrl(stripped);
  return stripped;
}

// Map a model id to its provider. A regex per family (not a fixed list)
// keeps new models working without a code change here. Unknown / blank →
// anthropic, the historical default.
export function resolveProvider(model) {
  const m = typeof model === 'string' ? model.trim().toLowerCase() : '';
  if (/^custom:/.test(m)) return m;
  if (/^claude[-/]/.test(m)) return 'anthropic';
  if (/^(gpt[-_]|o\d|chatgpt|codex|text-davinci)/.test(m)) return 'openai';
  if (/^(gemini[-/]|models\/gemini)/.test(m)) return 'google';
  if (/^deepseek[-/]/.test(m)) return 'deepseek';
  // GLM has no built-in route (it is configured as a named Custom Provider,
  // which arrives as `custom:<uuid>` and returns above). Resolving its ids to
  // 'glm' rather than falling through to the default is what makes that
  // explicit: a bare `glm-*` id now reaches a provider with no adapter and
  // fails loudly, instead of being answered by Claude under a GLM label.
  if (/^glm[-/]/.test(m)) return 'glm';
  // Jev model ids (jev-latest, jev-preview, jev-1.13.0) resolve to 'jev' so a
  // bare id reaching a chat path is REFUSED (assertChatProvider) rather than
  // falling through to the default and being answered by Claude.
  if (/^jev[-/]/.test(m)) return 'jev';
  return 'anthropic';
}

// API key for a provider: the user's own vault key first (so spend/quota
// bills their account), then the operator env fallback. Never throws.
export function providerApiKey(userId, provider) {
  const cfg = PROVIDERS[provider];
  if (!cfg) return null;
  let key = null;
  if (userId) {
    try { key = getSecret(getDb(), userId, cfg.vaultKey) || null; } catch { key = null; }
  }
  return key || process.env[cfg.env] || null;
}

// Resolve a user-registered `custom:<uuid>` provider for dispatch: look it up
// in the in-memory registry, then read its API key from the vault. This is the
// SINGLE source of truth used by both dispatch paths — the Code Assistant
// provider-adapter turn (llm_agent/adapter) and the single-shot
// `runClaude` path (providers/runtime.mjs) — so they can't drift.
//
// Returns `{ apiKey, baseUrl, name, anthropicBaseUrl }` on success (the last is
// the provider's optional Anthropic-format endpoint, null when it has none —
// consumed only by the Agent SDK engine), or `{ error, message }`
// (error ∈ 'not_found' | 'disabled' | 'blocked' | 'no_key'); the caller surfaces `message`.
// `db` defaults to the live DB; tests pass an in-memory store. A vault read
// failure (e.g. a key that somehow isn't allow-listed) degrades to `no_key`
// rather than throwing into the model call.
export function resolveCustomProviderDispatch(provider, userId, db = getDb()) {
  const cp = getCustomProvider(provider, userId, db);
  if (!cp) {
    return { error: 'not_found',
      message: `Custom provider ${provider} not found. Register it in Settings → Model Providers.` };
  }
  if (cp.isEnabled === false) {
    return { error: 'disabled',
      message: `${cp.name} is disabled. Enable it in Settings → Model Providers.` };
  }
  if (cp.blockedReason) {
    return { error: 'blocked', message: `${cp.name} is blocked: ${cp.blockedReason}` };
  }
  let apiKey = null;
  try { apiKey = userId ? getSecret(db, userId, cp.vaultKey) || null : null; }
  catch { /* non-allowlisted/corrupt → treat as no key */ }
  if (!apiKey) {
    return { error: 'no_key',
      message: `No API key configured for ${cp.name}. Add one in Settings → Model Providers.` };
  }
  return { apiKey, baseUrl: cp.baseURL, name: cp.name, anthropicBaseUrl: cp.anthropicBaseURL || null };
}

// ── HTTP completion ───────────────────────────────────────────────────

const DEFAULT_TIMEOUT_MS = 60_000;
const RETRY_STATUS = new Set([429, 500, 502, 503, 529]);

function redact(text, key) {
  // Shared key-aware redaction (exact key + all known token shapes), then
  // bound the length for an error message. See core/redact-secrets.mjs.
  return redactWithKey(text, key).slice(0, 300);
}

async function readError(res, key) {
  let detail = '';
  try { detail = redact(await res.text(), key); } catch { /* ignore */ }
  const err = new Error(`HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
  err.status = res.status;
  // A 429 from a quota/billing problem won't clear on retry — don't burn the
  // backoff sequence (and more of the user's quota) hammering it. Rate-limit
  // 429s (no quota marker) stay transient.
  const quota = res.status === 429
    && /insufficient_quota|exceeded your current quota|billing|payment/i.test(detail);
  err.transient = RETRY_STATUS.has(res.status) && !quota;
  return err;
}

// A 404 from `<base>/chat/completions` whose body does not mention the model
// means the endpoint has no chat API at all (e.g. a service that implements
// only `/models`), not a bad model id — OpenAI answers an unknown model with a
// 404 too, but names it. Say so instead of echoing the provider's raw page.
function isMissingChatRoute(status, detail) {
  return status === 404 && !/model/i.test(detail || '');
}

function chatRouteError(err, base) {
  if (!isMissingChatRoute(err.status, err.message)) return err;
  const clear = new Error(
    `This endpoint has no OpenAI-compatible chat API: ${base}/chat/completions returned 404. `
    + 'Check the base URL in Settings → Model Providers, or pick another provider.');
  clear.status = 404;
  clear.transient = false;
  return clear;
}

// OpenAI Chat Completions. Newer reasoning models reject `temperature` and
// use `max_completion_tokens`, so we send only the portable fields.
export async function callOpenAI({ apiKey, model, prompt, messages, maxTokens, signal, baseUrl }) {
  // An empty/absent model would be dropped by JSON.stringify below, so the
  // request body reaches the provider with NO `model` field — which surfaces
  // as an opaque, provider-specific error (GLM: HTTP 400 code 1211 "Unknown
  // Model"; OpenAI: "you must provide a model parameter") instead of a clear,
  // actionable message. This is the single network chokepoint for every
  // OpenAI-compatible call (native tool loop + completeViaApi), so guarding
  // here turns the whole class into a loud, fixable failure.
  if (typeof model !== 'string' || !model.trim()) {
    throw new Error('No model id provided for this provider. Select a model in the Code Assistant (or Settings → Model Providers) before sending.');
  }
  const base = (baseUrl || DEFAULT_OPENAI_BASE).replace(/\/+$/, '');
  // `messages` (full array, for the native tool-calling loop) wins over `prompt`
  // (single user string, for the legacy/fence path).
  const body = {
    model,
    messages: (Array.isArray(messages) && messages.length)
      ? messages
      : [{ role: 'user', content: prompt }],
    max_completion_tokens: maxTokens,
  };
  const res = await makePinnedFetch()(`${base}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    // redirect:'error' — the apiKey rides in the Authorization header to a
    // user-supplied baseUrl; never let a 3xx forward the credential to an
    // attacker-chosen host. Matches the dispatcher/outcome-provider fetches.
    redirect: 'error',
    signal: signal || AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });
  if (!res.ok) throw chatRouteError(await readError(res, apiKey), base);
  const data = await res.json();
  const msg = data?.choices?.[0]?.message;
  // prompt_tokens already includes any cached prefix and the per-model quota
  // (usedForModel) counts it — so it stays whole here, not split into a
  // cache-read field the quota would then skip.
  const usage = { inputTokens: data?.usage?.prompt_tokens, outputTokens: data?.usage?.completion_tokens };
  const text = typeof msg?.content === 'string' ? msg.content : '';
  if (!text) throw new Error('empty response from OpenAI-compatible endpoint');
  return { text, usage, headers: res.headers };
}

// Google Gemini generateContent. Model id may arrive bare or as
// `models/<id>`; the path wants the bare id.
async function callGoogle({ apiKey, model, prompt, maxTokens, signal }) {
  const id = String(model).replace(/^models\//, '');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(id)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await makePinnedFetch()(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { maxOutputTokens: maxTokens },
    }),
    // redirect:'error' — the apiKey rides in the query string here, so a 3xx
    // would forward the credential to the redirect target.
    redirect: 'error',
    signal: signal || AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });
  if (!res.ok) throw await readError(res, apiKey);
  const data = await res.json();
  const parts = data?.candidates?.[0]?.content?.parts;
  const text = Array.isArray(parts) ? parts.map((p) => p?.text).filter(Boolean).join('') : '';
  if (!text) throw new Error('google: empty response');
  return {
    text,
    usage: { inputTokens: data?.usageMetadata?.promptTokenCount, outputTokens: data?.usageMetadata?.candidatesTokenCount },
    headers: res.headers,
  };
}

// `custom` and `deepseek` are OpenAI-compatible — same adapter, different base URL.
const API_ADAPTERS = { openai: callOpenAI, google: callGoogle, deepseek: callOpenAI, custom: callOpenAI };

/**
 * Custom provider routing: custom:uuid format holds the user-registered provider ID.
 * Resolve to the base adapter (currently all custom providers use OpenAI-compatible format).
 */
function resolveAdapter(provider) {
  if (provider?.startsWith('custom:')) {
    // User-registered custom provider — use OpenAI-compatible adapter
    return callOpenAI;
  }
  return API_ADAPTERS[provider];
}

/**
 * Run a prompt against a non-Anthropic provider over HTTP, with jittered
 * retry on transient status codes. Anthropic stays in runtime.mjs (its
 * prompt-caching / overflow handling is provider-specific). Throws on a
 * non-transient error or after exhausting retries.
 */
export async function completeViaApi(provider, { apiKey, model, prompt, maxTokens = 8192, signal, baseUrl, meter } = {}) {
  assertChatProvider(provider);
  const adapter = resolveAdapter(provider);
  if (!adapter) throw new Error(`completeViaApi: unsupported provider '${provider}'`);
  if (!apiKey) throw new Error(`completeViaApi: no API key for ${provider}`);
  // SSRF guard for the custom/OpenAI-compatible endpoint before any fetch.
  if ((provider === 'custom' || provider?.startsWith('custom:')) && baseUrl) {
    await assertSafeBaseUrlResolved(baseUrl);
  }
  let lastErr;
  let fellBack = false;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      const { text, usage, headers } = await adapter({ apiKey, model, prompt, maxTokens, signal, baseUrl });
      log.info('provider_complete', { provider, model });
      // Best-effort usage metering — never let a ledger write break the call.
      if (meter?.userId) {
        try {
          // One-shot calls (notes, plans, summaries, email classify) meter tokens only; the member's
          // monthly USD cap sums `cost_usd`, so price the usage here (F4). No token counts → unknown, null.
          const spent = usage && [usage.inputTokens, usage.outputTokens, usage.cacheReadTokens, usage.cacheCreationTokens]
            .some((n) => Number(n) > 0);
          recordUsage(getDb(), {
            userId: meter.userId, provider, model, source: 'api', endpoint: meter.endpoint,
            inputTokens: usage?.inputTokens, outputTokens: usage?.outputTokens,
            cacheReadTokens: usage?.cacheReadTokens, cacheCreationTokens: usage?.cacheCreationTokens,
            requestId: meter.requestId, prompt: meter.prompt,
            costUsd: spent ? estimateTurnCostUsd(model, usage) : null,
          });
        } catch { /* ignore */ }
        try { if (headers) recordRateLimits(meter.userId, { provider, model, headers }); } catch { /* ignore */ }
      } else {
        noteUnmeteredModelCall();
      }
      return text;
    } catch (err) {
      lastErr = err;
      // Reactive fallback on a non-transient 429 (quota/billing): flag the model
      // exhausted, then step DOWN its same-provider chain and retry once in this
      // same request — so the caller recovers now, not just on the next call.
      if (err?.status === 429 && err?.transient === false && meter?.userId) {
        try { flagQuota(getDb(), meter.userId, provider, model); } catch { /* ignore */ }
        if (!fellBack) {
          fellBack = true;
          try {
            const next = resolveUsageModel(getDb(), meter.userId, provider, new Date(), { preferModel: model });
            if (next?.model && next.model !== model) {
              log.warn('provider_reactive_fallback', { provider, from: model, to: next.model });
              if (shouldNotifyFallback(meter.userId, provider, model)) {
                try {
                  recordActivity({
                    userId: meter.userId, kind: 'model_fallback',
                    title: `Switched ${model} → ${next.model} (${provider} rate limit)`,
                    detail: { provider, from: model, to: next.model, reason: 'quota_429' },
                  });
                } catch { /* best effort */ }
              }
              model = next.model;
              continue;   // retry immediately with the next chain model
            }
          } catch { /* ignore — fall through to normal error handling */ }
        }
      }
      if (err.transient && attempt < RETRY_DELAYS_MS.length) {
        const delay = jittered(RETRY_DELAYS_MS[attempt]);
        log.warn('provider_retry', { provider, attempt: attempt + 1, delayMs: delay });
        await sleep(delay);
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

// ── CLI subscription mode ─────────────────────────────────────────────
//
// Drive a provider's locally-logged-in CLI as a subprocess — no API key,
// uses the user's own subscription login (the same auth `claude`/`codex`/
// `gemini` use interactively). This is the no-key fallback. Invocations are
// the standard non-interactive forms; override the binary per provider with
// LLMIDE_<PROVIDER>_CLI (e.g. LLMIDE_OPENAI_CLI=codex) for installs that
// differ. (Anthropic's own CLI fallback still lives in runtime.mjs.)

const ANTHROPIC_DEFAULT_PROMPT = 'You are a helpful AI assistant.';

// The argv passed to `claude -p`. With `mcpConfigJson`, register the user's
// enabled+consented MCP servers and let the model call them; without it,
// keep today's behavior (strict-mcp-config = zero servers). Built as a pure
// function so the arg shape is unit-testable without spawning claude.
//
// The allow rule can't be a bare `mcp__*` — the CLI rejects a wildcard that
// doesn't name a scope ("Wildcard tool name ... is not supported in allow
// rules. An allow pattern must name the scope it widens ... after a literal
// mcp__<server>__ prefix", confirmed against a real `claude -p` run) — so
// build one `mcp__<serverId>__*` rule per configured server instead.
//
// `--strict-mcp-config` stays on even with `--mcp-config` set (confirmed
// against a real `claude -p` run to still load the given config): without
// it the CLI also boots every MCP server from the OPERATOR's own
// `~/.claude.json`/project config, defeating the whole point of gating
// dispatch on this user's own enabled+consented set.
export function buildAnthropicCliArgs(prompt, mcpConfig, model) {
  // Callers pass `null` for "no MCP this turn" (buildMcpConfigForUser's
  // return value for a restricted mode or zero enabled+consented plugins —
  // i.e. the common case) as well as `undefined`/omitted — a destructured
  // default parameter only covers the latter, so read via optional chaining
  // instead of `{ mcpConfigJson } = {}`, which throws on a literal `null`.
  const mcpConfigJson = mcpConfig?.mcpConfigJson;
  // `--model` rides the argv when the caller requested one — without it the
  // CLI ran its own default for every call, silently ignoring the user's
  // model picker AND the fast-model defaults of the mode classifier and
  // memory extraction (a large chunk of per-turn latency on subscription
  // installs, where every model call is a CLI spawn).
  //
  // Gated HERE, not per call site: picker values arrive raw and can hold
  // non-Anthropic ids (Cursor/Copilot/Gemini) that the CLI path always
  // silently dropped — passing them through would fail turns that work
  // today. Claude ids and the CLI's own bare aliases pass; anything else
  // (foreign id, dash-prefixed junk) omits the flag, keeping the CLI
  // default those turns always ran on. Note CLAUDE_MODEL_RE (runtime.mjs)
  // is NOT reusable here — it rejects the bare aliases.
  // The optional `[1m]` suffix is the 1M-context variant the model picker
  // now offers straight from the SDK's own list (llm_agent/sdk/models.mjs).
  const CLI_MODEL_OK = /^(claude-[a-z0-9.-]+|sonnet|haiku|opus)(\[1m\])?$/;
  const modelArgs = typeof model === 'string' && CLI_MODEL_OK.test(model) ? ['--model', model] : [];
  const tail = [...modelArgs, '--strict-mcp-config', '--setting-sources', '', '--tools', '', '--system-prompt', ANTHROPIC_DEFAULT_PROMPT, '-p', prompt];
  if (typeof mcpConfigJson === 'string' && mcpConfigJson.length > 0) {
    let serverIds = [];
    try { serverIds = Object.keys(JSON.parse(mcpConfigJson)?.mcpServers || {}); } catch { /* malformed → no servers allowed */ }
    const allowedTools = serverIds.map((id) => `mcp__${id}__*`).join(',');
    return ['--mcp-config', mcpConfigJson, '--allowedTools', allowedTools, ...tail];
  }
  return tail;
}

const CLI_ARG_BUILDERS = {
  // `--strict-mcp-config` with no `--mcp-config` loads ZERO MCP servers, so a
  // cold `claude` spawn skips booting every MCP server the user has configured
  // — the dominant cost when the agent runs in CLI (no-API-key) mode and fires
  // one of these per hop. The agent supplies its own context/tools via the
  // prompt, so it never needs the user's MCP servers for a single-shot answer.
  //
  // `--tools ''` disables the CLI's built-in tools so `claude -p` behaves as a
  // single text completion rather than a full autonomous agent. Without it, a
  // heavy prompt sends the CLI off reading files / web-fetching / shelling to
  // `gh` — work that overran the per-call timeout and surfaced as a 502. The
  // server runs its own tool loop, so the CLI must answer, not act.
  //
  // `--setting-sources ''` loads ZERO setting sources (user/project/local), so
  // the spawn ignores the operator's personal Claude Code config — most
  // importantly their hooks. Without it a user-level SessionStart hook (e.g.
  // the `superpowers` plugin) injects its block into the agent's context and
  // the model narrates "I'll disregard the injected superpowers/SessionStart
  // block…" straight into the reply (and again on the nested ask-internal hop
  // → duplicated). Auth + model still resolve, so the subscription-login path
  // is unaffected — `claude -p` becomes a clean, hook-free model endpoint.
  //
  // `--system-prompt 'You are a helpful AI assistant.'` replaces Claude Code's
  // default system prompt (which declares "I'm Claude Code operating in this
  // repo…"). Without it the model breaks character — it knows it's Claude Code
  // and overrides the LLM-IDE persona injected via the user-message prompt,
  // printing commands to copy-paste instead of calling tools, and narrating its
  // Claude Code identity into replies. The replacement is intentionally minimal:
  // the real system prompt (persona, skills, tool defs) arrives in the user
  // message where the agent loop embeds it; this flag only clears the identity
  // conflict.
  // NOTE: this default-builder entry carries NO model — it is unreachable in
  // production today (runClaude's anthropic branch always passes argsOverride
  // with the resolved model). If anthropic ever routes through runViaCli,
  // thread the model here too or the model-drop latency bug returns silently.
  anthropic: (p) => buildAnthropicCliArgs(p),
  // `codex exec` is itself an agent, so when a workspace is known it is given
  // explicitly with `-C` and pinned to `-s read-only`
  // (developers.openai.com/codex/developer-commands). Read-only is the right
  // ceiling for a chat turn: the CLI can read the project to answer, but this
  // path runs OUTSIDE the server's own tool loop, so nothing it did could be
  // routed through the approval cards the API-key path uses. `--yolo` is
  // deliberately never passed here — auto-approving writes is opted into
  // per-task by the auto-task runner, not by chatting.
  openai:    (p, { cwd, model, isolated } = {}) => [
    'exec',
    // An isolated run (runViaCli with no caller workspace) is rooted in a
    // fresh empty temp dir, which is not a git repo — and `codex exec`
    // refuses to start outside one unless told to skip the check. A caller's
    // own workspace keeps the check, exactly as before.
    ...(isolated ? ['--skip-git-repo-check'] : []),
    ...(cwd ? ['-C', cwd] : []),
    // `model` is already validated by cliInvocation (cliModelId).
    ...(model ? ['-m', model] : []),
    '-s', 'read-only',
    // `--` ends option parsing (clap), so a prompt that starts with `-` — or
    // equals a subcommand name such as `resume` — is still the prompt.
    '--',
    p,
  ],
  // The Gemini CLI has no documented read-only flag to pin, so it keeps its
  // own default (interactive approval, which headless can never grant — the
  // same effect) and is rooted via the child process cwd instead. `--yolo`,
  // which WOULD auto-approve, is likewise never passed here.
  // `--prompt=<p>` (one token) rather than `-p <p>`: yargs takes an `=`
  // value verbatim, while a separate value starting with `-` could be read
  // as the next flag. The prompt still travels in argv (stdin is closed).
  google:    (p, { model } = {}) => [...(model ? ['-m', model] : []), `--prompt=${p}`],
};

/**
 * Token usage off a CLI `result` object (`--output-format json`, or the final
 * line of `stream-json`): `[{ model, inputTokens, outputTokens, cacheReadTokens,
 * cacheCreationTokens }]`, per model from `modelUsage` when present, else one
 * model-less row from `usage`. Empty when the object reports neither. Never throws.
 */
export function extractCliUsage(obj) {
  const n = (v) => (Number.isFinite(v) && v >= 0 ? v : 0);
  let usage = Object.entries(obj?.modelUsage && typeof obj.modelUsage === 'object' ? obj.modelUsage : {})
    .filter(([, u]) => u && typeof u === 'object')
    .map(([model, u]) => ({
      model,
      inputTokens: n(u.inputTokens),
      outputTokens: n(u.outputTokens),
      cacheReadTokens: n(u.cacheReadInputTokens),
      cacheCreationTokens: n(u.cacheCreationInputTokens),
    }));
  if (!usage.length && obj?.usage && typeof obj.usage === 'object') {
    usage = [{
      model: null,
      inputTokens: n(obj.usage.input_tokens),
      outputTokens: n(obj.usage.output_tokens),
      cacheReadTokens: n(obj.usage.cache_read_input_tokens),
      cacheCreationTokens: n(obj.usage.cache_creation_input_tokens),
    }];
  }
  return usage;
}

/**
 * Parse ONE line of `claude --output-format stream-json --include-partial-messages`
 * NDJSON output. Returns `{ delta: string }` for a text delta, `{ result: string,
 * isError: boolean, usage: [...] }` for the terminal summary line (`usage` in
 * `extractCliUsage`'s shape, empty when the CLI reported none), or `{}` for anything else
 * (system/init, rate_limit_event, the full accumulated `assistant` message —
 * already covered by the deltas — content_block_start/stop, message_start/stop).
 * Never throws: a malformed or non-JSON line is silently ignored (the CLI's own
 * stderr carries real errors; a stray stdout line must not crash the parser).
 */
export function parseClaudeStreamJSON(line) {
  const trimmed = line.trim();
  if (!trimmed) return {};
  let obj;
  try { obj = JSON.parse(trimmed); } catch { return {}; }
  if (obj?.type === 'stream_event'
      && obj.event?.type === 'content_block_delta'
      && obj.event.delta?.type === 'text_delta'
      && typeof obj.event.delta.text === 'string') {
    return { delta: obj.event.delta.text };
  }
  if (obj?.type === 'result' && typeof obj.result === 'string') {
    return { result: obj.result, isError: obj.is_error === true, usage: extractCliUsage(obj) };
  }
  return {};
}

/**
 * Argv for driving the Claude CLI with exactly one built-in web tool enabled
 * (`WebSearch` or `WebFetch`) — the "like Claude Code" web path that uses the
 * user's subscription login and needs no API key. Pass to `spawnCli('anthropic',
 * prompt, { args })`. Unlike the default loop's `--tools ''`, this allowlists a
 * single tool so the bounded search/fetch subprocess can act, while still
 * loading zero MCP servers (`--strict-mcp-config`).
 *
 * Both flags are required: `--tools` makes the tool AVAILABLE, but Claude
 * Code's permission layer still gates its USE — in headless `-p` mode it can't
 * prompt, so an un-approved tool is declined ("I don't have permission to use
 * WebFetch yet"). `--allowedTools` pre-approves it so the call actually runs.
 */
export function anthropicWebCliArgs(prompt, { tool = 'WebSearch' } = {}) {
  // `--setting-sources ''`: same hook isolation as the default builder above —
  // don't let the operator's user-level hooks/skills leak into this web hop.
  return ['--strict-mcp-config', '--setting-sources', '', '--tools', tool, '--allowedTools', tool, '-p', prompt];
}

/**
 * True when `provider` can answer from a logged-in CLI (subscription mode, no
 * API key): anthropic → `claude`, openai → `codex`, google → `gemini`.
 * deepseek/glm/custom have `cli: null` — they are API-key-only. Callers use
 * this to pick between the key path and the CLI path without reaching into
 * PROVIDERS, and to tell "add a key" apart from "add a key or log in".
 */
export function providerHasCli(provider) {
  const cfg = PROVIDERS[provider];
  return typeof cfg?.cli === 'string' && cfg.cli.length > 0;
}

// Model ids forwarded to a non-Anthropic CLI (`codex -m`, `gemini -m`). The
// id lands in argv, so it must never be readable as a flag: a leading
// alphanumeric, a strict charset, a length cap. Same shape as the tier store's
// MODEL_RE (server/tier-routing.mjs) minus the Claude-only `[1m]` suffix.
// Claude ids keep their own stricter guard (CLI_MODEL_OK in
// buildAnthropicCliArgs), which also admits the CLI's bare aliases.
const FOREIGN_CLI_MODEL_OK = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/**
 * The model id `provider`'s CLI should be given via `-m`, or null to omit the
 * flag (the CLI then runs its own default). Null for a provider without a
 * non-Anthropic CLI, a missing id, or an id that fails FOREIGN_CLI_MODEL_OK.
 * Google's API resource prefix `models/` is stripped — the gemini CLI wants
 * the bare id. Callers meter the returned id, never the raw request, so the
 * usage ledger only names a model the CLI was actually told to run.
 */
export function cliModelId(provider, model) {
  if (provider !== 'openai' && provider !== 'google') return null;
  if (typeof model !== 'string') return null;
  const id = provider === 'google' ? model.replace(/^models\//, '') : model;
  return FOREIGN_CLI_MODEL_OK.test(id) ? id : null;
}

/** The {bin, args} a provider's CLI is invoked with for a prompt. Pure —
 *  exported so the invocation is testable without spawning anything.
 *  `cwd` is passed through to the provider's arg builder for CLIs that take an
 *  explicit workspace flag (codex `-C`); the child process cwd is set
 *  separately by the spawn helpers, which covers the ones that don't.
 *  `model` is validated here (cliModelId) — an invalid id is dropped with a
 *  log line, never forwarded. `isolated` marks a run rooted in runViaCli's
 *  private temp dir (codex then skips its git-repo check). */
export function cliInvocation(provider, prompt, { cwd, model, isolated = false } = {}) {
  const cfg = PROVIDERS[provider];
  if (!cfg) return null;
  const bin = cliBinFor(provider);
  const build = CLI_ARG_BUILDERS[provider] || ((p) => ['-p', p]);
  const cliModel = cliModelId(provider, model);
  if (model != null && model !== '' && !cliModel && (provider === 'openai' || provider === 'google')) {
    log.warn('provider_cli_model_omitted', { provider, reason: 'invalid_model_id' });
  }
  return { bin, args: build(prompt, { cwd, model: cliModel || undefined, isolated }) };
}

/** The binary spawnCli runs for `provider` — the LLMIDE_<PROVIDER>_CLI
 *  override first, else the provider's own CLI name (null without one).
 *  Shared with the CLI health probe (route-health.mjs) so "available" means
 *  "the thing we would spawn". */
export function cliBinFor(provider) {
  const override = process.env[`LLMIDE_${provider.toUpperCase()}_CLI`];
  if (override) return override;
  const name = PROVIDERS[provider]?.cli || null;
  // `claude` is located by the single resolver (claude-path.mjs) — a packaged
  // app's PATH rarely contains the user's install. Unresolved keeps the bare
  // name so the spawn fails ENOENT and formatCliSpawnError explains it.
  if (name === 'claude') return resolveClaudeExecutable({ purpose: 'cli' }).path || name;
  return name;
}

// Last-resort HANG BREAKER for a CLI completion — not a work deadline.
//
// This was 120 s, which cut off real completions. It is NOT 0/unlimited either,
// because a CLI child is not just a slow request: every spawn holds one of the
// `cliSemaphore` slots below (6 total), so a single wedged `claude` process that
// never exits and never prints would retire that slot for the lifetime of the
// server, and six of them would stop all CLI completions permanently with no
// error to explain why. The HTTP path has the same protection
// (SOCKET_HANG_BREAKER_MS in runtime.mjs); this is the CLI equivalent, set to the
// same 30 minutes — far above any legitimate completion, so it only ever fires on
// something genuinely stuck.
//
// Callers that want a real, tighter ceiling pass `timeoutMs` explicitly —
// web-client.mjs does, since a web search hitting an unresponsive endpoint is a
// side lookup, not the user's work.
const CLI_TIMEOUT_MS = 1_800_000;

// Cap on concurrent CLI subprocesses across the whole process. Every CLI
// spawn (runtime.mjs's Anthropic fallback and the generic `runViaCli`) routes
// through `spawnCli`, so gating it here is the single chokepoint. Without a
// cap, N concurrent LLM requests spawn N `claude`/`codex`/`gemini` children,
// each holding file descriptors and tens-to-hundreds of MB — enough to hit
// the macOS FD ceiling and exhaust memory under load. 6 keeps a single-user
// laptop responsive while leaving headroom; override for heavier hosts.
const MAX_CONCURRENT_CLI = (() => {
  const v = Number(process.env.LLMIDE_MAX_CONCURRENT_CLI);
  return Number.isFinite(v) && v >= 1 ? Math.floor(v) : 6;
})();
const cliSemaphore = new Semaphore(MAX_CONCURRENT_CLI);

/**
 * Build a minimal environment for provider CLI subprocesses.
 * Mirrors the allowlist in runtime.mjs (~line 288) so that secrets like
 * LLMIDE_JWT_SECRET and LLMIDE_VAULT_KEY are never inherited by codex/gemini
 * or any other provider binary.  Pass `extraKeys` (an object of additional
 * env vars, e.g. the provider's own API key) to include those too.
 */
export function minimalCliEnv(extraKeys = {}) {
  const env = {
    PATH:            process.env.PATH            || '',
    HOME:            process.env.HOME            || '',
    TMPDIR:          process.env.TMPDIR          || '',
    TMP:             process.env.TMP             || '',
    TEMP:            process.env.TEMP            || '',
    USER:            process.env.USER            || '',
    LOGNAME:         process.env.LOGNAME         || '',
    SHELL:           process.env.SHELL           || '',
    TERM:            process.env.TERM            || '',
    LANG:            process.env.LANG            || '',
    LC_ALL:          process.env.LC_ALL          || '',
    NODE_ENV:        process.env.NODE_ENV        || '',
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME || '',
    XDG_DATA_HOME:   process.env.XDG_DATA_HOME   || '',
    APPDATA:         process.env.APPDATA         || '',
    USERPROFILE:     process.env.USERPROFILE     || '',
    ...extraKeys,
  };
  // Strip empty-string entries to keep the subprocess env clean.
  for (const k of Object.keys(env)) if (!env[k]) delete env[k];
  return env;
}

// The Claude CLI loads CLAUDE.md from every ancestor of its cwd, so the neutral folder must sit under a parent only
// this user can write: $XDG_RUNTIME_DIR, else the core's data dir, else the user's cache folder. The shared temp dir
// comes last: a planted /tmp/CLAUDE.md would reach every one-shot call on a shared host.
const NEUTRAL_CLI_DIR = 'cli-neutral';
// Last resort when no parent is usable (headless hosts with no home either): a private folder under the shared temp
// dir, at a stable per-user name (the uid keeps users apart). Only when something unsafe already holds that name is a
// mkdtemp folder used instead; those are swept after a day, and the one in use is never swept.
const NEUTRAL_FALLBACK_NAME = `llmide-cli-neutral-x${process.getuid?.() ?? 'u'}`;
const NEUTRAL_TEMP_PREFIX = 'llmide-cli-neutral-tmp-';
const NEUTRAL_TEMP_MAX_AGE_MS = 24 * 3_600_000;
let neutralTempDir = null;

// A real directory that is ours and has none of the `unsafeBits` (group/other write, or any access for XDG).
// Owner and mode mean something only on POSIX; Windows reports every folder as 0o666 and its temp folder is per user.
function isOwnDir(dir, unsafeBits) {
  try {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    if (typeof process.getuid !== 'function') return true;
    return st.uid === process.getuid() && (st.mode & unsafeBits) === 0;
  } catch {
    return false;
  }
}

// NOTE: a data dir inside a repo would put that repo's CLAUDE.md on the neutral folder's ancestor path; the packaged
// app and the SSH/hub installs keep the data dir outside any repo, so this is not checked here.
function neutralParentDir() {
  const runtime = process.env.XDG_RUNTIME_DIR;
  if (runtime && isOwnDir(runtime, 0o077)) return runtime;
  const dataDir = config.dataDir;
  if (!dataDir) return null;
  try {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  } catch {
    return null;
  }
  return isOwnDir(dataDir, 0o022) ? dataDir : null;
}

/**
 * The user's cache folder as the neutral parent: dev and headless runs have neither XDG_RUNTIME_DIR nor a data dir, and
 * the home directory is private to this user. Returns the neutral folder under it, or null when it is not usable.
 *
 * @param {string} [home] Home directory; defaults to the current user's.
 * @returns {string | null} The neutral folder, created 0700, or null.
 */
export function neutralHomeDir(home = os.homedir()) {
  if (!home) return null;
  const dir = path.join(home, '.cache', 'llmide', NEUTRAL_CLI_DIR);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    return null;
  }
  return isOwnDir(dir, 0o022) ? dir : null;
}

/**
 * Working directory for CLI spawns that were given no `cwd`. The server's own
 * cwd (extension/) makes `claude -p` load the repo's CLAUDE.md files into every
 * call (~9.8k input tokens vs ~1.9k from a neutral folder, measured 2026-12-03).
 * Stays empty: nothing is written here. A caller that wants the project (an
 * agentic codex/gemini run) passes its own cwd. Re-made on every call (a temp
 * cleaner may remove it) and used only when it is our own, unshared, real
 * directory: a planted CLAUDE.md, .mcp.json or hook there would run as us.
 */
export function neutralCliCwd() {
  const parent = neutralParentDir();
  if (parent) {
    const dir = path.join(parent, NEUTRAL_CLI_DIR);
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (isOwnDir(dir, 0o022)) return dir;
    } catch { /* fall through to the home cache */ }
  }
  const cached = neutralHomeDir();
  if (cached) return cached;
  const stable = path.join(os.tmpdir(), NEUTRAL_FALLBACK_NAME);
  try {
    fs.mkdirSync(stable, { mode: 0o700 });
  } catch { /* already there: checked next */ }
  if (isOwnDir(stable, 0o022)) return stable;
  if (!neutralTempDir || !isOwnDir(neutralTempDir, 0o022)) {
    neutralTempDir = fs.mkdtempSync(path.join(os.tmpdir(), NEUTRAL_TEMP_PREFIX));
  }
  return neutralTempDir;
}

/**
 * Spawn a provider's CLI for a prompt and resolve its raw `{ stdout, stderr,
 * bin }`. This is the single source of truth for HOW a provider CLI is
 * invoked: the argv (from `cliInvocation`), the execFile options (maxBuffer,
 * optional `timeoutMs`/`signal`), and the stdin-close that stops the CLI
 * blocking ~3s on piped input.
 *
 * Both the generic provider path (`runViaCli`) and runtime.mjs's hardened
 * Anthropic CLI fallback build on this; each layers its own env, retry,
 * output validation, and error-message policy on top — which is why this
 * returns raw output and rejects with the raw execFile error (with `stdout`,
 * `stderr`, and `bin` attached so callers can inspect `err.code`, e.g.
 * 'ENOENT', and the captured streams).
 *
 * `env` defaults to a minimal allowlist; callers pass their own to add
 * provider-specific vars (an API key, ANTHROPIC_BASE_URL, …).
 */
// Linux caps ONE argv string at 128 KiB (MAX_ARG_STRLEN) and macOS all of argv + env at 1 MiB, and the prompt cap
// counts characters (CJK is 3 bytes each). `claude -p` reads its prompt from stdin when argv carries none.
export const ARGV_PROMPT_MAX_BYTES = 64 * 1024;

/** The argv without the prompt when a `claude` prompt is too large for argv (it then goes on stdin), else null. */
export function argsForStdinPrompt(provider, args, prompt) {
  if (provider !== 'anthropic' || typeof prompt !== 'string' || Buffer.byteLength(prompt) <= ARGV_PROMPT_MAX_BYTES) return null;
  const i = args.lastIndexOf(prompt);
  return i < 0 ? null : args.filter((_, j) => j !== i);
}

export function spawnCli(provider, prompt, { env, timeoutMs = CLI_TIMEOUT_MS, signal, args: argsOverride, cwd, model, isolated, warm = false, userId } = {}) {
  const inv = cliInvocation(provider, prompt, { cwd, model, isolated });
  if (!inv) return Promise.reject(new Error(`spawnCli: unknown provider '${provider}'`));
  // `argsOverride` lets a caller drive the SAME provider binary with a different
  // argv than the default single-shot completion form — e.g. enabling the
  // Claude CLI's built-in WebSearch/WebFetch (`--tools WebSearch`) for a
  // dedicated, bounded web-tool subprocess. The default loop still uses
  // `--tools ''` (no tools); only the web handlers opt in.
  const argv = argsOverride || inv.args;
  const stdinArgs = argsForStdinPrompt(provider, argv, prompt);
  const args = stdinArgs || argv;
  const resolvedEnv = env || minimalCliEnv();
  // Gate the spawn behind the process-wide concurrency cap. `run` acquires a
  // slot, spawns, and releases when the child settles — so excess concurrent
  // callers queue here rather than forking unbounded subprocesses.
  const cold = () => cliSemaphore.run(() => {
    // If the caller already aborted while we were queued for a slot, fail
    // fast instead of spawning a child only to immediately kill it.
    if (signal?.aborted) {
      return Promise.reject(Object.assign(new Error('spawnCli: aborted'), { name: 'AbortError', bin: inv.bin }));
    }
    return new Promise((resolve, reject) => {
      const child = execFile(
        inv.bin, args,
        // `cwd` roots an agentic CLI (codex/gemini) in the user's project.
        // Without one the child runs in neutralCliCwd(), not the SERVER's cwd
        // (extension/), so the CLI does not load the repo's CLAUDE.md files.
        { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, env: resolvedEnv, signal, cwd: cwd || neutralCliCwd() },
        (err, stdout, stderr) => {
          if (err) {
            err.stdout = stdout;
            err.stderr = stderr;
            err.bin = inv.bin;
            reject(err);
            return;
          }
          resolve({ stdout, stderr, bin: inv.bin });
        },
      );
      // The prompt is passed via argv unless it is too large for it (then stdin).
      // Leaving stdin open makes the CLI block ~3s waiting for piped input (and
      // warn on stderr); close it so the subprocess proceeds immediately.
      child.stdin?.on('error', () => {}); // a child that exits early: its own error reaches the callback
      child.stdin?.end(stdinArgs ? prompt : undefined);
    });
  });
  // The warm pool is for the mode classifier only (`warm: true`), on the
  // real `claude` binary only: an LLMIDE_ANTHROPIC_CLI override is a test or
  // a wrapper, and a wrapper may not speak stream-json. A warm run holds a
  // semaphore slot only while it is answering, like a cold spawn would.
  const warmEligible = warm && !stdinArgs && provider === 'anthropic' && isWarmCliEnabled() && !process.env.LLMIDE_ANTHROPIC_CLI;
  if (!warmEligible) return cold();
  return spawnWithWarm({ bin: inv.bin, args, env: resolvedEnv, cwd: cwd || neutralCliCwd(), userId, timeoutMs, signal, cold: () => cold(),
                         withSlot: (fn) => cliSemaphore.run(fn) });
}

// Per-provider NDJSON line parser: (line) => { delta?, result?, isError? }.
// A provider absent from this map has no incremental format we understand —
// spawnCliStream falls back to buffering its whole output as one onChunk call.
//
// Codex (openai) checked 2026-08-05: `codex`/`codex exec --help` fails to even
// run in this environment — `spawn ENOENT` on its vendored native binary
// (/opt/homebrew/lib/node_modules/@openai/codex/node_modules/@openai/codex-darwin-arm64/vendor/.../codex),
// same failure as during the original planning pass. No `--help` output was
// obtainable, so no streaming/JSON-output flag could be verified — falls back
// to buffered delivery via the no-parser path in spawnCliStream. Re-check when
// this environment has a working codex install.
// Gemini (google) checked 2026-08-05: `gemini` is not installed at all (no
// binary on PATH, no global npm/brew package) — nothing to test. Same
// fallback applies. Re-check once `gemini` is installed here.
const STREAM_PARSERS = {
  anthropic: parseClaudeStreamJSON,
};

// Providers whose CLI needs extra args to enable streaming output, layered on
// top of their normal single-shot argv from CLI_ARG_BUILDERS.
const STREAM_ARG_EXTRAS = {
  anthropic: ['--output-format', 'stream-json', '--include-partial-messages', '--verbose'],
};

/**
 * Streaming counterpart to `spawnCli`. Spawns the provider's CLI with
 * `child_process.spawn` (not `execFile`) and reads stdout incrementally,
 * calling `onChunk(text)` for each delta as it arrives. Providers without a
 * `STREAM_PARSERS` entry (or a caller-supplied `argsOverride`/`binOverride`
 * that bypasses the provider's own streaming flags) still work correctly —
 * the whole output is delivered as a single `onChunk` call once the process
 * exits, so callers never need a special case for "does this provider
 * actually stream." Uses the same concurrency gate (`cliSemaphore`) as
 * `spawnCli` so streaming spawns count against the same cap.
 *
 * Returns `{ stdoutText, stderr, bin, usage? }` (`usage` = the CLI's own token
 * report from its terminal result line, when the parser yields one) — for a caller that supplied
 * `onChunk`, `stdoutText` is the sum of every delivered delta (the
 * streaming case — the whole point of this function). For a caller with NO
 * `onChunk` (rare), `stdoutText` is the parser's own authoritative final
 * `result` text when one was reported, so a non-streaming caller still gets
 * the CLI's own canonical answer rather than a delta-reconstruction.
 *
 * `binOverride` is a test seam only (real callers never pass it) — combined
 * with `argsOverride`, it lets tests run a fast, deterministic `node -e
 * "..."` child instead of shelling out to the real provider CLI.
 *
 * `argsOverride` alone (no `binOverride`) IS used by real callers —
 * `streamModelReply` passes `buildAnthropicCliArgs(prompt, mcpConfig)` here
 * to carry the user's MCP config into a streamed anthropic-CLI call, the
 * same way `spawnCli`'s `args` override does for the buffered path. It
 * replaces `cliInvocation`'s default argv; `STREAM_ARG_EXTRAS` is still
 * layered on top so streaming output stays parseable.
 */
export function spawnCliStream(provider, prompt, {
  env, timeoutMs = CLI_TIMEOUT_MS, signal, onChunk,
  binOverride, argsOverride, cwd,
} = {}) {
  const inv = binOverride
    ? { bin: binOverride, args: argsOverride }
    // No cwd = the neutral folder, which is not a git repo: codex needs --skip-git-repo-check there.
    : cliInvocation(provider, prompt, { cwd, isolated: !cwd });
  if (!inv) return Promise.reject(new Error(`spawnCliStream: unknown provider '${provider}'`));
  const parser = STREAM_PARSERS[provider];
  const argv = binOverride
    ? argsOverride
    : [...(argsOverride || inv.args), ...(STREAM_ARG_EXTRAS[provider] || [])];
  const stdinArgs = binOverride ? null : argsForStdinPrompt(provider, argv, prompt);
  const args = stdinArgs || argv;

  return cliSemaphore.run(() => {
    if (signal?.aborted) {
      return Promise.reject(Object.assign(new Error('spawnCliStream: aborted'), { name: 'AbortError', bin: inv.bin }));
    }
    return new Promise((resolve, reject) => {
      // See spawnCli for why `cwd` matters (agentic CLIs must run in the
      // user's project, not the server's directory).
      const child = spawn(inv.bin, args, { env: env || minimalCliEnv(), signal, cwd: cwd || neutralCliCwd() });
      child.stdin?.on('error', () => {});
      child.stdin?.end(stdinArgs ? prompt : undefined);

      let stdoutText = '';
      let parsedResult = null;
      let stderrBuf = '';
      let settled = false;

      const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on('line', (line) => {
        if (!parser) {
          // No parser for this provider — accumulate raw stdout, deliver as
          // one chunk when the process exits (see 'close' below).
          stdoutText += (stdoutText ? '\n' : '') + line;
          return;
        }
        const parsed = parser(line);
        if (typeof parsed.delta === 'string') {
          stdoutText += parsed.delta;
          if (typeof onChunk === 'function') { try { onChunk(parsed.delta); } catch { /* a throwing consumer must not become an uncaught exception that kills the core */ } }
        }
        if (typeof parsed.result === 'string') {
          parsedResult = parsed;
        }
      });

      child.stderr?.on('data', (buf) => { stderrBuf += buf.toString('utf8'); });

      let timedOut = false;
      const timer = timeoutMs > 0 ? setTimeout(() => {
        if (!settled) { timedOut = true; child.kill(); }
      }, timeoutMs) : null;

      const onAbort = () => { if (!settled) child.kill(); };
      signal?.addEventListener('abort', onAbort, { once: true });

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        err.stderr = stderrBuf;
        err.bin = inv.bin;
        reject(err);
      });

      child.on('close', (code, exitSignal) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (signal?.aborted) {
          reject(Object.assign(new Error('spawnCliStream: aborted'), { name: 'AbortError', bin: inv.bin }));
          return;
        }
        if (timedOut) {
          reject(Object.assign(new Error(`${inv.bin} timed out after ${timeoutMs}ms`), { stderr: stderrBuf, bin: inv.bin }));
          return;
        }
        if (parsedResult?.isError) {
          reject(Object.assign(new Error(`${inv.bin} reported an error result`), { stderr: stderrBuf, bin: inv.bin }));
          return;
        }
        // Any non-zero exit is a real failure UNLESS the parser already gave
        // us an authoritative clean result (isError:false) — a CLI's own
        // "this succeeded" signal takes precedence over an incidental
        // non-zero exit code from unrelated cleanup. This check is
        // deliberately NOT gated on `parser` or `stdoutText` — a no-parser
        // provider that exits non-zero must reject just as much as a parsed
        // one, and a parsed provider that streamed some deltas then crashed
        // before a terminal result line must reject too, not resolve with
        // truncated text as if it were complete.
        const hasCleanResult = parser && parsedResult && !parsedResult.isError;
        if (code !== 0 && !hasCleanResult) {
          reject(Object.assign(
            new Error(`${inv.bin} exited ${code}${exitSignal ? ` (signal ${exitSignal})` : ''}`),
            { stderr: stderrBuf, bin: inv.bin },
          ));
          return;
        }
        if (parser && !onChunk && parsedResult?.result) {
          // Caller didn't ask for incremental chunks (rare) — deliver the
          // parser's authoritative final text.
          stdoutText = parsedResult.result;
        } else if (!parser && typeof onChunk === 'function' && stdoutText) {
          // No-parser fallback: nothing was delivered incrementally above —
          // hand the whole buffered text to onChunk now, once.
          try { onChunk(stdoutText); } catch { /* a throwing consumer must not leave the promise unsettled */ }
        }
        resolve({
          stdoutText, stderr: stderrBuf, bin: inv.bin,
          // Only when the parser saw a terminal result line that carried tokens.
          ...(parsedResult?.usage?.length ? { usage: parsedResult.usage } : {}),
        });
      });
    });
  });
}

// How each provider's CLI is logged in, for the user-facing hint.
const CLI_LOGIN_HINT = {
  anthropic: 'Run `claude login` in Terminal',
  openai: 'Run `codex login` in Terminal',
  google: 'Run `gemini` in Terminal and sign in',
};
const CLI_KEY_LABEL = { anthropic: 'Anthropic', openai: 'OpenAI', google: 'Google' };

// A CLI's "you are not logged in" across claude / codex / gemini wording.
const NOT_LOGGED_IN_RE = /not logged in|please run \/login|run `?codex login|please (?:log ?in|sign in)|no credentials found/i;

/**
 * Strip what must not reach the chat bubble from raw CLI output: stack-frame
 * lines (`    at fn (file:1:2)`) and absolute paths (a vendored binary's
 * location, the user's home layout). The full text goes to the log instead.
 */
function scrubCliOutput(text) {
  return text
    .split('\n')
    .filter((line) => !/^\s*at\s/.test(line))
    .join(' ')
    .replace(/(?:[A-Za-z]:)?(?:\/[^\s/'"`:]+){2,}\/?/g, '<path>')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Turn a raw execFile rejection from spawnCli into a short, user-safe message.
 * Node's default err.message embeds the ENTIRE argv (including the prompt),
 * which must never reach the UI — it looks like a shell injection failure and
 * hides the real cause (usually "not logged in" on stdout). The hint names
 * the provider's own CLI login (`claude login` / `codex login` / `gemini`);
 * stack frames and absolute paths are never echoed (they go to the log).
 */
export function formatCliSpawnError(err, { bin: rawBin = 'claude', apiKey, provider = 'anthropic' } = {}) {
  // A resolved executable is an absolute path; the UI string names the CLI only.
  const bin = path.basename(String(rawBin)).replace(/\.exe$/i, '') || 'claude';
  const stdout = String(err?.stdout || '').trim();
  const stderr = String(err?.stderr || '').trim();
  const combined = `${stdout}\n${stderr}`.trim();
  const keyLabel = CLI_KEY_LABEL[provider] || String(provider || 'model');
  const login = CLI_LOGIN_HINT[provider] || `Log in to \`${bin}\``;
  const keyHint = `add an ${keyLabel} API key in LLM IDE → Settings → Model Providers`;

  if (combined) {
    log.warn('provider_cli_failed_output', { provider, bin, output: redactWithKey(combined, apiKey).slice(0, 2000) });
  }
  if (NOT_LOGGED_IN_RE.test(combined)) {
    return `${bin} is not logged in. ${login}, or ${keyHint}.`;
  }
  if (err?.code === 'ENOENT' && provider === 'anthropic') {
    return `${CLAUDE_INSTALL_MESSAGE} (or ${keyHint}.)`;
  }
  if (err?.code === 'ENOENT') {
    return `${bin} CLI not found. Install it and log in (${login.toLowerCase()}), or ${keyHint}.`;
  }
  if (err?.killed || /ETIMEDOUT|timed out/i.test(combined)) {
    return `${bin} timed out. Try again or ${keyHint}.`;
  }
  // The CLI's launcher could not start its own native binary (a broken
  // install — e.g. codex's npm shim with its vendored binary missing).
  if (/spawn\s+\S+\s+ENOENT/.test(combined)) {
    return `${bin} is installed but broken (it could not start its own binary). Reinstall it, or ${keyHint}.`;
  }
  // Collapse the dump to one labeled line: this string lands verbatim in the
  // chat's error bubble, where a bare multi-line stdout/stderr blob reads as
  // if the assistant itself produced garbage. Redact BEFORE truncating (same
  // order as redact() above) — slicing first would leave the head of a
  // credential that straddles the cap visible.
  const shown = scrubCliOutput(redactWithKey(combined, apiKey));
  if (shown) return `${bin} failed: ${shown.slice(0, 300)}`;
  // Never surface err.message — it contains the full command + prompt.
  const exit = typeof err?.code === 'number' ? err.code : '?';
  return `${bin} failed (exit ${exit}). ${login}, or ${keyHint}.`;
}

// Prefix of runViaCli's private temp dirs; the startup sweep keys on it.
const CLI_TMP_PREFIX = 'llmide-cli-';

// A provider-CLI failure that means "this CLI cannot run here" (missing or
// broken binary, logged out, nothing printed) — as opposed to a CLI that ran
// and reported an error. Tagged PROVIDER_UNAVAILABLE so /code-assist answers
// the 400 the Mac's tier-routed callers retry without the route.
function cliCantRun(message) {
  return Object.assign(new Error(message), { code: 'PROVIDER_UNAVAILABLE', cliCantRun: true });
}

/**
 * Run a prompt through the provider's logged-in CLI, returning stdout.
 *
 * `model` rides the argv as `-m` when cliModelId accepts it (see there).
 *
 * `cwd` roots the CLI in the caller's workspace (Code Assistant turn with a
 * project root) and is used exactly as given. With NO cwd the CLI does not
 * inherit the server's directory — codex/gemini are agents, the prompt may
 * carry untrusted text (email, connector content), and the server's tree
 * holds kb/ (DB, dev secrets). It instead runs in a fresh, empty, private
 * (mkdtemp: 0700) temp dir that is removed afterwards, best-effort, success,
 * failure or abort. `signal` aborts the spawn (the child is killed, its
 * concurrency slot and temp dir released).
 *
 * Failures that mean the CLI cannot run at all reject with code
 * PROVIDER_UNAVAILABLE and `cliCantRun: true`; an AbortError is rethrown as is.
 */
export async function runViaCli(provider, prompt, { timeoutMs = CLI_TIMEOUT_MS, cwd, model, signal } = {}) {
  assertChatProvider(provider);
  const cfg = PROVIDERS[provider];
  if (!cfg) throw new Error(`runViaCli: unknown provider '${provider}'`);
  // Use a minimal env allowlist — never inherit LLMIDE_JWT_SECRET,
  // LLMIDE_VAULT_KEY, or other server secrets into provider CLI subprocesses.
  // Include the provider's own API key env var only when it is available.
  // HOME (+ XDG_*) stay in it: that is where codex/gemini keep their login.
  const extraKeys = cfg.env && process.env[cfg.env] ? { [cfg.env]: process.env[cfg.env] } : {};
  const env = minimalCliEnv(extraKeys);
  // mkdtemp creates the directory 0700 itself — no chmod window to close.
  const isolatedDir = cwd ? null : await fs.promises.mkdtemp(path.join(os.tmpdir(), CLI_TMP_PREFIX));
  try {
    let out;
    try {
      // NOTE: on timeout/abort execFile kills only the CLI's own pid, not
      // children it spawned. Killing the whole process group needs
      // `detached: true` + process.kill(-pid), which would change spawnCli
      // for every provider (claude included) and its stdin/stdio handling;
      // left as is — codex runs `-s read-only` and the hang breaker is 30 min.
      out = await spawnCli(provider, prompt, {
        env, timeoutMs, model, signal,
        cwd: cwd || isolatedDir,
        isolated: Boolean(isolatedDir),
      });
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted) throw err;
      const errBin = err.bin || cfg.cli;
      if (err.code === 'ENOENT') {
        throw cliCantRun(`${errBin} CLI not found — install it and log in, or add an API key in Settings → Model Providers.`);
      }
      const message = formatCliSpawnError(err, { bin: errBin, provider });
      const printed = String(err.stdout || '').trim();
      if (!err.killed && (!printed || NOT_LOGGED_IN_RE.test(`${printed}\n${err.stderr || ''}`))) {
        throw cliCantRun(message);
      }
      // `killed` (hang breaker) rides along: a route fallback must not re-run it.
      throw Object.assign(new Error(message), err.killed ? { killed: true } : {});
    }
    const text = String(out.stdout || '').trim();
    if (!text) throw cliCantRun(`${out.bin} returned empty output`);
    log.info('provider_cli_complete', { provider, bin: out.bin, isolated: Boolean(isolatedDir) });
    return text;
  } finally {
    if (isolatedDir) {
      await fs.promises.rm(isolatedDir, { recursive: true, force: true }).catch((err) => {
        log.warn('provider_cli_tmp_cleanup_failed', { provider, error: String(err?.message || err) });
      });
    }
  }
}

/**
 * Remove runViaCli temp dirs (`<root>/llmide-cli-*`) older than `maxAgeMs` —
 * the ones a crash or kill -9 left behind before the `finally` ran. Called
 * once at server startup. Best-effort; returns how many were removed.
 */
export async function sweepStaleCliTempDirs({ root = os.tmpdir(), maxAgeMs = 3_600_000, now = Date.now() } = {}) {
  let removed = 0;
  let names = [];
  try { names = await fs.promises.readdir(root); } catch { return 0; }
  for (const name of names) {
    if (!name.startsWith(CLI_TMP_PREFIX)) continue;
    const dir = path.join(root, name);
    // The neutral cwd is empty, so its mtime is its creation time: an hour-old
    // server would otherwise sweep the directory it is still spawning into. The
    // temp neutral folders are ours too: a day-old one that is not in use goes.
    const isTempNeutral = name.startsWith(NEUTRAL_TEMP_PREFIX);
    if (isTempNeutral ? dir === neutralTempDir : name.startsWith('llmide-cli-neutral')) continue;
    try {
      const st = await fs.promises.lstat(dir);
      const ageLimit = isTempNeutral ? NEUTRAL_TEMP_MAX_AGE_MS : maxAgeMs;
      if (!st.isDirectory() || now - st.mtimeMs < ageLimit) continue;
      if (isTempNeutral && typeof process.getuid === 'function' && st.uid !== process.getuid()) continue;
      await fs.promises.rm(dir, { recursive: true, force: true });
      removed += 1;
    } catch { /* raced or not ours to remove — skip */ }
  }
  if (removed) log.info('provider_cli_tmp_swept', { removed });
  return removed;
}

// ── Model discovery ───────────────────────────────────────────────────

// GET endpoint that lists a provider's models. Used both to verify a key
// (a 200 means the key authenticates) and to populate the model picker with
// live ids instead of a hardcoded list that drifts as models are retired.
const MODELS_ENDPOINT = {
  anthropic: (key) => ({ url: 'https://api.anthropic.com/v1/models',
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' } }),
  openai: (key) => ({ url: 'https://api.openai.com/v1/models',
    headers: { Authorization: `Bearer ${key}` } }),
  google: (key) => ({ url: `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}`,
    headers: {} }),
  deepseek: (key) => ({ url: `${DEFAULT_DEEPSEEK_BASE}/v1/models`,
    headers: { Authorization: `Bearer ${key}` } }),
  jev: (key) => ({ url: `${jevBaseUrl()}/v1/models`,
    headers: { Authorization: `Bearer ${key}` } }),
};

// Jev's API root. JEV_AI_BASE_URL is operator-controlled (env, not a user
// setting), but it still receives the user's key in Authorization, so it gets
// the same literal SSRF check as a custom base URL (https, no
// loopback/private literal) — a bad override throws rather than leaking.
export const DEFAULT_JEV_BASE = 'https://jev-ai.pro/api';
export function jevBaseUrl() {
  const raw = process.env.JEV_AI_BASE_URL;
  if (!raw) return DEFAULT_JEV_BASE;
  const stripped = raw.replace(/\/+$/, '');
  assertSafeBaseUrl(stripped);
  return stripped;
}

function parseModelIds(provider, data) {
  if (provider === 'google') {
    return (data?.models || [])
      .map((m) => String(m?.name || '').replace(/^models\//, ''))
      .filter(Boolean);
  }
  // anthropic + openai both return { data: [{ id }, …] }. Jev documents the
  // same OpenAI-style shape; tolerate a bare array / `{ models: [...] }` of
  // ids or `{ id }` objects too, so a shape change degrades to "fewer ids"
  // rather than an empty picker.
  if (provider === 'jev') {
    const list = Array.isArray(data) ? data : (data?.data || data?.models || []);
    return (Array.isArray(list) ? list : [])
      .map((m) => (typeof m === 'string' ? m : m?.id))
      .filter((id) => typeof id === 'string' && id);
  }
  return (data?.data || []).map((m) => m?.id).filter((id) => typeof id === 'string');
}

/**
 * List a provider's available model ids over its models endpoint. Throws on
 * a non-200 (auth/transient) — callers verify or fall back to a static list.
 */
export async function listProviderModels(provider, { apiKey, baseUrl, signal } = {}) {
  if (!apiKey) throw new Error(`listProviderModels: no API key for ${provider}`);
  let url, headers;
  if (provider === 'custom') {
    if (!baseUrl) throw new Error('custom: no base URL configured');
    // SSRF guard — this path is reached by /kb/providers/verify with a raw,
    // user-supplied baseUrl (not routed through customBaseUrl's guard), and
    // it fetches WITH the API key in the Authorization header. Validate before
    // any request leaves the box.
    await assertSafeBaseUrlResolved(baseUrl);
    url = `${baseUrl.replace(/\/+$/, '')}/models`;
    headers = { Authorization: `Bearer ${apiKey}` };
  } else {
    const make = MODELS_ENDPOINT[provider];
    if (!make) throw new Error(`listProviderModels: unsupported provider '${provider}'`);
    ({ url, headers } = make(apiKey));
  }
  // redirect:'error' — custom path carries the apiKey in the Authorization
  // header to a user-supplied baseUrl; don't follow a 3xx with the credential.
  const res = await makePinnedFetch()(url, { method: 'GET', headers, redirect: 'error', signal: signal || AbortSignal.timeout(15_000) });
  if (!res.ok) throw await readError(res, apiKey);
  const data = await res.json();
  return parseModelIds(provider, data);
}

// Narrow a raw provider model list to the chat/completion models worth
// showing in a picker — provider model lists also include embeddings, TTS,
// image, moderation, etc. that can't serve a prompt.
export function chatModels(provider, ids) {
  const list = Array.isArray(ids) ? ids : [];
  if (provider === 'openai') {
    const exclude = /(embedding|tts|whisper|audio|image|realtime|moderation|dall-e|transcribe|search)/i;
    return list.filter((id) => /^(gpt-|o\d|chatgpt)/i.test(id) && !exclude.test(id));
  }
  if (provider === 'google') {
    return list.filter((id) => /^gemini-/i.test(id) && !/embedding|aqa/i.test(id));
  }
  if (provider === 'anthropic') {
    return list.filter((id) => /^claude-/i.test(id));
  }
  if (provider === 'deepseek') {
    return list.filter((id) => /deepseek/i.test(id));
  }
  // Jev's list is decision models only — nothing to narrow (the picker that
  // shows it is the Decisions role's, never a chat picker).
  return list;
}

// ── Verification ──────────────────────────────────────────────────────

/**
 * Verify a provider credential. `mode: 'key'` lists the provider's models —
 * a 200 confirms the key authenticates, at zero token cost and with no
 * dependency on a specific (retirable) probe model. `mode: 'cli'` checks the
 * provider's CLI binary is installed (interactive login state can't be
 * probed for every CLI; the first real call surfaces an auth error).
 * Always resolves — never throws — returning { ok, detail }.
 */
export async function verifyProvider({ provider, mode, apiKey, baseUrl } = {}) {
  if (!PROVIDERS[provider]) return { ok: false, detail: `unknown provider '${provider}'` };
  if (mode === 'cli') return verifyCli(provider);
  if (!apiKey) return { ok: false, detail: 'no API key provided' };
  if (provider === 'custom' && !baseUrl) return { ok: false, detail: 'no base URL configured' };
  // Jev (decision-only) is verified by listing its models — the same zero-
  // cost check as every keyed provider; there is no chat probe to run.
  try {
    const models = await listProviderModels(provider, { apiKey, baseUrl });
    // A custom endpoint can list models and still have no chat API — then
    // every message fails. Listing models alone used to pass verification.
    if (provider === 'custom' && await chatRouteMissing(baseUrl, apiKey)) {
      const base = baseUrl.replace(/\/+$/, '');
      return { ok: false, detail: `models listed, but ${base}/chat/completions does not exist (404) — this endpoint has no OpenAI-compatible chat API` };
    }
    return { ok: true, detail: `key verified — ${models.length} models available` };
  } catch (err) {
    return { ok: false, detail: redact(err.message || String(err), apiKey) };
  }
}

/**
 * Whether `<baseUrl>/chat/completions` is missing. POSTs an empty JSON object:
 * a real OpenAI-compatible endpoint rejects it (400/422 — no model, no
 * messages) without running a completion, so the probe spends no tokens. Only
 * a 404 that does not name a model counts as missing; anything else, including
 * a network error, is not evidence and leaves verification as it was.
 * `baseUrl` already passed `assertSafeBaseUrlResolved` in `listProviderModels`.
 */
async function chatRouteMissing(baseUrl, apiKey) {
  const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
  try {
    const res = await makePinnedFetch()(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: '{}',
      redirect: 'error',   // the key rides in Authorization; never forward it on a 3xx
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status !== 404) return false;
    let detail = '';
    try { detail = await res.text(); } catch { /* ignore */ }
    return isMissingChatRoute(404, detail);
  } catch {
    return false;
  }
}

function verifyCli(provider) {
  const bin = cliBinFor(provider);
  if (!bin) return Promise.resolve({ ok: false, detail: `${provider} has no CLI mode — use an API key` });
  // Minimal env: the version probe only needs PATH to locate the binary.
  const env = minimalCliEnv();
  return new Promise((resolve) => {
    execFile(bin, ['--version'], { timeout: 5000, env }, (err) => {
      if (err) {
        resolve({
          ok: false,
          detail: err.code === 'ENOENT' ? `${bin} CLI not installed` : `version probe failed: ${(err.message || '').slice(0, 80)}`,
        });
      } else {
        resolve({ ok: true, detail: `${bin} CLI installed` });
      }
    });
  });
}
