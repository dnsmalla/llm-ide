// Adapters for golden evals: each one calls a REAL feature function with a forced model.
// Imports the feature modules, so only the eval runner (scripts/eval.mjs, tests) loads this file.

import { classifyEmail } from '../agents/email-classify.mjs';
import { classifyConnectorItem } from '../agents/connector-classify.mjs';
import { summarizeTranscript } from '../agents/summarize.mjs';
import { analyzeRisks } from '../agents/risk.mjs';
import { PROMPT_REF as EMAIL_PROMPT } from '../agents/email-classify.mjs';
import { PROMPT_REF as CONNECTOR_PROMPT } from '../agents/connector-classify.mjs';
import { PROMPT_REF as SUMMARIZE_PROMPT } from '../agents/summarize.mjs';
import { PROMPT_REF as RISK_PROMPT } from '../agents/risk.mjs';

// Keep in step with the keys returned by makeAdapters (a test checks it).
export const FAMILIES = ['email-classify', 'connector-classify', 'summarize', 'risk'];

/**
 * @param {{ runClaude: Function, userId: string }} deps runClaude is providers/runtime.mjs's (or a fake)
 * @returns {Record<string, (input, { model, signal }) => Promise<object>>}
 */
export function makeAdapters({ runClaude, userId }) {
  // Every override below stops a feature from swapping the model the run is measuring.
  const forced = (model, signal) => (prompt, opts = {}) => runClaude(prompt, {
    ...opts,
    model, // the model under test wins over the feature's own default
    provider: undefined, // a tier-routed provider could answer with a different model
    routeFallback: undefined, // a route failure would retry on the feature's default model
    autoFallback: false, // a usage-cap fallback must not swap the model under test
    signal, // lets the runner's timeout abort the call
    userId, // ledger attribution for this run's user
  });
  // `promptRef` tells the runner which prompt version the adapter runs (recorded on each case result).
  const adapter = (fn, promptRef) => Object.assign(fn, { promptRef });
  return {
    'email-classify': adapter((input, { model, signal } = {}) =>
      classifyEmail({ ...input, userId, _runClaude: forced(model, signal) }), EMAIL_PROMPT),
    'connector-classify': adapter((input, { model, signal } = {}) =>
      classifyConnectorItem({ ...input, userId, _runClaude: forced(model, signal) }), CONNECTOR_PROMPT),
    summarize: adapter((input, { model, signal } = {}) =>
      summarizeTranscript({ ...input, userId, _runClaude: forced(model, signal) }), SUMMARIZE_PROMPT),
    // The case input is { tasks } (the plan); the output is the plan with each task's risk and riskReason.
    risk: adapter((input, { model, signal } = {}) =>
      analyzeRisks(userId, { plan: { tasks: input.tasks }, _runClaude: forced(model, signal) }), RISK_PROMPT),
  };
}
