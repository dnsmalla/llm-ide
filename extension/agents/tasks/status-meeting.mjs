// The `meeting.repo_status` core task: a virtual status meeting about the open project. The attendees are the built-in
// agents the caller kept (Docs, Code, Graph, Self-Heal; all four by default) and its folder agents. Each brings evidence
// the core read itself (agents/repo-status.mjs, no model); ONE model call then
// writes what they say to each other and the notes, from that evidence only. That call uses the model Settings →
// Model routing names for the "Status meeting" role and no other (no fallback). A status never depends on that
// text: each agent's first turn opens with the status the collectors decided, the model's notes have their own
// speaker, and the Moderator's verdict (built here) has the last word. With the desktop archivist the meeting is
// finalized as a live capture and filed in the Library like a meeting the Chrome extension captured. When the model
// cannot answer, the meeting still holds: each agent reads out its facts.
//
// The same task also serves the interactive meeting of the Live → Agent tab, where nothing happens until the user
// asks: `args.ask` is one question, answered by the one agent the user called (agents/meeting-route.mjs) from its
// own fresh evidence, with `args.history` (the meeting's newest lines) so it can follow the talk; `args.file` saves
// the chat the user ended. Neither files anything by itself.
import { createHash, randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { runClaude as defaultRunClaude, ranOn, tryParseJSON } from '../../providers/runtime.mjs';
import { featureTierName, resolveFeatureRoute } from '../../providers/tier-routing.mjs';
import { loadPrompt } from '../../core/prompts.mjs';
import { config } from '../../core/config.mjs';
import { sanitizeForPrompt } from '../../core/utils.mjs';
import { getDb } from '../../kb/db.mjs';
import { resolveModel as usageDecision } from '../../kb/usage.mjs';
import { listIncidents } from '../../kb/incidents.mjs';
import { ingestMeeting } from '../../kb/meetings.mjs';
import { finalizeSession, liveAckEnabled } from '../live-sessions.mjs';
import { BUILTIN_AREAS, MAX_CUSTOM_AGENTS, collectRepoStatus, overallOf, parseCustomAgent, parseAgentProfile, defaultSkillFor } from '../repo-status.mjs';
import { routeQuestion } from '../meeting-route.mjs';

// The prompt text lives in schema/prompts/status-meeting.md; its version is recorded on each usage row.
const PROMPT = loadPrompt('status-meeting');
export const PROMPT_REF = PROMPT.ref;
// The interactive meeting's prompt: one agent answers one question (schema/prompts/status-meeting-ask.md).
const ASK_PROMPT = loadPrompt('status-meeting-ask');
export const ASK_PROMPT_REF = ASK_PROMPT.ref;
const MAX_QUESTION = 1000;
const MAX_FILED_LINES = 200;
// The meeting so far that an agent hears with a question: enough to follow the talk, small enough for a quick call.
const MAX_HISTORY = 12;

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

// One line, always: a line break inside a text would start a forged "[Speaker] ..." line in the filed transcript.
const text = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT) : '');
const list = (v) => (Array.isArray(v) ? v : []);
const fail = (code, message) => Object.assign(new Error(message), { code });

/** The name an agent speaks under: a built-in area's fixed name, or the name the user gave a folder agent. */
const speakerOf = (report) => report.name || (report.area === 'folder' ? report.name : SPEAKERS[report.area]);

/**
 * Who attends, from the task's args: the built-in agents the caller kept (all four when it names none) and its folder
 * agents ("Name=folder"). A name is used once: no two agents, and no agent and the Moderator or the Note taker, speak
 * under the same name.
 */
const MAX_PROFILES = 8;

/** The desktop's per-agent profiles, when it sent them. Null when it sent the legacy area/folder args. */
function profilesOf(args) {
  if (!Array.isArray(args.profiles)) return null;
  const taken = new Set([MODERATOR, NOTE_TAKER, 'You'].map((name) => name.toLowerCase()));
  const profiles = [];
  for (const raw of args.profiles.slice(0, MAX_PROFILES)) {
    const profile = parseAgentProfile(raw);
    if (!profile || taken.has(profile.name.toLowerCase())) {
      throw fail('TASK_BAD_ARG', 'An agent needs a unique name, a valid source, and a skill id when one is given.');
    }
    taken.add(profile.name.toLowerCase());
    profiles.push(profile);
  }
  if (profiles.length === 0) throw fail('TASK_BAD_ARG', 'The meeting needs at least one agent.');
  return profiles;
}

