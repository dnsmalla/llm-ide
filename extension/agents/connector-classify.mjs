// extension/agents/connector-classify.mjs
// Source-agnostic item classifier + to-do extractor for Source Connectors.
// One Claude call → JSON, retried once with a stricter prompt.
//
// Twin of agents/email-classify.mjs and deliberately NOT a reuse of it: that
// module's prompt opens "You are an email triage assistant" and its category
// set is mail-shaped (newsletter, receipt, otp), which produces nonsense
// labels for a Miro sticky or a Drive doc. Its ROUTE is also unusable here —
// /kb/email/classify requires top-level `subject`/`body` strings while the
// manifest engine's postClassification sends { body: { …fields } }.
//
// The output contract is fixed by the Mac side: SourceConnectorClassification
// decodes exactly { category, noteWorthy, summary, todos[{title,detail,due,priority}] }.

import { runClaude as defaultRunClaude, tryParseJSON } from '../providers/runtime.mjs';
import { routeOpts } from '../providers/tier-routing.mjs';
import { readFileSync } from 'node:fs';
import { loadPrompt } from '../core/prompts.mjs';
import { classifySchema, normalizeClassification } from './classify-shared.mjs';

// The one source for Claude model ids — see schema/models/anthropic-models.json.
const ANTHROPIC_DEFAULT_MODEL = JSON.parse(
  readFileSync(new URL('../../schema/models/anthropic-models.json', import.meta.url), 'utf8'),
).default;

const MODEL = process.env.LLMIDE_CONNECTOR_CLASSIFY_MODEL
           || process.env.LLMIDE_MODEL
           || ANTHROPIC_DEFAULT_MODEL;

// Source-neutral. `chatter` and `noise` are the connector equivalents of
// email's bulk categories: a "👍" sticky or an empty frame is real content
// that is not worth a note.
const CATEGORIES = new Set([
  'work', 'decision', 'action_request', 'meeting', 'reference',
  'design', 'chatter', 'noise', 'other',
]);
const SKIP = new Set(['chatter', 'noise']);
export const CLASSIFY_SCHEMA = classifySchema(CATEGORIES);
const MAX_TEXT_CHARS = 20_000;
// The prompt text lives in schema/prompts/connector-classify.md; its version is recorded on each usage row.
const PROMPT = loadPrompt('connector-classify');
export const PROMPT_REF = PROMPT.ref;

function buildPrompt({ source, title, date, text }, { strict = false } = {}) {
  const header = strict
    ? 'You MUST respond with a single JSON object and nothing else. No prose, no markdown fences. If you violate this, the call fails.'
    : 'Respond with a single JSON object matching the schema.';
  return PROMPT.render({
    header,
    sourceName: source || 'an external source',
    source: source || '',
    title: title || '',
    date: date || '',
    text: String(text ?? '').slice(0, MAX_TEXT_CHARS),
  });
}

export async function classifyConnectorItem(opts) {
  const { _runClaude = defaultRunClaude, userId } = opts;
  // Tier routing (`features.internal`) replaces the default model when it
  // resolves; otherwise the call is exactly as before.
  const claudeOpts = { userId, maxTokens: 1024, jsonSchema: CLASSIFY_SCHEMA, promptRef: PROMPT.ref, ...routeOpts(userId, 'internal', { model: MODEL }) };
  let parsed = tryParseJSON(await _runClaude(buildPrompt(opts), claudeOpts));
  if (!parsed) {
    parsed = tryParseJSON(await _runClaude(buildPrompt(opts, { strict: true }), claudeOpts));
  }
  if (!parsed || typeof parsed.category !== 'string') {
    const err = new Error('connector-classify: LLM did not return valid JSON');
    err.code = 'CONNECTOR_CLASSIFY_FAILED';
    throw err;
  }
  return normalizeClassification(parsed, { categories: CATEGORIES, skip: SKIP });
}
