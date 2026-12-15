// Web utilities for the agent.
//
// Two families of backend, mirroring how runClaude already resolves Anthropic
// credentials (see providers/runtime.mjs):
//   1. Anthropic-native (preferred) — "like Claude does web search". The
//      Messages API has built-in server-side `web_search` / `web_fetch` tools
//      (searchWebViaAnthropic / fetchUrlViaAnthropic, reuse the Anthropic API
//      key), and the `claude` CLI has the same tools built in for the no-key
//      subscription path (searchWebViaCli / fetchUrlViaCli). Neither needs a
//      SerpAPI account.
//   2. Fallbacks — SerpAPI (searchWeb) and a direct HTTP fetch + HTML strip
//      (fetchUrl), used only when no Anthropic credential is available.
// The handlers pick a backend at call time; this module just exposes each one.

import { spawnCli, minimalCliEnv, anthropicWebCliArgs } from './providers.mjs';
import { makePinnedFetch } from '../server/pinned-fetch.mjs';
import { fixedHostFetch } from '../server/fixed-host-fetch.mjs';
import { redactWithKey } from '../core/redact-secrets.mjs';
import { noteUnmeteredModelCall, recordUsage } from '../kb/usage.mjs';
import { getDb } from '../kb/db.mjs';
import { readFileSync } from 'node:fs';

// The one source for Claude model ids (schema/models/anthropic-models.json).
// providers/** is exempt from the ESLint literal ban because it routes by id
// PREFIX — but a DEFAULT is not routing, and this one was the fourth
// hand-kept copy of an id the Mac treats as retired.
const anthropicDefaultModel = () => JSON.parse(
  readFileSync(new URL('../../schema/models/anthropic-models.json', import.meta.url), 'utf8'),
).default;

const DEFAULT_TIMEOUT_MS = 10_000;
const ANTHROPIC_TIMEOUT_MS = 45_000;
const CLI_TIMEOUT_MS = 60_000;
const ANTHROPIC_VERSION = process.env.LLMIDE_ANTHROPIC_VERSION || '2023-06-01';
const WEB_TOOL_MAX_BYTES = 8 * 1024 * 1024;
const SERPAPI_MAX_BYTES = 2 * 1024 * 1024;

// Web-tool tool versions. `_20260209` adds server-side dynamic filtering and
// is supported on Claude 4.6+ (the app's default model). Overridable for older
// models / future bumps.
const WEB_SEARCH_TOOL_TYPE = process.env.LLMIDE_WEB_SEARCH_TOOL || 'web_search_20260209';
const WEB_FETCH_TOOL_TYPE  = process.env.LLMIDE_WEB_FETCH_TOOL  || 'web_fetch_20260209';

// Model used for the native web-tool calls. Reuses the app-wide LLMIDE_MODEL so
// the search sub-call obeys the same model policy as the rest of the agent.
function webModel() {
  return process.env.LLMIDE_SEARCH_MODEL || process.env.LLMIDE_MODEL || anthropicDefaultModel();
}

// POST a single Messages request and walk pause_turn turns (server-tool loops
// can pause when they hit the per-turn tool-use cap). Bounded to avoid runaway.
async function runAnthropicWebTool({ apiKey, tool, userText, timeoutMs, signal, userId = null }) {
  if (!apiKey) throw new Error('Anthropic API key required for native web tools');
  let messages = [{ role: 'user', content: userText }];
  let last;
  const model = webModel();
  for (let turn = 0; turn < 4; turn++) {
    const res = await fixedHostFetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model, max_tokens: 2048, tools: [tool], messages }),
      signal: signal || AbortSignal.timeout(timeoutMs),
    }, { hosts: ['api.anthropic.com'], maxBytes: WEB_TOOL_MAX_BYTES });
    if (!res.ok) {
      let detail = '';
      try { detail = redactWithKey(await res.text(), apiKey).slice(0, 200); } catch { /* ignore */ }
      throw new Error(`Anthropic web tool ${res.status}${detail ? `: ${detail}` : ''}`);
    }
    last = await res.json();
    // Metered like any other model call when the caller names the user (the tool handlers do), so web tools count
    // toward caps and reports. Without a user or a usage block, the turn total is told it is incomplete.
    let metered = false;
    if (userId && last?.usage) {
      try {
        recordUsage(getDb(), {
          userId, provider: 'anthropic', model, source: 'api', endpoint: '/tools/web',
          inputTokens: last.usage.input_tokens, outputTokens: last.usage.output_tokens,
          cacheReadTokens: last.usage.cache_read_input_tokens, cacheCreationTokens: last.usage.cache_creation_input_tokens,
        });
        metered = true;
      } catch { /* never break a tool call */ }
    }
    if (!metered) noteUnmeteredModelCall();
    if (last.stop_reason === 'pause_turn' && Array.isArray(last.content)) {
      messages = [...messages, { role: 'assistant', content: last.content }];
      continue;
    }
    break;
  }
  return last;
}

