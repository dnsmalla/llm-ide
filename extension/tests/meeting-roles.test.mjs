// Per-agent role cards for the status meeting: each collector area resolves to its
// agent-kit skill, a folder agent keeps its own name, and a missing skill falls back
// to a neutral card instead of breaking the meeting.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ROLE_SKILLS, roleCard, moderatorCard, meetingRoleCards, skillIdFor, speakerFor } from '../llm_agent/meeting-roles.mjs';

const readSkill = (id, userId, opts) => ({ content: `SKILL ${id} for ${userId} max ${opts.maxChars}`, truncated: false });

test('each built-in area maps to its own skill and speaker name', () => {
  assert.deepEqual(ROLE_SKILLS, {
    docs: 'skills/meeting-docs',
    code: 'skills/meeting-code',
    graph: 'skills/meeting-graph',
    selfHeal: 'skills/meeting-self-heal',
    folder: 'skills/meeting-folder',
    moderator: 'skills/meeting-moderator',
  });
  assert.equal(skillIdFor('docs'), 'skills/meeting-docs');
  assert.equal(skillIdFor('selfHeal'), 'skills/meeting-self-heal');
  assert.equal(skillIdFor('unknown'), null);
  assert.equal(speakerFor({ area: 'docs' }), 'Docs agent');
  assert.equal(speakerFor({ area: 'folder', name: 'iOS app' }), 'iOS app');
});

test('a role card loads the agent skill with the user and a bounded size', () => {
  const card = roleCard({ area: 'code' }, { userId: 'u1', readSkill });
  assert.match(card, /^### Code agent\n/);
  assert.match(card, /SKILL skills\/meeting-code for u1 max 4000/);
});

test('a folder agent keeps its own name and loads the folder skill', () => {
  const card = roleCard({ area: 'folder', name: 'Tests' }, { userId: 'u1', readSkill });
  assert.match(card, /^### Tests\n/);
  assert.match(card, /SKILL skills\/meeting-folder/);
});

test('a missing skill falls back to a neutral card, and a read error never throws', () => {
  const missing = roleCard({ area: 'graph' }, { userId: 'u1', readSkill: () => null });
  assert.match(missing, /^### Graph agent\n/);
  assert.match(missing, /not available/);
  const failed = roleCard({ area: 'docs' }, { userId: 'u1', readSkill: () => { throw new Error('disk'); } });
  assert.match(failed, /^### Docs agent\n/);
  assert.match(failed, /not available/);
});

test('the meeting composes every agent card and the Moderator card in order', () => {
  const cards = meetingRoleCards([{ area: 'docs' }, { area: 'selfHeal' }], { userId: 'u1', readSkill });
  assert.match(cards, /### Docs agent[\s\S]*### Self-Heal agent[\s\S]*### Moderator/);
  assert.match(moderatorCard({ userId: 'u1', readSkill }), /SKILL skills\/meeting-moderator/);
});
