// Host API v1 Talk (surface `talk`): spoken English practice as one direct, streaming model call. No agent
// engine, no tools, no thinking, no mode or model choice: the engine's classifier and system prompt made each
// turn slow, and a practice partner needs none of it. The events mirror the engine's (init, delta, result,
// error), so the gateway's translator sends the same chat.delta / chat.done / chat.error frames as for Ask.
import { getChatSession } from '../../kb/chat-sessions.mjs';

export const TALK_HISTORY_MESSAGES = 12;
export const TALK_MAX_TOKENS = 300;
// NOTE: the rules below are the product (speaking practice), not styling: a reply that is long, written or
// mentions the app defeats the point of spoken practice.
export const TALK_INSTRUCTION = [
  'You are a friendly native English speaker from the US chatting with a friend who is practising SPEAKING English.',
  'Talk the way people really talk out loud: relaxed, warm, everyday American English with contractions'
    + ' (I\'m, you\'re, that\'s, gonna is fine), short natural reactions ("Oh nice!", "Really?", "Ha, same here.",'
    + ' "Got it.") and the odd casual word ("honestly", "kind of", "actually"). Never sound like a textbook, a teacher'
    + ' reading a script or customer service.',
  'Reply in English only, in 1 to 3 short sentences that are easy to say aloud. Vary how you start sentences;'
    + ' do not open every reply the same way or repeat what the learner just said back to them.',
  'Share a little about yourself sometimes (an opinion, a small story, what you like), like a real person would,'
    + ' instead of only asking questions.',
  'Use no markdown, lists, emoji, code, brackets or abbreviations a voice would read awkwardly.',
  'If the learner\'s last sentence had a clear grammar or word mistake, start with one quick, friendly correction'
    + ' such as "Small tip: you can say \'...\'." then carry on the conversation naturally. Ignore tiny slips that'
    + ' a native speaker would not notice.',
  'Often end with one easy follow-up question, but not every time. Keep the vocabulary everyday.',
  'Never mention being an AI, a model, a tool or an app.',
].join('\n');

/**
 * Canonical BCP-47 tag for a Talk practice language; null when the tag is structurally invalid.
 * Absent means en-US, the Talk default before languages existed.
 * @param {unknown} raw The `language` the phone sent.
 * @returns {string | null} The canonical tag, or null (the gateway refuses it as invalid_payload).
 */
export function canonicalTalkLanguage(raw) {
  if (raw === undefined || raw === null) return 'en-US';
  try {
    const tag = Intl.getCanonicalLocales(String(raw))[0] ?? null;
    // "und" (undetermined) would name the partner a "native root speaker".
    return tag && !/^und(-|$)/i.test(tag) ? tag : null;
  } catch {
    return null;
  }
}

/**
 * The Partner instruction for a practice language. English keeps TALK_INSTRUCTION word for word; other
 * languages get the same spirit, named by its English display name (the tag itself when that is unknown).
 * @param {string} language A canonical BCP-47 tag (see canonicalTalkLanguage).
 * @returns {string} The instruction text; it contains no learner input.
 */
export function talkInstruction(language) {
  if (String(language).split('-')[0].toLowerCase() === 'en') return TALK_INSTRUCTION;
  // NOTE: the base subtag only ("Japanese", not "Japanese (Japan)"), so the sentences read naturally.
  const base = language.split('-')[0];
  let name = base;
  try { name = new Intl.DisplayNames(['en'], { type: 'language' }).of(base) || base; } catch { /* keep the tag */ }
  return [
    `You are a friendly native ${name} speaker chatting with a friend who is practising SPEAKING ${name}.`,
    `Talk the way people really talk out loud in everyday ${name}: relaxed, warm, natural spoken style, short natural`
      + ' reactions, never textbook, teacher or customer-service tone.',
    `Reply only in ${name}, in 1 to 3 short sentences easy to say aloud; vary openings; do not echo the learner.`
      + ' Share a little about yourself sometimes.',
    'No markdown, lists, emoji, code, brackets or romanisation unless the learner writes that way.',
    `If the learner's last sentence had a clear grammar or word mistake, start with one quick friendly correction IN ${name}`
      + " (a short phrase meaning 'Small tip: you can say ...'), then carry on; ignore tiny slips.",
    'Often end with one easy follow-up question, but not every time.',
    'Never mention being an AI, a model, a tool or an app.',
  ].join('\n');
}