// Collect text blocks (the model's synthesis) and any sources surfaced by a
// web_search/web_fetch tool-result block.
function parseAnthropicWeb(data) {
  const blocks = Array.isArray(data?.content) ? data.content : [];
  const answer = blocks.filter(b => b?.type === 'text').map(b => b.text).join('').trim();
  const sources = [];
  for (const b of blocks) {
    if ((b?.type === 'web_search_tool_result' || b?.type === 'web_fetch_tool_result')
        && Array.isArray(b.content)) {
      for (const r of b.content) {
        if (r && r.url) sources.push({ title: r.title || r.url, url: r.url });
      }
    }
  }
  return { answer, sources };
}

/**
 * Native web search via the Anthropic Messages API's built-in `web_search`
 * tool. Reuses the caller's Anthropic API key — no SerpAPI.
 * Returns { answer: "synthesized summary", sources: [{title, url}, ...] }.
 */
export async function searchWebViaAnthropic(query, { apiKey, timeoutMs = ANTHROPIC_TIMEOUT_MS, signal, userId = null } = {}) {
  if (!query || typeof query !== 'string') throw new Error('Query must be a non-empty string');
  const data = await runAnthropicWebTool({
    apiKey,
    userId,
    tool: { type: WEB_SEARCH_TOOL_TYPE, name: 'web_search', max_uses: 5 },
    userText: `Search the web for: ${query}\n\nReturn a concise summary of what you find, and list the most relevant sources with their URLs.`,
    timeoutMs,
    signal,
  });
  return parseAnthropicWeb(data);
}

/**
 * Native URL read via the Anthropic Messages API's built-in `web_fetch` tool.
 * Returns { title, text } (text is the model's synthesis of the page).
 */
export async function fetchUrlViaAnthropic(urlString, { apiKey, timeoutMs = ANTHROPIC_TIMEOUT_MS, signal, userId = null } = {}) {
  if (!urlString || typeof urlString !== 'string') throw new Error('URL must be a non-empty string');
  const data = await runAnthropicWebTool({
    apiKey,
    userId,
    tool: { type: WEB_FETCH_TOOL_TYPE, name: 'web_fetch', max_uses: 3 },
    userText: `Fetch this URL and report its contents: ${urlString}`,
    timeoutMs,
    signal,
  });
  const { answer, sources } = parseAnthropicWeb(data);
  return { title: sources[0]?.title || '', text: answer };
}

// Build the minimal env for a Claude CLI web subprocess (subscription login).
// Mirrors runtime.mjs's Anthropic CLI fallback: forward only ANTHROPIC_BASE_URL
// (+ ANTHROPIC_API_KEY when the operator set one) — never the full env.
function cliWebEnv() {
  return minimalCliEnv({
    ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL || '',
    ...(process.env.ANTHROPIC_API_KEY ? { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY } : {}),
  });
}

/**
 * Native web search via the `claude` CLI's built-in WebSearch tool — the
 * subscription-login path (no API key). Returns { answer, sources:[] } (the
 * CLI returns synthesized text with URLs inline rather than structured rows).
 */
export async function searchWebViaCli(query, { timeoutMs = CLI_TIMEOUT_MS, signal } = {}) {
  if (!query || typeof query !== 'string') throw new Error('Query must be a non-empty string');
  const prompt = `Search the web for: ${query}\n\nReturn a concise summary and list the most relevant sources with their URLs.`;
  const { stdout } = await spawnCli('anthropic', prompt, {
    args: anthropicWebCliArgs(prompt, { tool: 'WebSearch' }),
    env: cliWebEnv(),
    timeoutMs,
    signal,
  });
  noteUnmeteredModelCall();
  return { answer: String(stdout || '').trim(), sources: [] };
}

/**
 * Native URL read via the `claude` CLI's built-in WebFetch tool.
 * Returns { title:'', text } (CLI gives synthesized text, no separate title).
 */
export async function fetchUrlViaCli(urlString, { timeoutMs = CLI_TIMEOUT_MS, signal } = {}) {
  if (!urlString || typeof urlString !== 'string') throw new Error('URL must be a non-empty string');
  const prompt = `Fetch this URL and report its contents: ${urlString}`;
  const { stdout } = await spawnCli('anthropic', prompt, {
    args: anthropicWebCliArgs(prompt, { tool: 'WebFetch' }),
    env: cliWebEnv(),
    timeoutMs,
    signal,
  });
  noteUnmeteredModelCall();
  return { title: '', text: String(stdout || '').trim() };
}

/**
 * Call SerpAPI to search the web (optional fallback backend).
 * Returns { results: [{title, link, snippet}, ...] }.
 */
