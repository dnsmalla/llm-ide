// Per-agent role cards for the status meeting.
//
// The collectors already decide what each agent knows (agents/repo-status.mjs).
// This module gives each agent the agent-kit skill that says how to report it,
// so the meeting is not one generic voice: Docs, Code, Graph, Self-Heal and a
// folder agent each load their own skill and output template.
//
// The status meeting still makes ONE model call: the role cards are composed
// into that call. The interactive "ask one agent" path uses the selected
// agent's card as its prompt. A missing skill (kit off, source absent) falls
// back to a neutral card, never to a failure.

import { readSkillInstructions } from './skills/skill-library.mjs';

export const ROLE_SKILLS = Object.freeze({
  docs: 'skills/meeting-docs',
  code: 'skills/meeting-code',
  graph: 'skills/meeting-graph',
  selfHeal: 'skills/meeting-self-heal',
  folder: 'skills/meeting-folder',
  moderator: 'skills/meeting-moderator',
});

export const ROLE_NAMES = Object.freeze({
  docs: 'Docs agent',
  code: 'Code agent',
  graph: 'Graph agent',
  selfHeal: 'Self-Heal agent',
  moderator: 'Moderator',
});

const MAX_SKILL_CHARS = 4000;

/** The skill id for a report: its configured skill, else the area default. */
export function skillIdFor(report) {
  if (typeof report === 'string') return ROLE_SKILLS[report] ?? null;
  if (report && typeof report.skillId === 'string' && report.skillId) return report.skillId;
  return ROLE_SKILLS[report?.area] ?? null;
}

/** The name an agent speaks under: a built-in area's fixed name, or the folder agent's own name. */
export function speakerFor(report) {
  return String(report?.name ?? (report?.area === 'folder' ? 'Folder agent' : ROLE_NAMES[report?.area] ?? report?.area ?? 'Agent'));
}

/**
 * The role card for one report: a heading with the speaker's name, then the
 * agent-kit skill body. `readSkill` is injectable for tests.
 *
 * @param {{ area: string, name?: string }} report
 * @param {{ userId?: string, readSkill?: Function, maxChars?: number }} [opts]
 */
export function roleCard(report, { userId = '', readSkill = readSkillInstructions, maxChars = MAX_SKILL_CHARS } = {}) {
  const speaker = speakerFor(report);
  const id = skillIdFor(report);
  const custom = typeof report?.template === 'string' ? report.template.trim() : '';
  if (!id) {
    return `### ${speaker}\nSpeak as ${speaker}. Use only the evidence given; do not add facts.${custom ? `\n\n## Your output template\n${custom}` : ''}`;
  }
  let skill = null;
  try { skill = readSkill(id, userId, { maxChars }); } catch { /* a kit read never breaks the meeting */ }
  if (!skill || typeof skill.content !== 'string' || !skill.content.trim()) {
    return `### ${speaker}\nSpeak as ${speaker}. Use only the evidence given; do not add facts. The role skill (${id}) is not available in this install.`;
  }
  const note = skill.truncated ? '\n\n(Your role skill was truncated; the rules above still apply.)' : '';
  const override = custom
    ? `\n\n## Your output template\n${custom}\nWhere this template differs from the skill's own output template, this template wins.`
    : '';
  return `### ${speaker}\n${skill.content.trim()}${note}${override}`;
}

/** The Moderator's card, composed once per meeting. */
export function moderatorCard({ userId = '', readSkill = readSkillInstructions, maxChars = MAX_SKILL_CHARS } = {}) {
  return roleCard({ area: 'moderator' }, { userId, readSkill, maxChars });
}

/**
 * All role cards for the meeting, in the order the agents speak, then the
 * Moderator. `reports` are the collector reports; `moderator` appends the
 * Moderator card.
 */
export function meetingRoleCards(reports, { userId = '', readSkill = readSkillInstructions, includeModerator = true } = {}) {
  const cards = (Array.isArray(reports) ? reports : []).map((r) => roleCard(r, { userId, readSkill }));
  if (includeModerator) cards.push(moderatorCard({ userId, readSkill }));
  return cards.join('\n\n');
}