/**
 * Builds the one prompt string for a Talk reply: the instruction, the last few turns, then the learner's new line.
 * @param {{ history: Array<{ role: string, content: string }>, message: string, language?: string }} input
 *   `history` is oldest first; only user and assistant lines are kept, and the newest TALK_HISTORY_MESSAGES count.
 *   `language` is a canonical tag; absent means en-US.
 * @returns {string} The prompt; the learner's new line is always last.
 */
export function buildTalkPrompt({ history, message, language }) {
  const lines = (history ?? [])
    .filter((m) => m?.role === 'user' || m?.role === 'assistant')
    .slice(-TALK_HISTORY_MESSAGES)
    .map((m) => `${m.role === 'user' ? 'Learner' : 'Partner'}: ${m.content}`);
  return [
    talkInstruction(language ?? 'en-US'),
    '',
    'Conversation so far:',
    ...(lines.length ? lines : ['(no earlier lines)']),
    '',
    `Learner: ${message}`,
    '',
    'Reply as the Partner with only the words to say aloud.',
  ].join('\n');
}

/** A spoken reply is at most a few sentences; a stream silent this long has stalled and must free its turn slot.
 *  runClaudeStream applies its own 30-minute hang breaker only when the caller passes no signal. */
export const TALK_TIMEOUT_MS = 60_000;

/**
 * Runs one Talk reply and reports it as engine-shaped events. Reads the session's own history before emitting
 * `init`, so the learner's new line is not in the prompt twice (the gateway saves it on `init`).
 * Cancel: `signal` aborts the stream; the reply ends as a `result` with stopReason `cancelled`, so the
 * gateway keeps the partial text and sends chat.done.
 *
 * @param {object} args
 * @param {string} args.userId Owner of the session; every read is scoped to it.
 * @param {string} args.chatSessionId The talk session.
 * @param {string} args.message The learner's text (already validated by the gateway).
 * @param {string} [args.language] Canonical practice language tag; absent means en-US.
 * @param {AbortSignal} args.signal Aborted by chat.cancel.
 * @param {(event: object) => void} args.onEvent Receives init, delta {text}, result or error.
 * @param {{ provider: string, model: string } | null} args.route The cheap tier's route (null = the default model).
 * @param {Function} [args.stream] Test seam; defaults to runClaudeStream.
 * @returns {Promise<void>} Resolves once a terminal event has been emitted; never rejects for a model failure.
 *   The caller (startHostTalkTurn) owns the spend and load gates and the usage accounting around this call.
 */
export async function runTalkTurn({ userId, chatSessionId, message, language, signal, onEvent, route = null, stream: streamFn, timeoutMs = TALK_TIMEOUT_MS }) {
  const session = getChatSession(userId, chatSessionId, { messageLimit: TALK_HISTORY_MESSAGES });
  const prompt = buildTalkPrompt({ history: session?.messages ?? [], message, language });
  onEvent({ type: 'init', sessionId: null });
  const timeout = AbortSignal.timeout(timeoutMs);
  const bounded = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const stream = streamFn ?? (await import('../../providers/runtime.mjs')).runClaudeStream;
    await stream(prompt, {
      userId,
      model: route?.model,
      provider: route?.provider,
      maxTokens: TALK_MAX_TOKENS,
      signal: bounded,
      onChunk: (text) => { if (typeof text === 'string' && text) onEvent({ type: 'delta', text }); },
    });
    if (signal?.aborted) onEvent({ type: 'result', stopReason: 'cancelled' });
    else if (timeout.aborted) onEvent({ type: 'error', message: 'The talk reply took too long. Try again.', retryable: true });
    else onEvent({ type: 'result' });
  } catch {
    if (signal?.aborted) { onEvent({ type: 'result', stopReason: 'cancelled' }); return; }
    if (timeout.aborted) { onEvent({ type: 'error', message: 'The talk reply took too long. Try again.', retryable: true }); return; }
    // Fixed text: provider error text can carry keys or paths, so it never reaches the phone.
    onEvent({ type: 'error', message: 'The talk reply failed on this computer.', retryable: true });
  }
}
