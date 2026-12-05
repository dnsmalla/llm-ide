# Loop process catalog: compose new loops from checked processes

User request 2026-12-05: every Loop step becomes a professional, well-defined **process**. The built-in loops keep
their default structure; a user adds processes to a **new** loop as they like, and a loop that is structured
correctly must run correctly.

Evidence: the inventory of every stage (kinds, inputs, outputs, hidden rules) done 2026-12-05.

## The problem to fix first

Today a step works because of the LOOP's `defaultKey`, not because of the step:

- the step drivers (refactor batches, test steps), TEST-PLAN.md writing, the protected-path exemption for
  TEST-PLAN.md, check-only (no worktree/MR), the test-command refusal, the steps-per-run label and the Factory are
  all keyed on `loop.defaultKey` (`loop-drivers.ts:40-42`, `stage-exec.ts:327,534,572`, `factory.ts:233`,
  `check-only.ts`, `run-start.ts:167`);
- run-once, recipe phases, the roadmap check, artifact sibling lookup and prompt/contract links are keyed on the
  STAGE's `defaultKey` (`runner.ts:26`, `test-steps.ts`, `refactor-batches.ts`, `artifact.ts:124-127`,
  `default-stage.ts`), and Test Ledger finds its input by stage NAME (`stage-exec.ts:480`).

**Live bug:** a loop made from a template (or Duplicate) gets `defaultKey: null` on the loop and every stage
(`NativeLoopScreen.tsx:536,547`, `templates.ts:30`). A "Refactoring" or "Test Growth" loop made from "＋ New loop"
therefore runs without its step driver, writes no TEST-PLAN.md (Test Write then halts on the protected plan), skips
the roadmap check, passes Plan/Doc checks vacuously, and loses the reply-contract checks (`promptRefOf` null).

## Design

### 1. Process identity on the step (phase 1)

- New optional stage field `process: ProcessId` (e.g. `test.map`, `refactor.apply`, `shell.test`), set on every
  built-in stage (generated from `schema/tasks/templates.json`) and kept by `applyTemplate` / Duplicate / Save as
  template. Loading an old loop.json derives it once from the stage's defaultKey/kind/skillId (pure function, tested).
- Every rule above reads the step's process instead of a defaultKey or name:
  - driver choice: a loop with an enabled `refactor.apply` → refactor batch driver; with `test.write` + `test.map` →
    test steps driver (still needs a worktree and work mode "all");
  - TEST-PLAN.md is written, the Test Write target rewritten and its plan edit exempted when the loop contains
    `test.write`;
  - check-only = the loop has no process that writes code (and no shell step) — not a loop name;
  - run-once, recipe phases, roadmap check, artifact siblings, contracts and prompts by process id;
  - Test Ledger reads the output of the nearest earlier `shell.test` step.
- Built-in loops keep their `defaultKey` only for "this is the built-in X" (repair, lock, list badge).
- Fixes the template bug; existing tests stay green; new tests prove a template-made Refactoring/Test loop behaves
  exactly like the built-in one.

### 2. The catalog (phase 2)

`ui/screens/loop/native/processes.ts`: one entry per process with name, one-line description, group (Checks, Tests,
Code graph, Refactor, Plans, Docs, Custom), the stage template it inserts, what it **needs** and **produces**
(artifacts), and its requirements: worktree, detected test command, manual-only (writes code), runs once, unique in
a loop, must follow / must be followed by. Generic **Custom skill** and **Custom command** are entries too. Factory
roles are NOT in the catalog (the Factory keeps its own template and validator).

### 3. The structure check (phase 3)

`checkLoopStructure(loop, env)` → `{ errors, warnings }`, each with a plain sentence and an optional **fix** (insert
process X before step N, move, turn on worktree, set a command). Rules come from the catalog:

- a hard need not produced earlier (Graph verify without Graph snapshot; Doc Writer without Doc Index; Refactor
  Apply without Refactor Plan; Test Write without Test Map; Conform without Apply; Ledger without a test command);
- Refactor Apply/Conform need a worktree and a later blocking test command;
- Test Setup needs Test Structure before and after it;
- unique processes appear once; a check without its producer is an error, not a vacuous pass;
- warnings: soft needs (Refactor Plan without Graph snapshot / Test Map), no blocking step, advisory-only loop.

Errors block ▶ Run (same place as today's refusals in `run-start.ts`) and are shown on the Steps tab and in the
header; each fix is one click. The built-in loops must check clean (test).

### 4. Composing in the UI (phase 4)

On a loop the user added (not a built-in): **Add process** (catalog picker: groups, description, needs/produces,
requirements), **Remove**, **Move up/down**; the structure check updates live. **Save as my template** (Loops
column) stores the loop's processes app-wide (`saveCustomTemplate`, already in `templates.ts`) and lists it under
"＋ New loop → My templates", with delete. Built-in loops: structure locked (steps can still be turned off), with a
"Duplicate to customize" hint. Help text "Why can't I add or reorder steps?" is replaced.

### 5. Docs and gates (phase 5)

Help, `docs/how-to` Loop guide, CHANGELOG. Gates: `make typecheck-desktop`, `make lint-ui`, `cd desktop && npm test`
(plus the loop e2e test), a Sonnet review against this file.

## Known bugs to fix on the way

- Test Setup's writes (tests/, pytest.ini) are judged by the protected-path guard and would be reverted under the
  default policy (not in TEST_WRITING_SKILLS) — verify with a test, fix by process.
- Doc Check's `doc-index` exclusion misses when stage keys are stripped (fixed by process ids).
- `refactor-conform` "optional skill" claim (SKILL.md) is not implemented — document the real behaviour.
