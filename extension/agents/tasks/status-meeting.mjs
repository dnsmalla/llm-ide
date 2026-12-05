// The `meeting.repo_status` core task: a virtual status meeting about the open project. Four agents (Docs, Code,
// Graph, Self-Heal) each bring evidence the core read itself (agents/repo-status.mjs, no model); ONE model call then
// writes what they say to each other and the notes, from that evidence only. A status never depends on that text:
// each agent's first turn opens with the status the collectors decided, the model's notes have their own speaker, and
// the Moderator's verdict (built here) has the last word. With the desktop archivist the meeting is finalized as a
// live capture and filed in the Library like a meeting the Chrome extension captured. When the model cannot answer,
// the meeting still holds: each agent reads out its facts.
import { randomUUID } from 'node:crypto';
import { runClaude as defaultRunClaude, tryParseJSON } from '../../providers/runtime.mjs';
import { routeOpts } from '../../providers/tier-routing.mjs';
import { loadPrompt } from '../../core/prompts.mjs';
import { config } from '../../core/config.mjs';
import { listIncidents } from '../../kb/incidents.mjs';
import { ingestMeeting } from '../../kb/meetings.mjs';
import { finalizeSession, liveAckEnabled } from '../live-sessions.mjs';
import { collectRepoStatus, overallOf } from '../repo-status.mjs';

// The prompt text lives in schema/prompts/status-meeting.md; its version is recorded on each usage row.
const PROMPT = loadPrompt('status-meeting');
export const PROMPT_REF = PROMPT.ref;

export const MODERATOR = 'Moderator';
/** Speaks the model-written summary, conflicts and actions, so they never read as the Moderator's verdict. */
export const NOTE_TAKER = 'Note taker';
export const SPEAKERS = Object.freeze({ docs: 'Docs agent', code: 'Code agent', graph: 'Graph agent', selfHeal: 'Self-Heal agent' });
const NAMES = Object.values(SPEAKERS);
const WORD = Object.freeze({ ok: 'OK', warn: 'Warning', fail: 'Failing', unknown: 'Unknown' });
const MAX_TURNS = 8;     // four reports and at most four replies (the prompt's rule)
const MAX_TEXT = 1200;   // a caption holds 2000 characters (live-sessions.mjs MAX_TEXT_LEN)
const MAX_LIST = 5;

const S = { type: 'string' };
const O = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
export const MEETING_SCHEMA = O({
  turns: { type: 'array', items: O({ speaker: S, text: S }) },
  summary: S,
  conflicts: { type: 'array', items: S },
  actions: { type: 'array', items: O({ owner: S, text: S }) },
});

const text = (v) => (typeof v === 'string' ? v.trim().slice(0, MAX_TEXT) : '');
const list = (v) => (Array.isArray(v) ? v : []);

/** The model's reply as minutes, or null when it is not a usable meeting (every agent must have spoken). */
export function minutesOf(reply) {
  const parsed = tryParseJSON(reply);
  if (!parsed || !Array.isArray(parsed.turns)) return null;
  const turns = parsed.turns
    .map((t) => ({ speaker: t?.speaker, text: text(t?.text) }))
    .filter((t) => NAMES.includes(t.speaker) && t.text)
    .slice(0, MAX_TURNS);
  if (!NAMES.every((name) => turns.some((t) => t.speaker === name))) return null;
  return {
    turns,
    summary: text(parsed.summary),
    conflicts: list(parsed.conflicts).map(text).filter(Boolean).slice(0, MAX_LIST),
    actions: list(parsed.actions).map((a) => ({ owner: text(a?.owner), text: text(a?.text) })).filter((a) => a.text).slice(0, MAX_LIST),
  };
}

/** No model: each agent reads out its own facts. */
const scripted = (reports) => ({
  turns: reports.map((r) => ({ speaker: SPEAKERS[r.area], text: text(r.facts.join(' ')) })),
  summary: '',
  conflicts: [],
  actions: [],
});

/** Each agent's first turn opens with the status the collectors decided, whatever text follows it. */
function withStatus(turns, reports) {
  const opened = new Set();
  return turns.map((turn) => {
    const own = reports.find((r) => SPEAKERS[r.area] === turn.speaker);
    if (!own || opened.has(turn.speaker)) return turn;
    opened.add(turn.speaker);
    return { speaker: turn.speaker, text: text(`${WORD[own.status]}. ${turn.text}`) };
  });
}