export function attendeesOf(args = {}) {
  const profiles = profilesOf(args);
  if (profiles) return { profiles };
  const agents = Array.isArray(args.agents) ? BUILTIN_AREAS.filter((area) => args.agents.includes(area)) : [...BUILTIN_AREAS];
  // "You" is the user's own name in the chat of the interactive meeting.
  const taken = new Set([MODERATOR, NOTE_TAKER, 'You', ...Object.values(SPEAKERS)].map((name) => name.toLowerCase()));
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

/** The unified profile list for either arg shape. */
function profilesFor(attending) {
  if (Array.isArray(attending.profiles)) return attending.profiles;
  return [
    ...attending.agents.map((area) => ({ name: SPEAKERS[area], source: area, folder: '', skillId: defaultSkillFor(area), template: '' })),
    ...attending.custom.map((c) => ({ name: c.name, source: 'folder', folder: c.folder, skillId: defaultSkillFor('folder'), template: '' })),
  ];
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
 * One fact or name as one prompt line. A file name or a commit subject can hold a line break, which would start a
 * fake fact line for the model; so line breaks become spaces, tabs too, and other control characters are removed.
 */
export function cleanFact(value) {
  return String(value ?? '')
    .replace(new RegExp("\\r\\n|[\\r\\n\\u2028\\u2029]", "g"), ' ')
    .replace(/\t/g, ' ')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
}

/**
 * The id a saved chat is filed under: a hash of the owner, the project and the lines. Saving the same chat again then
 * replaces the meeting it filed the first time (kb ingest and finalize both upsert by id) instead of filing a copy.
 * A chat the user has changed has other lines, so it is filed as a new meeting. The id is shaped as a version-4 UUID.
 */
export function chatSaveId(userId, repo, said) {
  const hex = createHash('sha256').update(JSON.stringify([userId, repo, said])).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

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

/**
 * One call on the meeting's model and no other. Resolves `{ reply, model, why }`: `why` is null when the model
 * answered, else the reason no model text is available (the caller says what it did instead).
 */
async function callMeetingModel({ userId, prompt, promptRef, maxTokens, jsonSchema = null, signal, deps }) {
  const choice = meetingModel(userId, deps);
  if (choice.blocked) return { reply: null, model: null, why: choice.blocked };
  let model = null;
  try {
    const reply = await (deps.runClaude ?? defaultRunClaude)(prompt, {
      userId, maxTokens, promptRef, signal, ...(jsonSchema ? { jsonSchema } : {}),
      // This model or none: `autoFallback: false` stops the usage ledger swapping the model (meetingModel made the
      // limits check), and no `routeFallback` is passed, so a failed call is never retried on another model.
      ...choice.opts, autoFallback: false, onModel: (_asked, ran) => { model = ran?.model ?? null; },
    });
    return { reply, model, why: null };
  } catch {
    return { reply: null, model: null, why: 'The model could not be reached' };
  }
}

/**
 * Files the lines as one meeting and returns `{ sessionId, archived }`. With the desktop archivist the meeting is
 * held as a live capture, which the archivist writes into the Library; without it the meeting is stored as a row.
 */
function fileLines({ userId, title, said, startedAt, participants, meta, deps, sessionId = randomUUID() }) {
  const archived = (deps.ackEnabled ?? liveAckEnabled)();
  if (archived) {
    // One second apart: a virtual meeting has no speaking times, so the stamps only keep the order.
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
      participants,
      transcript: said.map((line) => `[${line.speaker}] ${line.text}`).join('\n'),
      meta,
    });
  }
  return { sessionId, archived };
}

/**
 * The interactive meeting, one turn: the agent the user called answers the question from evidence collected now.
 * Nobody clearly meant → the Moderator asks who should answer; no evidence is collected and no model is called.
 */
async function answerQuestion({ userId, projectRoot, args, attending, signal, deps }) {
  const question = typeof args.ask === 'string' ? args.ask.trim().slice(0, MAX_QUESTION) : '';
  if (!question) throw fail('TASK_BAD_ARG', 'Ask the agents a question.');
  const profiles = profilesFor(attending);
  const here = profiles.map((profile) => ({ speaker: profile.name, area: profile.source, folder: profile.folder, profile }));
  const who = routeQuestion(question, typeof args.to === 'string' ? args.to : '', here);
  if (!who) {
    const say = `Who should answer? In this meeting: ${here.map((a) => a.speaker).join(', ')}. Call one by name.`;
    return { summary: say, output: `[${MODERATOR}] ${say}`, warnings: [], result: { kind: 'reply', speaker: MODERATOR, area: null, status: null, facts: [], text: say, model: null } };
  }
  const { reports } = await (deps.collect ?? collectRepoStatus)({
    projectRoot,
    git: deps.git,
    selfHealOn: config.selfHeal,
    incidents: config.selfHeal && who.area === 'selfHeal' ? (deps.listIncidents ?? listIncidents)(userId) : [],
    ...(Array.isArray(attending.profiles)
      ? { profiles: [who.profile] }
      : who.area === 'folder'
        ? { agents: [], custom: [{ name: who.speaker, folder: who.folder }] }
        : { agents: [who.area], custom: [] }),
  });
  // Stopped while the evidence was read: no model call for an answer nobody waits for.
  if (signal?.aborted) throw fail('cancelled', 'cancelled');
  const report = reports[0];
  if (!report) throw fail('TASK_FAILED', `${who.speaker} could not read its evidence.`);
  const role = typeof deps.roleCard === 'function' ? deps.roleCard(report, { userId }) : '';
  const call = await callMeetingModel({
    userId,
    prompt: ASK_PROMPT.render({
      agent: cleanFact(who.speaker),
      status: report.status,
      facts: sanitizeForPrompt(report.facts.map((f) => `- ${cleanFact(f)}`).join('\n')),
      history: sanitizeForPrompt(historyOf(args.history).map((line) => `${cleanFact(line.speaker)}: ${cleanFact(line.text)}`).join('\n') || '(nothing said yet)'),
      question: sanitizeForPrompt(cleanFact(question)),
      roleCard: sanitizeForPrompt(role || 'No role card is available; use the evidence only.'),
    }),
    promptRef: ASK_PROMPT.ref,
    maxTokens: 500,
    signal,
    deps,
  });
  if (signal?.aborted) throw fail('cancelled', 'cancelled');
  const answer = call.why ? '' : text(call.reply);
  const warnings = [];
  if (call.why) warnings.push(`${call.why}, so ${who.speaker} read out its facts.`);
  else if (!answer) warnings.push(`The model gave no answer, so ${who.speaker} read out its facts.`);
  // A model's answer is said as an agent would say it: the status the checks decided travels beside it (result.status,
  // shown as the speaker's label) and the prompt forbids contradicting it. Read-out facts have no voice, so the status
  // word goes first there.
  const said = text(answer || `${WORD[report.status]}. ${report.facts.join(' ')}`);
  return {
    summary: `${who.speaker}: ${said.slice(0, 200)}`,
    output: `[${who.speaker}] ${said}`,
    warnings,
    result: { kind: 'reply', speaker: who.speaker, area: report.area, status: report.status, facts: report.facts, text: said, model: answer ? call.model : null },
  };
}

/** One line of a chat the user saves: "Speaker<TAB>text". Null when it is not usable. */
function filedLine(entry) {
  if (typeof entry !== 'string') return null;
  const at = entry.indexOf('\t');
  if (at < 1) return null;
  const speaker = entry.slice(0, at).replace(/[\u0000-\u001f\u007f[\]]/g, ' ').trim().slice(0, 80);
  const said = text(entry.slice(at + 1));
  return speaker && said ? { speaker, text: said } : null;
}

/** The meeting so far that a question carries (`args.history`, "Speaker<TAB>text" lines): the newest MAX_HISTORY usable lines. */
function historyOf(lines) {
  return (Array.isArray(lines) ? lines : []).map(filedLine).filter(Boolean).slice(-MAX_HISTORY);
}

/** The interactive meeting, at its end: the chat the user chose to save is filed like any other meeting. */
function fileChat({ userId, projectRoot, args, deps }) {
  const said = args.file.map(filedLine).filter(Boolean).slice(0, MAX_FILED_LINES);
  if (said.length < 2) throw fail('TASK_BAD_ARG', 'There is no meeting to save yet.');
  const repo = basename(projectRoot);
  const { sessionId, archived } = fileLines({
    userId,
    title: `Agent meeting: ${repo}`,
    said,
    startedAt: (deps.now ?? Date.now)(),
    participants: [...new Set(said.map((line) => line.speaker))],
    meta: { platform: 'virtual', kind: 'chat' },
    deps,
    sessionId: chatSaveId(userId, repo, said),
  });
  const summary = archived ? 'The meeting is being filed in the Library.' : 'The meeting is saved.';
  return { summary, output: summary, warnings: [], result: { kind: 'filed', sessionId, lines: said.length } };
}

export async function runStatusMeeting({ userId, projectRoot, args = {}, signal, deps = {} }) {
  if (!projectRoot) throw fail('PROJECT_REQUIRED', 'The status meeting needs an open project.');
  if (typeof deps.git !== 'function') throw fail('TASK_NOT_IMPLEMENTED', 'The status meeting is not wired in this process.');
  // The user ended an interactive meeting and saves its chat: no agent, no evidence, no model.
  if (Array.isArray(args.file)) return fileChat({ userId, projectRoot, args, deps });
  const attending = attendeesOf(args);
  // The user asked the agents something: one agent answers, nothing is filed.
  if (typeof args.ask === 'string') return answerQuestion({ userId, projectRoot, args, attending, signal, deps });
  const startedAt = (deps.now ?? Date.now)();
  const { repo, reports } = await (deps.collect ?? collectRepoStatus)({
    projectRoot,
    git: deps.git,
    selfHealOn: config.selfHeal,
    incidents: config.selfHeal ? (deps.listIncidents ?? listIncidents)(userId) : [],
    ...(Array.isArray(attending.profiles) ? { profiles: attending.profiles } : { agents: attending.agents, custom: attending.custom }),
  });
  const names = reports.map((r) => r.name || speakerOf(r));
  const overall = overallOf(reports);
  const warnings = [];
  let minutes = null;
  const call = await callMeetingModel({
    userId,
    // Each agent under the name it speaks with: the model never sees an internal area id.
    prompt: PROMPT.render({
      repo: sanitizeForPrompt(cleanFact(repo)),
      agents: cleanFact(names.join(', ')),
      evidence: sanitizeForPrompt(JSON.stringify(reports.map((r) => ({ speaker: speakerOf(r), status: r.status, facts: r.facts.map(cleanFact) })))),
      roleCards: sanitizeForPrompt(typeof deps.roleCards === 'function' ? deps.roleCards(reports, { userId }) : 'No per-agent role cards are available; use the evidence only.'),
    }),
    promptRef: PROMPT.ref,
    maxTokens: 1500,
    jsonSchema: MEETING_SCHEMA,
    signal,
    deps,
  });
  let model = call.model;
  if (call.why) warnings.push(`${call.why}, so each agent read out its facts.`);
  else {
    minutes = minutesOf(call.reply, names);
    if (!minutes) warnings.push('The model reply was not a usable meeting, so each agent read out its facts.');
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
  const { sessionId, archived } = fileLines({
    userId,
    title: `Repo status meeting: ${repo}`,
    said,
    startedAt,
    participants: [MODERATOR, ...names, NOTE_TAKER],
    meta: { platform: 'virtual', overall },
    deps,
  });
  // The run's one-line summary also says who wrote the discussion, or why no model did.
  const note = warnings[0] ?? (model ? `Written by ${model}.` : '');
  return {
    summary: [verdict, note, archived ? 'The meeting is being filed in the Library.' : ''].filter(Boolean).join(' '),
    output: transcript,
    warnings,
    // Additive: the desktop Agent tab shows the agent-to-agent discussion, not only the filed transcript text.
    result: { sessionId, repo, overall, model, reports, summary: minutes.summary, conflicts: minutes.conflicts, actions: minutes.actions, turns: said },
  };
}
