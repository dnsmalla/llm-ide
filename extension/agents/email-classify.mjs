// extension/agents/email-classify.mjs
// Stateless email classifier + to-do extractor.  One Claude call → JSON.
// Retries once with a stricter prompt if the first attempt isn't parseable.
// Modeled on agents/summarize.mjs.

import { runClaude as defaultRunClaude, tryParseJSON } from '../providers/runtime.mjs';
import { routeOpts } from '../providers/tier-routing.mjs';
import { readFileSync } from 'node:fs';
import { loadPrompt } from '../core/prompts.mjs';
import { classifySchema, normalizeClassification } from './classify-shared.mjs';

// The one source for Claude model ids — see schema/models/anthropic-models.json.
const ANTHROPIC_DEFAULT_MODEL = JSON.parse(
  readFileSync(new URL('../../schema/models/anthropic-models.json', import.meta.url), 'utf8'),
).default;

// Default to the same model summarize uses (proven to work with whatever
// provider/key the deployment has) — a wrong/inaccessible model surfaces as a
// 500 from the classify route. Set LLMIDE_EMAIL_CLASSIFY_MODEL to a cheaper
// model (e.g. a Haiku) where that model is available.
const MODEL = process.env.LLMIDE_EMAIL_CLASSIFY_MODEL
           || process.env.LLMIDE_MODEL
           || ANTHROPIC_DEFAULT_MODEL;

// The prompt text lives in schema/prompts/email-classify.md; its version is recorded on each usage row.
const PROMPT = loadPrompt('email-classify');
export const PROMPT_REF = PROMPT.ref;

const CATEGORIES = new Set([
  'personal', 'work', 'action_request', 'meeting',
  'newsletter', 'marketing', 'receipt', 'notification', 'otp', 'other',
]);
// Categories that are never note-worthy regardless of what the model says.
const SKIP = new Set(['newsletter', 'marketing', 'receipt', 'notification', 'otp']);
export const CLASSIFY_SCHEMA = classifySchema(CATEGORIES);

function buildPrompt({ subject, from, date, body }, { strict = false } = {}) {
  const header = strict
    ? 'You MUST respond with a single JSON object and nothing else. No prose, no markdown fences. If you violate this, the call fails.'
    : 'Respond with a single JSON object matching the schema.';
  return PROMPT.render({ header, from, date, subject, body });
}

export async function classifyEmail(opts) {
  const { _runClaude = defaultRunClaude, userId } = opts;
  // Tier routing (`features.internal`) replaces the default model when it
  // resolves; otherwise the call is exactly as before.
  const claudeOpts = { userId, maxTokens: 1024, jsonSchema: CLASSIFY_SCHEMA, promptRef: PROMPT.ref, ...routeOpts(userId, 'internal', { model: MODEL }) };
  // The model that actually answered (a routed call may fall back to MODEL);
  // only the real runClaude reports it — a test stub leaves the routed one.
  let ranModel = claudeOpts.model;
  claudeOpts.onModel = (m) => { ranModel = m; };
  const first = await _runClaude(buildPrompt(opts), claudeOpts);
  let parsed = tryParseJSON(first);
  if (!parsed) {
    const retry = await _runClaude(buildPrompt(opts, { strict: true }), claudeOpts);
    parsed = tryParseJSON(retry);
  }
  if (!parsed || typeof parsed.category !== 'string') {
    const err = new Error('email-classify: LLM did not return valid JSON');
    err.code = 'EMAIL_CLASSIFY_FAILED';
    throw err;
  }
  return { ...normalizeClassification(parsed, { categories: CATEGORIES, skip: SKIP }), model: ranModel };
}
