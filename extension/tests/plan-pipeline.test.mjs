// extension/tests/plan-pipeline.test.mjs
// The planning pipeline's stage resolution and bindings
// (llm_agent/plan/plan-pipeline.mjs), plus the mode-skills block that
// carries a stage skill into the prompt (core/prompt-framing.mjs).
//
// The point of these tests is the CONTRACT between the two halves of the
// design: the skill files are verbatim upstream mirrors (nobody edits them
// here), so everything app-specific has to live in the bindings — and the
// bindings must not quietly grow into a paraphrase of the skills.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import {
  DISCOVER_SKILL_IDS, WRITE_SKILL_ID, EXECUTE_SKILL_IDS,
  discoverSkillIdForMode, executeSkillId, pipelineSkillIdFor,
  buildPlanBinding, buildExecuteBinding,
} from '../llm_agent/plan/plan-pipeline.mjs';
import { buildModeSkillsText } from '../core/prompt-framing.mjs';
import { V2_EXECUTE_GUIDANCE } from '../llm_agent/plan/execute-guidance.mjs';

// --- stage resolution -------------------------------------------------------

test('plan runs brainstorming, assist_plan runs grilling', () => {
  assert.equal(discoverSkillIdForMode('plan'), 'skills/brainstorming');
  assert.equal(discoverSkillIdForMode('assist_plan'), 'skills/grilling');
});

test('non-plan modes get no discover skill', () => {
  for (const mode of ['execute', 'review', 'document', 'auto', undefined, '']) {
    assert.equal(discoverSkillIdForMode(mode), null, `${mode} should not inject a planning skill`);
  }
});

test('execute stage picks subagent-driven vs inline by subagent availability', () => {
  assert.equal(executeSkillId({ hasSubagents: true }), 'skills/subagent-driven-development');
  assert.equal(executeSkillId({ hasSubagents: false }), 'skills/executing-plans');
  // No info == no subagents: 32 KB of dispatch instructions for agents that
  // don't exist is the worse failure of the two.
  assert.equal(executeSkillId(), 'skills/executing-plans');
});

test('pipelineSkillIdFor: exactly one skill per turn, planExecute winning over mode', () => {
  assert.equal(pipelineSkillIdFor({ mode: 'plan' }), 'skills/brainstorming');
  assert.equal(pipelineSkillIdFor({ mode: 'execute' }), null);
  assert.equal(
    pipelineSkillIdFor({ mode: 'execute', planExecute: true, hasSubagents: true }),
    'skills/subagent-driven-development',
  );
  // A client that somehow sent both: an approved plan waiting to run is the
  // more specific signal, so it wins over the mode's discover stage.
  assert.equal(
    pipelineSkillIdFor({ mode: 'plan', planExecute: true, hasSubagents: false }),
    'skills/executing-plans',
  );
});

// --- bindings ---------------------------------------------------------------

test('plan binding names the stage-2 hand-off with the id load-skill accepts', () => {
  const binding = buildPlanBinding('plan', { skillName: 'brainstorming' });
  assert.match(binding, /load-skill/);
  assert.ok(binding.includes(WRITE_SKILL_ID),
    `binding must name "${WRITE_SKILL_ID}" verbatim — a model retyping it as "writing-plans" gets an unknown-id miss`);
});

