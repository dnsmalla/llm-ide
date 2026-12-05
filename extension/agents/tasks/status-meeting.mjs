// The `meeting.repo_status` core task: a virtual status meeting about the open project. The attendees are the built-in
// agents the caller kept (Docs, Code, Graph, Self-Heal; all four by default) and its folder agents. Each brings evidence
// the core read itself (agents/repo-status.mjs, no model); ONE model call then
// writes what they say to each other and the notes, from that evidence only. That call uses the model Settings →
// Model routing names for the "Status meeting" role and no other (no fallback). A status never depends on that
// text: each agent's first turn opens with the status the collectors decided, the model's notes have their own
// speaker, and the Moderator's verdict (built here) has the last word. With the desktop archivist the meeting is
// finalized as a live capture and filed in the Library like a meeting the Chrome extension captured. When the model
// cannot answer, the meeting still holds: each agent reads out its facts.
import { randomUUID } from 'node:crypto';
import { runClaude as defaultRunClaude, ranOn, tryParseJSON } from '../../providers/runtime.mjs';
import { featureTierName, resolveFeatureRoute } from '../../providers/tier-routing.mjs';
import { loadPrompt } from '../../core/prompts.mjs';
import { config } from '../../core/config.mjs';
import { getDb } from '../../kb/db.mjs';
import { resolveModel as usageDecision } from '../../kb/usage.mjs';
import { listIncidents } from '../../kb/incidents.mjs';
import { ingestMeeting } from '../../kb/meetings.mjs';
import { finalizeSession, liveAckEnabled } from '../live-sessions.mjs';
import { BUILTIN_AREAS, MAX_CUSTOM_AGENTS, collectRepoStatus, overallOf, parseCustomAgent } from '../repo-status.mjs';

// The prompt text lives in schema/prompts/status-meeting.md; its version is recorded on each usage row.
const PROMPT = loadPrompt('status-meeting');
export const PROMPT_REF = PROMPT.ref;

export const MODERATOR = 'Moderator';
/** Speaks the model-written summary, conflicts and actions, so they never read as the Moderator's verdict. */
export const NOTE_TAKER = 'Note taker';
export const SPEAKERS = Object.freeze({ docs: 'Docs agent', code: 'Code agent', graph: 'Graph agent', selfHeal: 'Self-Heal agent' });
const WORD = Object.freeze({ ok: 'OK', warn: 'Warning', fail: 'Failing', unknown: 'Unknown' });
const MAX_REPLIES = 4;   // each agent reports once, then at most four replies (the prompt's rule)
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
const fail = (code, message) => Object.assign(new Error(message), { code });

/** The name an agent speaks under: a built-in area's fixed name, or the name the user gave a folder agent. */
const speakerOf = (report) => (report.area === 'folder' ? report.name : SPEAKERS[report.area]);

/**
 * Who attends, from the task's args: the built-in agents the caller kept (all four when it names none) and its folder
 * agents ("Name=folder"). A name is used once: no two agents, and no agent and the Moderator or the Note taker, speak
 * under the same name.
 */
export function attendeesOf(args = {}) {
  const agents = Array.isArray(args.agents) ? BUILTIN_AREAS.filter((area) => args.agents.includes(area)) : [...BUILTIN_AREAS];
  const taken = new Set([MODERATOR, NOTE_TAKER, ...Object.values(SPEAKERS)].map((name) => name.toLowerCase()));
  const custom = [];
  for (const entry of Array.isArray(args.custom) ? args.custom.slice(0, MAX_CUSTOM_AGENTS) : []) {
    const agent = parseCustomAgent(entry);
    if (!agent || taken.has(agent.name.toLowerCase())) {
      throw fail('TASK_BAD_ARG', `"${String(entry).slice(0, 60)}" is not a usable agent. Give it a name no other agent has (letters, digits, spaces) and a folder inside the project.`);
    }
    taken.add(agent.name.toLowerCase());
    custom.push(agent);
  }
  if (agents.length + custom.length === 0) throw fail('TASK_BAD_ARG', 'The meeting needs at least one agent.');
  return { agents, custom };
}

/** The model's reply as minutes, or null when it is not a usable meeting (every attending agent must have spoken). */
export function minutesOf(reply, names) {
  const parsed = tryParseJSON(reply);
  if (!parsed || !Array.isArray(parsed.turns)) return null;
  const turns = parsed.turns
    .map((t) => ({ speaker: t?.speaker, text: text(t?.text) }))
    .filter((t) => names.includes(t.speaker) && t.text)
    .slice(0, names.length + MAX_REPLIES);
  if (!names.every((name) => turns.some((t) => t.speaker === name))) return null;
  return {
    turns,
    summary: text(parsed.summary),
    conflicts: list(parsed.conflicts).map(text).filter(Boolean).slice(0, MAX_LIST),
    actions: list(parsed.actions).map((a) => ({ owner: text(a?.owner), text: text(a?.text) })).filter((a) => a.text).slice(0, MAX_LIST),
  };
}

/** No model: each agent reads out its own facts. */
const scripted = (reports) => ({
  turns: reports.map((r) => ({ speaker: speakerOf(r), text: text(r.facts.join(' ')) })),
  summary: '',
  conflicts: [],
  actions: [],
});

