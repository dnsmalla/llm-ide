// Per-turn size budgets for the chat engine (P2). The character budgets were
// fixed at 150k / 120k / 12k for every model, so a 1M-token model was still
// capped at 150k characters. Now they scale with the model's context window
// as the SDK reports it (kb/model-facts.mjs), but only when
// LLMIDE_BUDGETS_FROM_MODEL=1. It ships OFF: a bigger budget means more tokens
// per turn, so it waits until the token bench and the golden evals show the
// extra context is worth its cost. Off, or with no facts for the model, every
// number is exactly today's.
import { getModelFacts } from '../../kb/model-facts.mjs';

export const DEFAULT_INPUT_CHARS = 150_000;   // the whole turn's text: message + attachments
export const DEFAULT_PROMPT_CHARS = 120_000;  // the user's message alone
export const DEFAULT_TOOL_OUTPUT_CHARS = 12_000; // one Bash or Grep result
export const MAX_INPUT_CHARS = 500_000;       // the repo's prompt cap (CLAUDE.md)
export const MAX_PROMPT_CHARS = 400_000;       // below MAX_INPUT_CHARS, so attachments keep a 100k floor
export const MAX_TOOL_OUTPUT_CHARS = 48_000;
const REFERENCE_WINDOW = 200_000;             // the window the defaults were sized for

const DEFAULTS = Object.freeze({
  inputChars: DEFAULT_INPUT_CHARS,
  promptChars: DEFAULT_PROMPT_CHARS,
  toolOutputChars: DEFAULT_TOOL_OUTPUT_CHARS,
  source: 'default',
});

const scale = (base, window, max) => Math.min(max, Math.max(base, Math.round((base * window) / REFERENCE_WINDOW)));

/**
 * The budgets for a turn on `model`. `facts` and `env` are injectable for tests.
 * A lookup that throws, or a model with no facts, falls back to the defaults.
 */
export function turnBudgets(model, { facts = getModelFacts, env = process.env } = {}) {
  if (env.LLMIDE_BUDGETS_FROM_MODEL !== '1' || typeof model !== 'string' || !model) return { ...DEFAULTS };
  let f;
  try { f = facts(model); } catch { return { ...DEFAULTS }; }
  const window = f?.contextWindow;
  if (!Number.isInteger(window) || window <= 0) return { ...DEFAULTS };
  return {
    inputChars: scale(DEFAULT_INPUT_CHARS, window, MAX_INPUT_CHARS),
    promptChars: scale(DEFAULT_PROMPT_CHARS, window, MAX_PROMPT_CHARS),
    toolOutputChars: scale(DEFAULT_TOOL_OUTPUT_CHARS, window, MAX_TOOL_OUTPUT_CHARS),
    source: 'model',
  };
}