export async function searchWeb(query, { apiKey, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!apiKey) {
    throw new Error('SerpAPI key required. Set in vault or LLMIDE_SERPAPI_KEY env var.');
  }
  if (!query || typeof query !== 'string') {
    throw new Error('Query must be a non-empty string');
  }

  const url = new URL('https://serpapi.com/search');
  url.searchParams.set('q', query);
  url.searchParams.set('api_key', apiKey);

  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fixedHostFetch(url.toString(), { signal: controller.signal }, { hosts: ['serpapi.com'], maxBytes: SERPAPI_MAX_BYTES });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`SerpAPI ${res.status}: ${text.slice(0, 200)}`);
    }
    const data = await res.json();
    return {
      results: (data.organic_results || []).slice(0, 10).map(r => ({
        title: r.title,
        link: r.link,
        snippet: r.snippet || ''
      })),
    };
  } finally {
    clearTimeout(timeoutHandle);
  }
}

/** Largest page body the direct fetch reads; the rest is dropped and the text says so. */
export const MAX_FETCH_BODY_BYTES = 2 * 1024 * 1024;

/** Read at most `max` bytes of a response body, streamed. @returns {{ text: string, truncated: boolean }} */
async function readCappedText(res, max) {
  if (!res.body) return { text: await res.text().then((t) => t.slice(0, max)), truncated: false };
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (total + value.length > max) {
      chunks.push(value.subarray(0, max - total));
      total = max;
      truncated = true;
      try { await reader.cancel(); } catch { /* already closing */ }
      break;
    }
    chunks.push(value);
    total += value.length;
  }
  return { text: Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8'), truncated };
}

/**
 * Fetch a URL and extract text content.
 * Returns { text: "extracted markdown", title: "page title" }
 *
 * Every hop (the first request and each redirect, at most `maxRedirects`) goes through the pinned fetch
 * (server/pinned-fetch.mjs): the hostname is resolved once by the socket itself, every address is
 * classified, and only a checked address is dialled, so a DNS rebinding answer cannot steer a hop to a
 * private address. Redirects are followed manually and each Location is re-validated the same way. The
 * body is streamed and cut at MAX_FETCH_BODY_BYTES.
 *
 * `fetchImpl` is a test seam (a pinned fetch built with a fake resolver).
 */
export async function fetchUrl(urlString, { timeoutMs = DEFAULT_TIMEOUT_MS, maxRedirects = 5, fetchImpl, maxBytes = MAX_FETCH_BODY_BYTES } = {}) {
  if (!urlString || typeof urlString !== 'string') {
    throw new Error('URL must be a non-empty string');
  }

  let url;
  try {
    url = new URL(urlString);
  } catch {
    throw new Error(`Invalid URL: ${urlString}`);
  }

  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), timeoutMs);
  const doFetch = fetchImpl || makePinnedFetch();

  try {
    let currentUrl = url.toString();
    let res;
    for (let hop = 0; ; hop++) {
      res = await doFetch(currentUrl, { signal: controller.signal, redirect: 'manual' });
      const isRedirect = res.status >= 300 && res.status < 400 && res.headers.has('location');
      if (!isRedirect) break;
      try { await res.body?.cancel(); } catch { /* nothing to drain */ }
      if (hop >= maxRedirects) {
        throw new Error(`Too many redirects (>${maxRedirects}) fetching ${urlString}`);
      }
      currentUrl = new URL(res.headers.get('location'), currentUrl).toString();   // validated and pinned by the next doFetch
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} fetching ${urlString}`);
    }
    const { text: html, truncated } = await readCappedText(res, maxBytes);
    const title = extractTitle(html);
    let text = extractTextContent(html);
    if (truncated) text += `\n[page truncated at ${Math.round(maxBytes / 1024)} KB]`;
    return { text, title };
  } finally {
    clearTimeout(timeoutHandle);
  }
}

function extractTitle(html) {
  const match = html.match(/<title[^<>]*>([^<]+)<\/title>/i);
  return match ? match[1].trim() : '';
}

// Drop `<tag …>…</tag>` blocks in one linear pass. A lazy `[\s\S]*?` regex rescans to the end of the page
// for every unterminated opener, which blocks the event loop on a crafted page.
function stripElements(s, tag) {
  const openRe = new RegExp(`<${tag}`, 'gi');
  const closeRe = new RegExp(`</${tag}`, 'gi');
  let out = '';
  let i = 0;
  for (;;) {
    openRe.lastIndex = i;
    const a = openRe.exec(s);
    if (!a) break;
    closeRe.lastIndex = a.index + a[0].length;
    const b = closeRe.exec(s);
    if (!b) break;
    const gt = s.indexOf('>', b.index);
    if (gt < 0) break;
    out += s.slice(i, a.index);
    i = gt + 1;
  }
  return out + s.slice(i);
}

// Extract readable text from HTML, stripping tags and normalizing whitespace.
function extractTextContent(html) {
  let text = stripElements(html, 'script');
  text = stripElements(text, 'style');
  // Remove HTML tags (`[^<>]` stops at the next `<`, so the scan stays linear)
  text = text.replace(/<[^<>]*>/g, ' ');
  text = text.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  text = text.split('\n').map(line => line.trim()).filter(Boolean).join('\n');
  return text.slice(0, 8000); // Cap at 8KB
}