/** Each agent's first turn opens with the status the collectors decided, whatever text follows it. */
function withStatus(turns, reports) {
  const opened = new Set();
  return turns.map((turn) => {
    const own = reports.find((r) => speakerOf(r) === turn.speaker);
    if (!own || opened.has(turn.speaker)) return turn;
    opened.add(turn.speaker);
    return { speaker: turn.speaker, text: text(`${WORD[own.status]}. ${turn.text}`) };
  });
}

/** The Settings → Model routing role that names the meeting's model (API v176). */
export const MEETING_ROLE = 'meeting';

/**
 * The one model the meeting may use: the tier Settings names for the `meeting` role, else the built-in default
 * (no model option). `blocked` says why no model is called at all: any other model would not be the one the user
 * chose. Two things block: a chosen tier that cannot be used, and the usage limits.
 */
function meetingModel(userId, deps) {
  const tier = (deps.tierName ?? featureTierName)(userId, MEETING_ROLE);
  const route = (deps.route ?? resolveFeatureRoute)(userId, MEETING_ROLE);
  if (tier && !route) return { blocked: `The ${tier} model chosen for the meeting in Settings cannot be used right now` };
  const opts = route ? { provider: route.provider, model: route.model } : {};
  // The call passes `autoFallback: false`, which also skips runClaude's own usage-limit check, so the limits are
  // read here. They may only confirm this model: where they would stop it or run another one, no model is called.
  const target = ranOn(opts);
  let decision = null;
  try {
    decision = (deps.usage ?? ((...args) => usageDecision(getDb(), ...args)))(userId, target.provider, new Date(), { preferModel: target.model });
  } catch { /* as in runClaude: a limits read that fails never blocks the call */ }
  const stopped = decision?.status === 'paused' || (decision?.engaged && decision.model && decision.model !== target.model);
  return stopped ? { blocked: `The usage limits set in Settings do not allow ${target.model} right now` } : { opts };
}

export async function runStatusMeeting({ userId, projectRoot, args = {}, signal, deps = {} }) {
  if (!projectRoot) throw fail('PROJECT_REQUIRED', 'The status meeting needs an open project.');
  if (typeof deps.git !== 'function') throw fail('TASK_NOT_IMPLEMENTED', 'The status meeting is not wired in this process.');
  const attending = attendeesOf(args);
  const startedAt = (deps.now ?? Date.now)();
  const { repo, reports } = await (deps.collect ?? collectRepoStatus)({
    projectRoot,
    git: deps.git,
    selfHealOn: config.selfHeal,
    incidents: config.selfHeal ? (deps.listIncidents ?? listIncidents)(userId) : [],
    agents: attending.agents,
    custom: attending.custom,
  });
  const names = reports.map(speakerOf);
  const overall = overallOf(reports);
  const warnings = [];
  let minutes = null;
  let model = null;
  const choice = meetingModel(userId, deps);
  if (choice.blocked) {
    warnings.push(`${choice.blocked}, so each agent read out its facts.`);
  } else {
    try {
      const reply = await (deps.runClaude ?? defaultRunClaude)(
        // Each agent under the name it speaks with: the model never sees an internal area id.
        PROMPT.render({
          repo,
          agents: names.join(', '),
          evidence: JSON.stringify(reports.map((r) => ({ speaker: speakerOf(r), status: r.status, facts: r.facts }))),
        }),
        // This model or none: `autoFallback: false` stops the usage ledger swapping the model (meetingModel made the
        // limits check), and no `routeFallback` is passed, so a failed call is never retried on another model.
        {
          userId, maxTokens: 1500, jsonSchema: MEETING_SCHEMA, promptRef: PROMPT.ref, signal,
          ...choice.opts, autoFallback: false, onModel: (_asked, ran) => { model = ran?.model ?? null; },
        },
      );
      minutes = minutesOf(reply, names);
      if (!minutes) warnings.push('The model reply was not a usable meeting, so each agent read out its facts.');
    } catch {
      warnings.push('The model could not be reached, so each agent read out its facts.');
    }
  }
  // Only a model whose text is in the meeting is named.
  if (!minutes) model = null;
  // A Stop during or after the model call files nothing.
  if (signal?.aborted) throw fail('cancelled', 'cancelled');
  minutes ??= scripted(reports);

  const verdict = `Overall status: ${WORD[overall]}. ${reports.map((r) => `${speakerOf(r)}: ${WORD[r.status]}`).join('. ')}.`;
  const said = [
    { speaker: MODERATOR, text: `Status meeting for ${repo}. Attending: ${names.join(', ')}.` },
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
      participants: [MODERATOR, ...names, NOTE_TAKER],
      transcript,
      meta: { platform: 'virtual', overall },
    });
  }
  // The run's one-line summary also says who wrote the discussion, or why no model did.
  const note = warnings[0] ?? (model ? `Written by ${model}.` : '');
  return {
    summary: [verdict, note, archived ? 'The meeting is being filed in the Library.' : ''].filter(Boolean).join(' '),
    output: transcript,
    warnings,
    result: { sessionId, repo, overall, model, reports, summary: minutes.summary, conflicts: minutes.conflicts, actions: minutes.actions },
  };
}