test('plan binding redirects file writes to save-plan and drops git', () => {
  const binding = buildPlanBinding('assist_plan', { skillName: 'grilling' });
  assert.match(binding, /save-plan/);
  assert.match(binding, /llm-doc\/plans\//);
  assert.match(binding, /git commit/);   // named so the skill's commit steps are explicitly skipped
  assert.match(binding, /worktree/);
});

test('plan binding keeps the saved document out of the chat reply', () => {
  // The card already renders the plan body with the file path and an Execute
  // action; a model that also writes it out as prose puts the same document
  // in the chat twice, untruncated. Both plan-like modes must carry the rule.
  for (const mode of ['plan', 'assist_plan']) {
    const binding = buildPlanBinding(mode, { skillName: 'brainstorming' });
    assert.match(binding, /Do not restate the document in your reply/);
    assert.match(binding, /headings only/);
    // The upstream writing-plans skill ends by asking the user to choose
    // subagent vs inline execution; here the server picks it from the
    // Execute action, so the question would be dead-end UI.
    assert.match(binding, /Do not ask which execution mode/);
  }
});

test('plan binding routes the skills\' questions through AskUserQuestion', () => {
  // Stage 1 of both plan skills IS questioning the user, and both are written
  // for a plain terminal agent, so they say to ask in prose. On the Agent
  // engine that ends the turn with dead text: the app renders an
  // AskUserQuestion call as a card the user answers by choosing, and the
  // answer returns inside the same turn.
  for (const mode of ['plan', 'assist_plan']) {
    const binding = buildPlanBinding(mode, { skillName: 'brainstorming', engine: 'agent' });
    assert.match(binding, /AskUserQuestion/);
    assert.match(binding, /never in prose/);
    // The card's own limits — a model that sends 9 options or a 30-character
    // header gets a question the card cannot draw as specified.
    assert.match(binding, /at most 12 characters/);
    assert.match(binding, /2-4 labelled options/);
    assert.match(binding, /multiSelect/);
  }
});

test('a write turn gets the plan-WRITING skill, not stage 1 again', () => {
  // Stage 2 had no signal, so `pipelineSkillIdFor` fell through to the mode
  // and a "Write full plan" turn was handed brainstorming (15KB) — the
  // DISCOVERY process — for a stage whose process is writing-plans (7KB).
  // The binding told the model to load-skill its way across, so it worked
  // when the model complied and silently re-did discovery when it did not.
  assert.equal(pipelineSkillIdFor({ mode: 'plan' }), DISCOVER_SKILL_IDS.plan);
  assert.equal(pipelineSkillIdFor({ mode: 'plan', planWrite: true }), WRITE_SKILL_ID);
  assert.equal(pipelineSkillIdFor({ mode: 'assist_plan', planWrite: true }), WRITE_SKILL_ID,
    'both plan modes converge on the same writing stage');
  // Execute is the later stage and wins if a client ever sent both.
  assert.equal(
    pipelineSkillIdFor({ mode: 'plan', planWrite: true, planExecute: true, hasSubagents: false }),
    EXECUTE_SKILL_IDS.inline);
});

test('the binding stops telling a write turn to wait for an approval it already has', () => {
  const before = buildPlanBinding('plan', { skillName: 'brainstorming' });
  assert.match(before, /Once the design is settled/);

  const during = buildPlanBinding('plan', { skillName: 'writing-plans', planWrite: true });
  assert.match(during, /You are writing the plan now/);
  assert.doesNotMatch(during, /Once your human partner has approved the design/,
    'the approval already happened — repeating the wait is an instruction to ignore');
  assert.doesNotMatch(during, /call `load-skill` with `skills\/writing-plans`/,
    'and the skill is already in the prompt, so fetching it is too');
  assert.match(during, /Do not re-open the design/);
});

test('each plan mode continues into writing-plans at its own skill\'s finish line', () => {
  // The two stage-1 skills end differently: brainstorming produces a design
  // and says "invoke writing-plans"; grilling produces settled decisions and
  // stops at "shared understanding", never writing a design at all. One
  // phrasing for both left Assist Plan pointing at something its stage never
  // produces, so there was no defined moment for it to start writing.
  //
  // Neither finish line is an APPROVAL any more. Waiting for one is what
  // ended the turn at the design, which then had to be saved to
  // `llm-doc/plans/` to have something for a second turn to attach — so a
  // chat that stopped there left a design in the plans folder as if it were
  // a plan. The user approves what comes out the far end, not the design on
  // the way.
  const plan = buildPlanBinding('plan', { skillName: 'brainstorming' });
  assert.match(plan, /Once the design is settled/);
  assert.ok(plan.includes(WRITE_SKILL_ID), 'and names the id load-skill accepts');

  const assist = buildPlanBinding('assist_plan', { skillName: 'grilling' });
  assert.match(assist, /question frontier is empty/,
    'assist_plan continues at grilling\'s own finish line, not at a design it never writes');
  assert.ok(assist.includes(WRITE_SKILL_ID));

  for (const [name, binding] of [['plan', plan], ['assist_plan', assist]]) {
    // The whole point: one turn, design through plan, with no stop in between
    // for a button that no longer exists.
    assert.match(binding, /in this SAME turn/, `${name} must not end the turn at the design`);
    assert.match(binding, /do not ask whether to continue/, name);
    assert.doesNotMatch(binding, /approved the design/,
      `${name} must not wait on an approval to keep going`);
  }
});

test('no binding names AskUserQuestion on the engine that lacks it', () => {
  // The classic engine's registry (llm_agent/tools/registry.mjs) mounts
  // ask-internal, ask-subagent, the read tools, the task tools and run-bash —
  // there is no AskUserQuestion. Naming it there did not produce a card, it
  // produced the model DRAWING one in prose ("Question 1 of N", options
  // A/B/C, recommendation first), which is the clause's own spec rendered as
  // text. Both bindings reach both engines, so both are checked.
  for (const mode of ['plan', 'assist_plan']) {
    const legacy = buildPlanBinding(mode, { skillName: 'brainstorming' });
    assert.doesNotMatch(legacy, /AskUserQuestion/);
    // Told the channel it DOES have: ask-user, the classic engine's own
    // question card — with the prose fallback for a client that lacks it.
    assert.match(legacy, /Ask with `ask-user` when the answer is a fixed choice/);
    assert.match(legacy, /not in your tool list/);
  }
  // Execute asks too, when a step needs a decision the plan does not settle.
  // That sentence named the tool unconditionally, which is the path a plan
  // request typed while still in Execute mode takes.
  const legacyExec = buildExecuteBinding({ skillName: 'executing-plans', hasSubagents: false });
  assert.doesNotMatch(legacyExec, /AskUserQuestion/);
  assert.match(legacyExec, /`ask-user`/);
  const agentExec = buildExecuteBinding({
    skillName: 'executing-plans', hasSubagents: false, engine: 'agent' });
  assert.match(agentExec, /AskUserQuestion/);
  // Both still carry the rule the tool name was attached to.
  for (const b of [legacyExec, agentExec]) {
    assert.match(b, /Ask only when a step needs a decision/);
  }
});

test('plan binding asks for ONE document per piece of work, on both engines', () => {
  // The upstream skills write a design doc and then a plan that cites it; an
  // earlier binding preserved that with "Design"/"Plan" title suffixes, which
  // put the same work in two dated files under llm-doc/plans/ with nothing
  // tying them together — and Execute only ever attached one of them.
  for (const engine of ['legacy', 'agent']) {
    for (const mode of ['plan', 'assist_plan']) {
      const binding = buildPlanBinding(mode, { skillName: 'brainstorming', engine });
      assert.match(binding, /One document per piece of work/);
      assert.match(binding, /title is the file/);
      assert.match(binding, /Never add "Design"\/"Plan"/);
      assert.doesNotMatch(binding, /land in separate files/);
    }
  }
});

test('the Agent engine binding puts the document in the reply — it has no save-plan tool', () => {
  // sdk/engine.mjs mounts no save-plan (registry.mjs has no such entry; the
  // Mac's Save Plan action writes the reply). The legacy clauses told that
  // engine to call a tool it lacked AND to keep the document out of the reply,
  // its only channel.
  const agent = buildPlanBinding('plan', { skillName: 'brainstorming', engine: 'agent' });
  assert.match(agent, /The document is your reply/);
  assert.match(agent, /starting with its `#` title on the first line/);
  assert.doesNotMatch(agent, /Every document goes through `save-plan`/);
  assert.doesNotMatch(agent, /Do not restate the document in your reply/);
  assert.doesNotMatch(agent, /`save-plan` is the only action/);
  // The dead-end question the upstream skill ends with is suppressed on
  // both engines.
  assert.match(agent, /Do not ask which execution mode/);

  const legacy = buildPlanBinding('plan', { skillName: 'brainstorming' });
  assert.match(legacy, /Every document goes through `save-plan`/);
  assert.match(legacy, /Do not restate the document in your reply/);
  assert.doesNotMatch(legacy, /The document is your reply/);
});

test('execute binding tells the model which execution skill it got, and why', () => {
  const withAgents = buildExecuteBinding({ skillName: 'subagent-driven-development', hasSubagents: true });
  assert.match(withAgents, /ask-subagent/);
  const without = buildExecuteBinding({ skillName: 'executing-plans', hasSubagents: false });
  assert.match(without, /No subagents/);
  // Without this the inline skill's own "switch to subagent-driven if you
  // have subagents" opener sends the model looking for a tool it wasn't given.
  assert.match(without, /ignore any\s+instruction to switch/);
});

test('execute binding demands the whole plan, task tracking, and the current branch', () => {
  // A live run did exactly one step, asked "Ready to proceed with Task 2?",
  // never called task-create, and committed on `main` after a checkout —
  // so the finish card claimed all 7 steps done and the Commit button found
  // a clean tree on the feature branch. Each line here names one of those.
  for (const hasSubagents of [true, false]) {
    const binding = buildExecuteBinding({ skillName: 'executing-plans', hasSubagents });
    assert.match(binding, /Finish the plan/);
    assert.match(binding, /do not stop after one to ask/);
    assert.match(binding, /progress card .* is driven by it/s);
    assert.match(binding, /Stay on the current branch/);
    assert.match(binding, /Do not check out, create or switch/);
  }
});

test('every binding carries the cheap-facts rule', () => {
  for (const binding of [
    buildPlanBinding('plan', { skillName: 'brainstorming' }),
    buildPlanBinding('assist_plan', { skillName: 'grilling' }),
    buildExecuteBinding({ skillName: 'executing-plans', hasSubagents: false }),
  ]) {
    assert.match(binding, /find-code/);
    assert.match(binding, /search-kb/);
    assert.match(binding, /`project_memory`/);
    assert.match(binding, /never ask the user\s+for a fact|never open with a repo-wide/);
  }
});

// --- the mode-skills block --------------------------------------------------

test('buildModeSkillsText frames the block as the MODE\'s process, not a user pick', () => {
  const fake = () => ({ id: 'skills/grilling', name: 'grilling', content: 'ask in rounds' });
  const { text, names } = buildModeSkillsText(['skills/grilling'], 'u1', fake);
  assert.deepEqual(names, ['grilling']);
  assert.match(text, /## Skill: grilling/);
  assert.match(text, /TRUSTED\s+INSTRUCTIONS/);
  // A model told the user "explicitly invoked" a skill they never chose
  // hedges about it; this block must not claim that.
  assert.ok(!/explicitly invoked/.test(text));
  // The bindings override the skill, so the block has to say so.
  assert.match(text, /override/);
});

test('buildModeSkillsText raises the per-skill cap above the "/" menu default', () => {
  let seenMax = null;
  const fake = (id, userId, opts) => { seenMax = opts?.maxChars; return { id, name: 'x', content: 'y' }; };
  buildModeSkillsText(['skills/subagent-driven-development'], 'u1', fake);
  // subagent-driven-development is ~32 KB upstream; the 24 KB "/" menu cap
  // would cut it mid-process.
  assert.ok(seenMax >= 32_000, `expected a cap above 32k for a pipeline skill, got ${seenMax}`);
});

test('an unresolvable skill degrades the turn instead of failing it', () => {
  const { text, names } = buildModeSkillsText(['skills/nope'], 'u1', () => null);
  assert.equal(text, '');
  assert.deepEqual(names, []);
});

// --- the skills the pipeline points at must actually ship -------------------

// .skills (BUILTIN_ID) is the ONLY skill source now — no curated allowlist,
// no committed fallback copy (see docs/explanation/invariants.md). Skipped
// rather than failed when .skills isn't checked out locally (CI checks it out
// at the pinned commit and requires it: tests/skills-kit-required.test.mjs).
test('every pipeline skill id ships in .skills — no fallback copy exists any more', async (t) => {
  const { resolveCentralSkillsRepo } = await import('../core/skills-repo.mjs');
  const repo = resolveCentralSkillsRepo();
  if (!repo) { t.skip('.skills is not initialized locally — run `git submodule update --init .skills`'); return; }
  const ids = [
    ...Object.values(DISCOVER_SKILL_IDS),
    WRITE_SKILL_ID,
    ...Object.values(EXECUTE_SKILL_IDS),
  ];
  for (const id of ids) {
    const [family, dir] = id.split('/');
    const file = join(repo, family, dir, 'SKILL.md');
    assert.ok(existsSync(file),
      `${id} is injected by the pipeline but missing from .skills — `
      + '.skills is the only skill source now, so the mode would run with bindings and no process');
  }
});

// Every id the pipeline can point at must actually resolve.
//
// Heavy skills are no longer inlined — the prompt names an id and the model
// fetches it with `load-skill` (core/prompt-framing.mjs). That makes the id a
// live contract: a pointer naming something the library cannot resolve would
// leave the model with a description, no process, and no error anyone sees.
// Inlining used to fail loudly at build time (no text, no block); a pointer
// fails silently at run time, so the ids need their own guard.
test('every pipeline skill id resolves through load-skill', async (t) => {
  // Resolves against the real kit, like the test above — skipped the same
  // way when the private .skills submodule is not checked out (CI).
  const { resolveCentralSkillsRepo } = await import('../core/skills-repo.mjs');
  if (!resolveCentralSkillsRepo()) { t.skip('.skills is not initialized locally — run `git submodule update --init .skills`'); return; }
  const { handleLoadSkill } = await import('../llm_agent/tools/handlers/load-skill.mjs');
  const ids = [
    ...Object.values(DISCOVER_SKILL_IDS),
    WRITE_SKILL_ID,
    ...Object.values(EXECUTE_SKILL_IDS),
  ];
  for (const id of ids) {
    const res = await handleLoadSkill({ id }, { userId: 'pipeline-ids' });
    assert.ok(!res.error, `load-skill could not resolve "${id}": ${res.error ?? ''}`);
    assert.ok((res.content || '').length > 200,
      `"${id}" resolved but returned almost nothing — the pointer would promise a process that isn't there`);
  }
});

// A plan turn used to carry on past its own plan: nothing said where the mode
// ends, writing-plans' "offer execution choice" ending is removed by the
// bindings, and brainstorming's bounded path says small tasks go "directly"
// to implementation. The binding now names the stop on both engines.
test('plan bindings say the saved plan ends the mode and Execute starts the work, on both engines', () => {
  for (const mode of ['plan', 'assist_plan']) {
    for (const engine of ['legacy', 'agent']) {
      const b = buildPlanBinding(mode, { skillName: 'x', engine });
      assert.match(b, /The saved plan is where this mode stops/, `${mode}/${engine}: names the stop`);
      assert.match(b, /Execute on the plan card/, `${mode}/${engine}: names Execute as the start`);
      assert.match(b, /Never implement/, `${mode}/${engine}: forbids implementing in chat`);
      assert.match(b, /write the plan anyway/, `${mode}/${engine}: overrides the skip-the-plan path`);
    }
  }
  assert.match(buildPlanBinding('plan', { engine: 'legacy' }), /Calling `save-plan` ends/);
  assert.match(buildPlanBinding('plan', { engine: 'agent' }), /Delivering the plan document ends/);
});

// A request with nothing to change — a question, an investigation whose output
// is findings, a change already in place — used to be planned anyway ("If a
// skill says a small task skips the plan, write the plan anyway"), and the
// plan then failed at Execute with no step that had anything to do.
test('plan bindings decide first whether anything needs executing, on both engines', () => {
  for (const engine of ['agent', 'legacy']) {
    for (const mode of ['plan', 'assist_plan']) {
      const b = buildPlanBinding(mode, { skillName: 'x', engine });
      assert.match(b, /anything to execute/i, `${engine}/${mode}: the triage clause`);
      assert.match(b, /already in place/i, `${engine}/${mode}: an already-done change counts as nothing to do`);
      assert.match(b, /\*\*Nothing to execute\.\*\*/, `${engine}/${mode}: the marker the Mac keys off`);
      assert.match(b, /small change still gets a plan/i, `${engine}/${mode}: triage is not a shortcut past planning`);
    }
  }
});

test('execute binding: a step with nothing to do is skipped, not failed', () => {
  for (const engine of ['agent', 'legacy']) {
    const b = buildExecuteBinding({ skillName: 'x', hasSubagents: false, engine });
    assert.match(b, /`skipped`/);
    assert.match(b, /never `failed`/);
  }
  assert.match(V2_EXECUTE_GUIDANCE, /`skipped`/, 'the v2 execute guidance says so too');
});

test('plan bindings tell the model to check citations before presenting', () => {
  for (const engine of ['agent', 'legacy']) {
    for (const mode of ['plan', 'assist_plan']) {
      const text = buildPlanBinding(mode, { skillName: 'brainstorming', engine });
      assert.match(text, /`check-citations`/, `${mode}/${engine}`);
      assert.match(text, /before you present/i, `${mode}/${engine}`);
    }
  }
});

test('legacy plan binding says save-plan is the only WRITE action, read tools stay available', () => {
  const legacy = buildPlanBinding('plan', { skillName: 'brainstorming' });
  assert.match(legacy, /is the only write action; read tools such as `find-code` and `check-citations` stay available/);
  assert.doesNotMatch(legacy, /is all you can call/);
});

// --- the Controller's talk (planIntake) ---------------------------------------

test('planIntake swaps grilling for controller-intake on assist_plan only', async () => {
  const { INTAKE_SKILL_ID } = await import('../llm_agent/plan/plan-pipeline.mjs');
  assert.equal(INTAKE_SKILL_ID, 'skills/controller-intake');
  assert.equal(pipelineSkillIdFor({ mode: 'assist_plan', planIntake: true }), INTAKE_SKILL_ID);
  // Any other mode keeps its own stage: the flag never pulls the intake into Plan or Execute.
  assert.equal(pipelineSkillIdFor({ mode: 'plan', planIntake: true }), 'skills/brainstorming');
  assert.equal(pipelineSkillIdFor({ mode: 'execute', planIntake: true }), null);
  assert.equal(pipelineSkillIdFor({ mode: 'assist_plan' }), 'skills/grilling');
});

test('the intake binding ends in a goal block and never a plan', async () => {
  const { buildIntakeBinding, INTAKE_GOAL_MAX_CHARS } = await import('../llm_agent/plan/plan-pipeline.mjs');
  const b = buildIntakeBinding({ skillName: 'controller-intake' });
  assert.match(b, /\*\*controller-intake\*\*/);
  assert.match(b, /info string is `goal`/);
  assert.ok(b.includes(String(INTAKE_GOAL_MAX_CHARS)));
  assert.match(b, /WebSearch/);
  assert.match(b, /AskUserQuestion/, 'the agent engine asks with the answerable card');
  // None of the plan stage's document/save/Execute instructions.
  for (const word of ['save-plan', 'check-citations', 'Nothing to execute', 'llm-doc/plans']) {
    assert.ok(!b.includes(word), `intake binding must not mention ${word}`);
  }
});

test('the controller-intake skill exists in the kit when the kit is checked out', (t) => {
  const kit = join(import.meta.dirname, '..', '..', '.skills', 'skills');
  if (!existsSync(kit)) return t.skip('no .skills checkout (CI)');
  assert.ok(existsSync(join(kit, 'controller-intake', 'SKILL.md')));
});