const fail = (code, message) => Object.assign(new Error(message), { code });

export async function runStatusMeeting({ userId, projectRoot, signal, deps = {} }) {
  if (!projectRoot) throw fail('PROJECT_REQUIRED', 'The status meeting needs an open project.');
  if (typeof deps.git !== 'function') throw fail('TASK_NOT_IMPLEMENTED', 'The status meeting is not wired in this process.');
  const startedAt = (deps.now ?? Date.now)();
  const { repo, reports } = await (deps.collect ?? collectRepoStatus)({
    projectRoot,
    git: deps.git,
    selfHealOn: config.selfHeal,
    incidents: config.selfHeal ? (deps.listIncidents ?? listIncidents)(userId) : [],
  });
  const overall = overallOf(reports);
  const warnings = [];
  let minutes = null;
  try {
    const reply = await (deps.runClaude ?? defaultRunClaude)(
      PROMPT.render({ repo, evidence: JSON.stringify(reports) }),
      { userId, maxTokens: 1500, jsonSchema: MEETING_SCHEMA, promptRef: PROMPT.ref, signal, ...routeOpts(userId, 'autoTasks') },
    );
    minutes = minutesOf(reply);
    if (!minutes) warnings.push('The model reply was not a usable meeting, so each agent read out its facts.');
  } catch {
    warnings.push('The model could not be reached, so each agent read out its facts.');
  }
  // A Stop during or after the model call files nothing.
  if (signal?.aborted) throw fail('cancelled', 'cancelled');
  minutes ??= scripted(reports);

  const verdict = `Overall status: ${WORD[overall]}. ${reports.map((r) => `${SPEAKERS[r.area]}: ${WORD[r.status]}`).join('. ')}.`;
  const said = [
    { speaker: MODERATOR, text: `Status meeting for ${repo}. On the agenda: documentation, code, graph and Self-Heal.` },
    ...withStatus(minutes.turns, reports),
    ...(minutes.summary ? [{ speaker: NOTE_TAKER, text: `Summary: ${minutes.summary}` }] : []),
    ...minutes.conflicts.map((c) => ({ speaker: NOTE_TAKER, text: `Conflict: ${c}` })),
    ...minutes.actions.map((a) => ({ speaker: NOTE_TAKER, text: `Action for ${a.owner || 'the team'}: ${a.text}` })),
    { speaker: MODERATOR, text: `${verdict} These statuses come from the checks, not from the discussion.` },
  ];
  const transcript = said.map((line) => `[${line.speaker}] ${line.text}`).join('\n');
  const sessionId = randomUUID();
  const title = `Repo status meeting: ${repo}`;
  const archived = (deps.ackEnabled ?? liveAckEnabled)();
  if (archived) {
    // Held for the desktop archivist, which writes the Library note and acks. One second apart: a virtual meeting
    // has no speaking times, so the stamps only keep the order.
    const captions = said.map((line, i) => ({ ...line, ts: startedAt + i * 1000, source: 'virtual-meeting' }));
    (deps.finalize ?? finalizeSession)(userId, sessionId, {
      captions, meetingTitle: title, startedAt, durationSec: captions.length, language: 'en',
    });
  } else {
    // No archivist (LLMIDE_LIVE_ACK unset). A finalized live session is dropped after 30 minutes TOGETHER WITH its
    // `meetings` row (live-sessions.mjs evictOld), so the meeting is stored directly and never enters the live map.
    (deps.ingest ?? ingestMeeting)(userId, {
      id: sessionId,
      title,
      date: new Date(startedAt).toISOString(),
      duration: said.length,
      language: 'en',
      participants: [MODERATOR, ...NAMES, NOTE_TAKER],
      transcript,
      meta: { platform: 'virtual', overall },
    });
  }
  return {
    summary: archived ? `${verdict} The meeting is being filed in the Library.` : verdict,
    output: transcript,
    warnings,
    result: { sessionId, repo, overall, reports, summary: minutes.summary, conflicts: minutes.conflicts, actions: minutes.actions },
  };
}
