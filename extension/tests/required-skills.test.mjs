// The skills the app needs: the list covers every id the features name, a stale clone is backed up by the shipped kit,
// and only what is nowhere on disk is reported missing.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY = 'b'.repeat(48);
process.env.NODE_ENV = 'test';
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'required-skills-')));
process.env.LLMIDE_PLUGIN_DIR = path.join(tmp, 'reg', 'plugins');
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function kit(name, ids) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'registry.yaml'), 'registryVersion: "3.0.0"\n');
  for (const id of ids) {
    fs.mkdirSync(path.join(dir, id), { recursive: true });
    fs.writeFileSync(path.join(dir, id, 'SKILL.md'), `---\nname: ${path.basename(id)}\ndescription: from ${name}\n---\n\nbody\n`);
  }
  return dir;
}

const { REQUIRED_SKILLS } = await import('../core/required-skills.mjs');
const stale = kit('stale', ['skills/writing-plans']);
process.env.SKILLS_REPO = stale;
const { bundledSkillsRepo } = await import('../core/skills-repo.mjs');
const { listSkillLibrary, missingRequiredSkills, readSkillInstructions, _resetSkillLibraryCache } = await import('../llm_agent/skills/skill-library.mjs');
const { BUILTIN_ID } = await import('../llm-sources/registry.mjs');
const { setEnabled, setItemsEnabled } = await import('../llm-sources/state.mjs');
const fresh = (fn) => { _resetSkillLibraryCache(); return fn(); };

test('every skill id the templates, Factory, step review, meetings and planning name is in the list', () => {
  const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const files = ['schema/tasks/templates.json', 'schema/tasks/registry.json', 'loop-kit/packages/core/src/factory.ts', 'loop-kit/packages/core/src/review.ts', 'ui/screens/meeting/agents.ts',
    'extension/llm_agent/meeting-roles.mjs', 'extension/llm_agent/plan/plan-pipeline.mjs']
    .map((f) => path.join(repo, f)).filter((f) => fs.existsSync(f)); // loop-kit is a submodule
  const named = new Set(files.flatMap((f) => fs.readFileSync(f, 'utf8').match(/(["'])skills\/[a-z0-9-]+\1/g) ?? []).map((s) => s.slice(1, -1)));
  assert.ok(named.size > 10);
  assert.deepEqual([...named].filter((id) => !REQUIRED_SKILLS.includes(id)), []);
});

const KIT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../.skills');
test('every required skill is in the kit the app ships, so the popup can always be cleared', { skip: !fs.existsSync(path.join(KIT, 'registry.yaml')) && '.skills is not checked out' }, () => {
  assert.deepEqual(REQUIRED_SKILLS.filter((id) => !fs.existsSync(path.join(KIT, id, 'SKILL.md'))), []);
});

test('the kit files every Loop skill under family loop, and only those', { skip: !fs.existsSync(path.join(KIT, 'registry.yaml')) && '.skills is not checked out' }, () => {
  // Shared with chat: the Loop reads their LOOP.md, chat their SKILL.md, so they keep their own family.
  const SHARED = new Set(['skills/test-driven-development', 'skills/writing-plans']);
  // Not Loop steps: a status meeting, the Controller's talk, chat's planning pipeline.
  const ELSEWHERE = /^skills\/(meeting-|controller-|brainstorming$|grilling$|executing-plans$|subagent-driven-development$)/;
  const reg = fs.readFileSync(path.join(KIT, 'registry.yaml'), 'utf8');
  const family = new Map([...reg.matchAll(/- id: (\S+)\n(?:\s+(?!- id:)\S.*\n)*?\s+family: (\S+)/g)].map((m) => [`skills/${m[1]}`, m[2]]));
  const loop = REQUIRED_SKILLS.filter((id) => !SHARED.has(id) && !ELSEWHERE.test(id));
  assert.deepEqual(loop.filter((id) => family.get(id) !== 'loop'), []);
  const extra = [...family].filter(([id, f]) => f === 'loop' && !loop.includes(id) && id !== 'skills/loop-authoring').map(([id]) => id);
  assert.deepEqual(extra, [], 'a loop-family skill no Loop step names');
});

test('a stale clone is backed up by the shipped kit; its own copy of a skill still wins', () => {
  const bundled = kit('shipped', [...REQUIRED_SKILLS, 'skills/not-required']);
  const { skills } = fresh(() => listSkillLibrary('u1', { bundled }));
  const by = (id) => skills.find((s) => s.id === id);
  assert.equal(by('skills/factory-review').path, path.join(bundled, 'skills/factory-review/SKILL.md'));
  assert.equal(by('skills/writing-plans').description, 'from stale');
  assert.equal(by('skills/not-required'), undefined);
  assert.deepEqual(fresh(() => missingRequiredSkills('u1', { bundled })), []);
});

test('skills the user switched off stay off and are not reported missing', () => {
  const bundled = path.join(tmp, 'shipped');
  setItemsEnabled('u2', BUILTIN_ID, 'skill', ['factory-review'], false);
  assert.ok(!fresh(() => listSkillLibrary('u2', { bundled })).skills.some((s) => s.id === 'skills/factory-review'));
  assert.deepEqual(missingRequiredSkills('u2', { bundled }), []);
  setEnabled('u3', BUILTIN_ID, false);
  assert.deepEqual(fresh(() => listSkillLibrary('u3', { bundled })).skills, []);
  assert.deepEqual(missingRequiredSkills('u3', { bundled }), []);
});

test('without a shipped kit the gaps are reported', () => {
  const missing = fresh(() => missingRequiredSkills('u1', { bundled: null }));
  assert.ok(missing.includes('skills/factory-review'));
  assert.ok(!missing.includes('skills/writing-plans'));
  assert.equal(fresh(() => readSkillInstructions('skills/factory-review', 'u1')), null);
});

test('bundledSkillsRepo: a plain shipped folder only, never a source checkout', () => {
  const root = path.join(tmp, 'root');
  fs.mkdirSync(root);
  assert.equal(bundledSkillsRepo(root), null);
  const own = kit('root/.skills', []);
  assert.equal(bundledSkillsRepo(root), own);
  fs.writeFileSync(path.join(own, '.git'), 'gitdir: x\n');
  assert.equal(bundledSkillsRepo(root), null);
});
