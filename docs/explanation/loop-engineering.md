---
title: Loop Engineering
status: stable
---

# Loop Engineering

> How LLM-IDE's agentic loop is built, what bounds it, and why a stage that turns green is not automatically a stage that passed.

**Naming.** The feature is **Loop** in the app — the toolbar section, the page
title, the Auto Task row, the Settings card. "Loop Engineering" is the engineering
name for the subsystem and stays in the code (`LoopEngine*` types,
`ShellState.Section.loopEngine`, `AutoTask.loopEngineering`) and in these docs. The
identifiers are deliberately *not* renamed: `Section.loopEngine.rawValue` is the
deep-link payload carried by `.openSection` notifications and stored on activity
feed rows, and `AutoTask.loopEngineering.rawValue` keys `taskErrors` and the
persisted Auto Task toggles — renaming either would break links already written to
disk.

## Why a loop needs engineering

An agent that calls tools until it thinks it is done is a *retry loop*. It has no
notion of whether it is getting closer, no ceiling on what it spends, no record of
what it did, and no defence against the cheapest way to satisfy any check: change
the check. Turning that into a harness means adding four things that have nothing
to do with model capability.

The industry framing that matches this system's shape is a nesting of four loops:

| Level | Loop | LLM-IDE |
|---|---|---|
| 1 | **Agent loop** — call tools until done | Repair via `AgentLoopStageRepairer`; `.skill` generate stages |
| 2 | **Verification loop** — a grader gates the output, failures feed back | Every stage is a grader; failures return to the agent with measured evidence |
| 3 | **Event-driven loop** — cron/webhook, not a human pressing Run | Auto Tasks cron, manual Run |
| 4 | **Hill-climbing loop** — analyse traces, improve the harness itself | Built as a propose-and-approve review of the run journal's signals; see [Self-improvement](#self-improvement) |

## The loop

One run repeats an ordered stage list until every stage passes, a budget is
exhausted, or the run is blocked.

```mermaid
flowchart TD
    A[Preflight: every shell stage approved?] -->|no| N[needsApproval]
    A -->|yes| B[Iteration N]
    B --> C{Wall-clock budget left?}
    C -->|no| W[givenUp: wallClockExceeded]
    C -->|yes| D[Run stages in order]
    D --> E{Stage passed?}
    E -->|yes| D
    E -->|advisory failure| D
    E -->|blocking failure| F[Score the output]
    F --> G{Improving?}
    G -->|no, streak >= stop| H[givenUp: noProgress / repeatedFailure]
    G -->|yes, or streak below stop| I{Repair budget left?}
    I -->|no| J[givenUp: repairBudgetExhausted]
    I -->|yes| K[Repair, with evidence]
    K --> L{Repair touched a protected path?}
    L -->|yes, undone, protected only| M[attempt spent; retried with the undone edit noted]
    L -->|yes, not undone or out of scope| N[blocked: repairOutOfScope]
    M --> B
    L -->|no| B
    D -->|all stages passed| S[success]
```

Every iteration re-runs **every** stage from the top, so a fix to a later stage
cannot silently leave an earlier one broken.

The one exception is a stage marked **`runOnce`**: once it has passed in a run,
later iterations of that run skip it and log `↷ <name>: passed earlier in this
run`. The Factory template uses this so that a repair re-runs only Verify and
Review, not Intake, Plan and Implement. A `runOnce` stage that failed runs again.

## The contract pane

Everything above is decided before a run starts, so the Loop Engineering page puts
it in one place. Panel 1 is the stage list, panel 3 is the live log plus past
runs, and panel 2 answers the questions a user actually has before pressing Run:

| Section | Answers |
|---|---|
| **Overview** | What will run, in what order, which steps generate vs gate, which working tree it runs in, and what bounds it |
| **Template** | Start from a recipe, or save this one for the next project |
| **Selected stage** | Edit the stage picked on the left |
| **Settings** | The four budgets and the protected-path policy |
| **Output** | Every artifact a run writes, with a link to it |

The sections are one scroll rather than four tabs on purpose: "what is this loop
going to do to my repo?" is a single question, and an answer split across tabs is
not an answer. The Overview deliberately says the awkward things out loud — a
pipeline with no gating stage is reported as "nothing gates this run, so it will
pass after one iteration without repairing anything", and a shell stage that has
not been approved is labelled as such, because that stops the run in preflight.

## Where the settings live

Two scopes, and the split matters because the config is never re-derived once a
project has one:

- **Per project** — the stage list and this project's budgets, edited on the Loop
  page. Stages are detected from that repo's own test tooling, which is why they
  cannot be an app-wide setting.
- **App-wide defaults** (`LoopEngineDefaults`, Settings → Loop) — the budgets and
  protected-path policy a project inherits **the first time** its config is
  created. Before this existed, every new project silently started at
  `LoopEngineConfig`'s hardcoded values and had to be re-tuned by hand.

Both surfaces that can create a fresh config — the Loop page and the Auto Task
sweep — seed it through `LoopEngineDefaults.newConfig(stages:)`. If either built
a config directly, the defaults would apply or not depending on which surface the user
happened to open a project from first. The defaults store deliberately holds a
stage-*less* config: a default stage list would override per-project detection,
and reusable stage lists are what templates are for.

## Templates

A `LoopTemplate` is a named stage list plus the budgets and policy it expects —
the knowledge "this is what a docs-refresh loop looks like", made portable. Twelve
starters ship:

| Template | Pipeline |
|---|---|
| **Test & Fix** | Regression → Test. The default, and what the loop did before templates existed |
| **Full Verify** | Lint (advisory) → Test → Regression. The pre-merge gate |
| **Regression** | The fault sweep alone |
| **Test** | The test suite alone |
| **Skill Loop** | Skill → Test → Regression. The generate-then-verify shape |
| **Docs Refresh** | Skill → `make docs-check` |
| **Operation App Diagnosis** | Server health → extension build → Mac build → Regression (llm-ide-specific) |
| **System Check** | One stage per llm-ide subsystem (llm-ide-specific) |
| **Plan Director** | Structure-index skill → plan-director skill: consolidate `llm-doc/plans/` into one indexed master plan |
| **Refactoring** | Refactor-planner skill → refactor-apply skill → Conform skill → Test: read the project's own rules (`RULES.md`), plan the restructuring in batches, apply one, fix non-mechanical rule violations, prove behaviour held, advance to several batches per run |
| **Doc Optimization** | Doc-structure-index skill → doc-writer skill: a generated, code-cited doc tree under `llm-doc/loop/docs/` |
| **Factory** | Set up (optional) → Intake (`factory-intake` skill) → Intake gate → Plan → Implement → Verify → Review (`factory-review` skill) → Review gate. One work item per run, in its own git worktree; a pass offers Ship as a draft PR/MR |

`LoopTemplateStore` holds these plus the user's own saved recipes. It is
**app-wide, not per-project** — carrying a recipe to the next project is the whole
point — and built-ins live in a static constant rather than being persisted, so an
improved starter still reaches a user who has already opened the page.

Two details that matter more than they look:

- A template carries a whole `LoopEngineConfig` rather than a parallel list of
  fields, so a field added to the config is automatically part of every template
  instead of being silently dropped on apply.
- A built-in cannot hardcode `swift test`. Its test stage carries the
  `LoopTemplate.detectedTestCommand` sentinel, which `applied(to:)` replaces using
  `LoopStageDetector` — or **drops the stage entirely** when nothing is detected,
  rather than shipping a command that could never run.

Applying regenerates every stage id, because ids key `VerifyApprovalStore`
approvals: reusing them would let a command approved in one project run unapproved
in another. Apply persists like any other edit, via the Loop page's debounced
autosave — the earlier design deliberately kept Apply unsaved so recipes could be
compared, but edits silently dying on a project switch proved the worse trap, so
the TEMPLATE section now warns that applying replaces and saves.

### The Factory template

The Factory is a default loop: every project gets one (`defaultKey` `factory`),
added to `system/loop.json` when the Loop page opens or when the first Factory
run starts, and like the other default loops it cannot be deleted. Its Verify
stage takes the project's detected test command. When none is detected the
stage is kept with an empty command, and a run that needs Verify does not start
until the command is entered in Loop → Factory → Verify; the tests are never
skipped silently.

The Factory template runs one work item (an issue, a file under `llm-doc/`, or
free text) in its own git worktree at `<project>/system/loop-worktrees/<run_id>`,
on branch `factory/<run_id>`. The work item is written to `.factory/TASK.md`,
fenced as untrusted data. Intake and Review are skill stages that may write only
under `.factory/`. Each is followed by an `artifactCheck` gate with a `verdict`
rule: the Intake gate requires `Verdict: ready` in `.factory/READINESS.md` (a
failure ends the run as **needs decision**), and the Review gate requires
`Verdict: approve` in `.factory/REVIEW.md` (a failure sends the findings to
repair). Set up, Intake, Intake gate, Plan and Implement are `runOnce`; Verify,
Review and Review gate run every iteration. The template forces
`alwaysUseWorktree`. After a passed run the Loop screen shows the diff with Ship
(a draft PR/MR through `POST /kb/loop/ship`) and Discard (removes the worktree
and branch). The worktree is never removed any other way.

**Regression in a worktree.** A Regression stage runs in a worktree run too. Its fault reports and the user's regression
checks are read from the project (`system/faults`, `system/self-improvement/regressions`), never from the worktree: they are
not part of the code tree. Only each fault's `verify` command runs in the run's worktree, through `loop_run_fault_verify`
with the run id, and Stop on that run cancels it. The native approval is still the project's: the grant is checked against
the project's canonical folders exactly as on the main tree, and a command changed after approval is refused. The same
command over SSH runs on the server (`loop_job_start`, kind `fault`) with the run's worktree there. A check-only loop
(Regression alone, Plan) still runs on the project folder with no worktree.

### Step reviews and the final review

After a skill step passes, an AI step review (`skills/step-review`) can check the step's own diff. Whether a step is
reviewed is `reviewAfter` on the stage; when absent it defaults to on for skills that may write code and off for
planning, documentation and read-only skills (`effectiveReviewAfter`, `ui/screens/loop/native/review.ts`). Verdicts
go to `.factory/reviews/<id>.md` and unresolved findings to `.factory/STEP-REVIEWS.md`. `reviewMode` on the loop
config (`system/factory-template.json` for the Factory) is `auto` by default; `human` ends a run on **Awaiting your
review** instead of shipping, with Approve and Request changes. See
[Edit the Factory process](../how-to/edit-factory-process.md).

**Verify loopback.** Verify is the tests, then the AI review of the code step's changes. When it fails, the findings are
added to `.factory/FINDINGS.md` and the code step runs again. In a Factory run a review's blocking findings also become
open tasks in `.factory/PLAN.md`, in its last section "Fixes from the review"; the section is taken out
before every review and comes back only when that review asks for changes, so fixed findings never stay in the plan.
The Plan step is not run again, and the fix round is told to do only those tasks, not the whole plan. The number of
rounds is up to 3 for every code-writing loop (a lower iteration setting lowers it), except a Test loop step, which
gets two: one round and one fix round (see "The test step plan"). The same failure twice in a row
stops the run early. A lint that already fails before the change is the project's, not the run's: it is never auto-fixed or
handed to the agent, and fails a later round only on a finding the run added. In a Factory with a Review step,
Implement gets no AI review of its own; the final Review's findings go back through the plan. So does a fix round that changed no file while the tests still fail; the summary
then carries the agent's reason. After the last round, or on a cost or time limit, the run stops (`stopped.limit`) with a warning and
**no MR**: a failed run never opens a labelled draft any more (tests, Review gate, `check` mode, cost/time). Only a
passed run ships (auto) or is held for you (human). In auto mode no click is needed until that final warning; the safety
gates (shell approval, secret-scan override, CI/hook block, Intake "needs decision") stay human.

## Loops

A project holds **several independent loops**, not one pipeline. Each
`LoopDefinition` has its own stage list, budgets, goal/acceptance criteria,
scope allowlist and run history, and each is run on its own — from its row in
the Loop page's LOOPS pane, a board or the Controller.

This is the shape the built-in checks take. `LoopStageDetector.defaultLoops`
seeds seven, every one of them gated so a repo that is not this one gets
only what applies to it:

| Loop | Its process | Created when |
| --- | --- | --- |
| **Regression** | The fault sweep, then the test suite — find the code behind a fault, repair it, then prove the repair did not break anything | always |
| **Test** | Grow and guard the suite, following the company test guideline: tests pin business behaviour through public calls, so they survive refactors. With a runner: `Test Structure` (native; finds the test roots and writes `llm-doc/loop/test/TEST-STRUCTURE.md` and `system/loop/test/TEST-STRUCTURE.json`), `Test Setup` (skill `test-structure-setup`, **disabled** because a runner exists), `Test Structure Check` (fails if Setup ran this run and detection still reports a missing runner or root), `Test Map` (native; classifies each untested file with the code classification matrix from `system/graph/graph.json`, falling back to file-level matching when the graph is absent, into `llm-doc/loop/test/TEST-MAP.md` and `system/loop/test/TEST-MAP.json`), `Test Write` (skill `test-gap-writer`; may only create test files), `Test` (the detected command; when Test Write created files under a root whose command differs, it also runs that root's command and fails if either fails), `Test Ledger` (native; diffs failing tests against `system/loop/test/ledger.json`), `Test Map Check` (advisory: notes when Test Write reported changes and the untested-function count did not fall, but never fails) and `Test Prune` (native, advisory; lists test files worth deleting in `TEST-PRUNE.md` — no assertion, a commented-out test, or no source file with a matching name (check by hand) — and never deletes anything). Without a runner only the first five stages exist, Setup is enabled and Test Write is disabled, and the loop is manual-only; with a runner it stays schedulable because the writer is `testWriteOnly`. A repo with no tests at all gets its structure set up first, then tests written against the map. **Test Write** takes the first file under "Unit-test candidates" and writes ONE new test file of business behaviours — not one test per function — asserting observable outputs through public calls only (no private or underscore members, no internal state, variable names or call order), building inputs in memory and mocking only external boundaries such as a solver, network or clock. **Test Setup** creates the smallest working layout for one package; for Python that is the layered layout — `tests/unit/` mirroring the source package, `pytest.ini` with `testpaths = tests/unit tests/integration` — and it never creates empty folders or files. Coverage counters are not a goal: the untested-function count is reported, never enforced, and the loop's goal and acceptance criteria (which the repair agent reads) name behaviour — a green suite, new tests that assert outputs through public calls, and Test Write's `Covered:` line — never a count. The pre-upgrade stage set was just the detected command; saved Test loops are upgraded in place (the `test` stage family is at revision 2; `test-write`, `test-setup`, `refactor-setup` and `refactor-test-write` are at revision 2 for the guideline wording, applied only to stages the user never edited) and receive the new goal and acceptance criteria unless they were edited. A saved Test loop gains `Test Prune` on its next load | test tooling is recognised (`swift test`, `npm test`, `make test`, `python3 -m pytest`, `go test ./...` from `go.mod`, `cargo test` from `Cargo.toml`) |
| **System Check** | One marker-gated stage per subsystem (Skills, Plugins, Connectors, GitHub dispatch, Backend, iOS ↔ Mac shared protocol, Mac app) | that subsystem's own files are present |
| **Plan MGMT** | Two generate-only skill stages: refresh the structure indexes (`llm-doc/loop/plan/INDEX.md` — folder, file, and function indexes), then consolidate every plan collected in `llm-doc/plans/` into the hierarchical, line-limited master plan `llm-doc/loop/plan/PLAN.md` (the `plan-structure-index` and `plan-director` central skills). With no plans collected yet, both stages bootstrap from the code alone — index the codebase and derive a first `proposed` master plan from real signals (oversized files, missing tests, TODOs) — and those indexes ground every plan written later | a git working tree resolves (like Regression — `llm-doc/` lives at the *project* root, which in the clone-into-code layout is not under the git root, so no filesystem marker would be safe) |
| **Issue Generation** | Plan MGMT’s Structure Index → Plan Director → Plan Check, then the app-side native `issues.generate` follow-up: after a passing plan, accepted open area/file groups become hosted issues, multi-file areas and large single files get parent/child issues, and each group and Plan Director task is recorded in the durable issue-source map. The pre-record gate fails the Loop if issue generation or hierarchy verification fails. Proposed areas, completed tasks and tasks without a `Done when:` are never filed; the agent never receives the issue token. Preview mode writes the issue plan artifact only; an optional repository select overrides the project’s active repository | same as Plan MGMT, plus a saved repository linked to the project (or the loop’s explicit target) and the Issues board feature |
| **Refactoring** | *Read the project's own rules, plan, apply, verify against the code graph — and keep going for several batches.* With a runner the loop runs fourteen stages, `Refactor Structure` through `Refactor Graph Check` (sixteen when the project also has a detected lint/typecheck command, see "Check Baseline and Check" below), in that order (see "Structure is verified by the graph"). `Refactor Graph` writes `RULES.md` (the project's own `CLAUDE.md`/`AGENTS.md`, rule files, linked convention docs and which lint/test tooling is present, quoted verbatim as data — never loaded as instructions) before it snapshots the code graph once per run, so both the planner and the apply/conform stages can read the target project's conventions instead of guessing; `Refactor Graph Check` compares the graph's structural counters after the batch. `Refactor Test Write` first secures one end-to-end before/after-equality test, then writes tests that pin the first `todo` batch's gap files' outputs through public calls, before any code moves, and `Test Baseline` requires the suite to be green first. Without a runner only the first seven, planning, stages run. `Refactor Plan` (`refactor-planner` skill) reads `RULES.md` and writes `llm-doc/loop/refactor/REFACTOR.md`: small, behaviour-preserving batches `R1`, `R2`, … each `todo`/`done`/`skipped`/`blocked`, toward a professional, AI-friendly structure (CLAUDE.md/AGENTS.md, module boundaries, small focused files, consistent naming, an entry-point index) **and** toward satisfying the project's own rules — every batch states which rule sources it touches or fixes (`- Rules:`), and a folder/repo-scale plan adds `- Area:` per batch and orders safest-first by fewest dependants. `Refactor Apply` (`refactor-apply` skill) reads `RULES.md` and applies the FIRST `todo` batch only, so its result satisfies the project's own conventions, not just "tests still pass". `Refactor Conform` (skill `skills/refactor-conform`, optional) runs next and fixes any non-mechanical rule violation (naming, design principles, comment language, …) the batch's own files still have, behaviour-preservingly, writing its fixes to `llm-doc/loop/refactor/RULE-REVIEW.md`; when the central skill is not installed the stage is **skipped with a warning** ("Apply Central Skills to the project to enable Conform"), never failing the run. When the project has a detected lint/typecheck command, **Check Baseline** (before Apply, non-repairable — a red baseline ends the run rather than having the loop repair pre-existing lint/type breakage) and **Check** (after Conform, repairable) run that command the same way `Test`/`Test Baseline` run the test command. `Test` runs the detected test command (`Test Ledger` then records its failures), so a batch that broke something goes through the ordinary repair/retry — and a retry never re-applies: a code-applying stage runs at most once per **batch** ("… already applied its batch this run; skipped"), so the next iteration of that batch repairs it instead of stacking a new one. The loop keeps the normal protected-path policy, but a **code-applying stage** sees `revert`/`stop` as `warn` (`LoopEngineRunner.effectivePolicy`): a move may rewrite the imports in tests and build config, which `revert` would undo alone and leave the tree half-moved, so `Refactor Apply`'s edits are kept, logged and journalled for the Run Changes review (its row still reads passed, listing the touched paths) and `Check`/`Test` verify them. `off` stays off and `warn` stays warn. The `Test` stage's repair — and every other stage — keeps the loop's policy, so a repair that edits a test to make it pass is still reverted and blocks the run (weakening, skipping or deleting a test is never allowed). Only a blocking shell stage counts as the verify stage after `Refactor Apply` — the regression sweep and advisory stages do not. **Rollback.** A batch that cannot be made green — a repairable stage gives up, the Graph Check fails, or the run otherwise ends unsuccessfully after the batch started — is rolled back: every path the batch's own stages touched is restored to its content just before the first batch edit that touched it (so a user save made between two edits survives — a path is left alone whenever it changed after the batch last touched it; one made inside an agent edit's own window is not told apart from the agent's write) (never the whole tree, so concurrent user edits elsewhere survive; a moved file counts under both names) — except a path that changed after the batch's last recorded edit (a save of the user's, a shell stage's `--fix`), which is left alone and reported, and a path absent from the pre-batch tree, which is deleted only when the agent reported creating it (a file the user made meanwhile is never deleted); either leaves the batch reported as only partly rolled back and `blocked`, and the batch's header in `REFACTOR.md` is rewritten to `(status: blocked)` with a `- Blocked: <stage> — <reason>` line. An ending that says nothing about the batch — a red `Test Baseline`/`Check Baseline`, or a plain agent/transport `.error` — instead puts the restored batch back to `(status: todo)`, to be retried as-is. A restore that would touch a `.gitignore` refuses to run at all (a file the batch un-ignored would be deleted for good), leaving the tree and a `blocked` batch for a human. A `blocked` batch is never retried as-is; the next plan appends a smaller batch that first removes the blocker (`- Replaces: R<n>`), Mikado-style. The run is **not** rolled back on a user Stop or a pending approval — those are a human deliberately looking at the tree. **Several batches per run.** After a batch's Graph Check passes, if the plan still has a `todo` batch and the run is under its **Batches per run** limit (a stepper next to the loop's other budgets, default 3, range 1–10) and time budget, the runner moves straight to the next batch's `Refactor Test Write` without re-running the planning stages; each batch gets its own iteration count, repair budget and rollback point, so a later batch rolling back does not undo an earlier one that was already verified — the run still succeeds when at least one batch made it through. Nothing is committed — the changes land in Run Changes for review. **Manual only**: it cannot start on a schedule (and Loops have no schedule) | a git working tree resolves; **plan-only** (the test-writing, baseline, apply, conform, check, test, ledger and graph-check stages are omitted) when no test command is detected — code is never edited without a verify stage |
| **Doc Optimization** | `Doc Index` (`doc-structure-index` skill) writes `llm-doc/loop/docs/INDEX.md` — each area of the codebase, its page, and the files/symbols it must cover; `Doc Writer` (`doc-writer` skill) writes or updates every listed page (purpose, logic step by step, key files and functions, invariants, how to change it safely). A **generated** tree — hand-written docs are never edited — whose every code claim is cited as a backticked repo-relative path, `path:line`, or bare symbol name, so the code graph can link each page to the code it explains. The Input and Output resolve against the **repo (git) root only** — the tree lives inside the repo, never the project root's `llm-doc/` (they land in `<repo>/llm-doc/loop/docs/`), because docs outside the git tree are never scanned and so could never be linked. The citation edges reach the server's find-code ("documented by") through the code-graph upload's citation overlay; the graph views keep rendering the code graph without doc nodes | a git working tree resolves |

**Refactoring on the desktop.** The desktop runs Refactoring in an isolated worktree. The planning stages run once; then each `todo` batch in `REFACTOR.md` gets its own run of the batch stages, up to **Batches per run** (default 3), and its own rollback point: a checkpoint of the worktree taken without a commit (`loop_worktree_checkpoint`). A batch that fails is restored to that checkpoint (`loop_worktree_restore`) and marked `blocked` with the stage and reason; a red Test Baseline, a failed agent call, or a budget stop instead leaves it `todo` to be retried as-is. A batch that passed stays even when a later one is rolled back, and the run passes when at least one batch applied or nothing failed. The wall-clock budget and the cost ceiling cover the whole run, not each batch. Before planning, the run takes its Test Baseline once and stops when the tests cannot pass, with nothing planned, changed or sent to a model. Within a batch, the graph snapshot, the planner, Test Write, Apply and Conform run once; a repair re-runs the checks, never a second batch. Refactor Apply and Refactor Conform are refused unless the loop runs in a worktree and a blocking test stage follows Apply. Every write is judged by the protected-path policy except a NEW test file named like a test (`test_*.py`, `*.test.ts`, …) and, for Apply and Conform, an existing test whose whole change rewrites where the same names are imported from, to a module the batch's planned `- Files:` names (read before the agent runs) — never a `conftest.py`, helper, or added import. With no detected test command the loop is plan-only, and repairing a saved Refactoring loop adds the missing stages back once a test command appears. The graph gate fails only on a new import cycle, a new file over 500 lines (old Mac graph shape only), or an empty graph; a graph that shrinks is reported, not failed, since a refactor may delete dead code. The Loop's machine data (`system/loop/`) and test reports (`llm-doc/loop/test/`) stay out of the MR; the plan and rule review (`llm-doc/loop/refactor/`) go with it. A passed run opens Ship, so the run ends as one draft MR. Files git ignores (for example `__pycache__`) are not part of a checkpoint and survive a rollback.

They used to be pinned *stages inside one loop*, which meant one iteration
re-ran all of them from the top: a failing Mac-app check dragged the fault
sweep and the whole test suite round again, and the budgets could not tell the
two jobs apart. Splitting them gives each its own iteration count, its own
"what does done mean", and its own place in the journal.

- **A default loop cannot be deleted** (`LoopDefinition.defaultKey` marks it;
  `ensureDefaultLoops` recreates it if it goes missing) — the same invariant
  the pinned stages had. It stays fully editable, and the escape hatch is
  per-stage `enabled`.
- **Loops do not have a cron.** A Loop starts only from ▶ Run, a board, the Controller or the run manager. Scheduled work belongs to Auto Tasks: schedule them on the Auto Tasks page. Legacy `runsOnSchedule` data is ignored.

- **One editable loop is guaranteed.** The built-ins cannot be deleted, so a
  project always keeps a loop of the user's own — "Main Loop", seeded on first
  setup and preserved by the migration below (its built-in stages move out; the
  loop itself stays). It is seeded, not enforced: deleting it later sticks.
- **Exactly one loop is Primary (★), and never a stage-less one.** The phone
  addresses that one — its Start runs *that* loop, not the whole sweep, because
  it only ever shows one loop's stages, log and history. Everything else
  reaches its own loop from the Loop page.
- **A pre-split project is migrated, not re-detected.** The single "Main Loop"
  has its built-in stages moved into the three loops above — commands, renames,
  `enabled` flags and the project's budgets come with them — and survives as an
  ordinary user loop — kept even when the split leaves it with nothing, since it
  is the project's editable loop. `ensureDefaultLoops`
  is idempotent and runs on every load, so this happens once, silently, with no
  action from the user.

### Steps are paced and checked

The native Loop (desktop) moves one careful step at a time, and checks each step before the next one starts.

- **Pace.** After a stage finishes, the runner waits **Pause between stages** (`stageDelaySeconds`, default 2 s, 0 turns it off, per loop in the Loop options) before it starts the next one, so files, git and the core settle after an agent wrote something. There is no wait before the first stage, after the last, after a stage that was skipped because it already passed, before a repair, or after a Stop. The Refactoring driver waits the same time between planning and batch 1 and between batches. A Stop ends a wait at once.
- **A model's answer is checked by code before the next step.** A skill stage that the agent finished must also meet a plain contract (`step-contract.ts`), no second model involved: every skill must return a reply; the planner must leave a plan with at least one `### R<n> … (status: …)` batch and no malformed heading; Test Write must return `Covered:` lines whose named files exist; Apply must say `Applied: R<n>`, the plan must show that batch `done` or `skipped`, and a `done` batch must have changed code; Conform must say `Conformed: R<n>`. A stage with an edited prompt is only held to the first rule. A failed contract fails the stage with the reason and the agent's reply, so a repair sees both.
- **Time limit.** The request to the core for an agent step waits as long as the step's own limit (30 minutes by default) plus a minute, not the 30 seconds of an ordinary request.
- **Graph generation is code, not a model.** The graph comes from the graph-kit scanner (`graph-kit/bin/graph-kit.js`, run by the host's `graph_generate`). The graph, test-map, ledger, prune, artifact and shell stages never call the model, and a test fails if one does. A graph is validated before it is used: a `schemaVersion`, unique node ids, and every edge pointing at an existing node. An invalid or empty graph fails the snapshot (it never becomes the baseline), and an invalid saved baseline fails the verify.

### Work and Final review (the two process switches)

Every loop except the Factory has two switches at the top of its settings; both work through the one run path.

- **Work: Everything it finds** (default, `workMode` absent). One run repeats the loop's steps as passes, up to **Passes per run** (`maxPassesPerRun`, default 3, 1 to 10), and stops after the first pass that changes nothing real. A pass counts as progress when it changed a path outside the loop's own folders (`system/loop`, `system/loop-runs`, `system/loop-worktrees`, `llm-doc/loop/test`, `llm-doc/loop/runs`, `llm-doc/regression`, `.factory/`), so ledgers and maps do not keep it going. The time budget and cost ceiling are per run, and each pass gets only what is left. A pass that fails, is stopped, held or blocked ends the run; earlier passes stay in the record. A run without its own worktree is one pass, and the Refactoring loop keeps its own batches per run.
- **Work: One item I name** (`workMode: "one"`). ▶ Run asks "What should this run do?" (one line, required, kept only in the screen, never in `loop.json`) and tells the agent on every prompt of the run: do only that item, then stop. A scheduled run has no task and is skipped with a notice. A queued run carries its task (and a board's input path) with it in the run manager. A queue an older build kept in the page's storage is not restarted: it is dropped once with a notice. The Refactoring loop applies one batch.
- **Final review** (`reviewMode`), the same switch as the Factory's: **Auto** (default) opens the draft merge request after a passed run with changes; **Human** holds that run for your approval and opens nothing by itself. Verify and the AI step reviews run the same way in both; only who approves the finished run differs. Every loop board has the same **Final review: Auto / Human** toggle in its header as the Factory board; it saves the loop's own setting in `loop.json`, and an open Loop page takes the change. A held run is recorded as `awaiting_review` and sits in the board's **Waiting for you** lane, where **Approve** opens its draft MR through the same shipper as Auto mode (or the Ship panel on the Loop page does). Only the loop's newest run can be approved, and not while the loop runs, because all its runs share one branch; an older held run reads "not shipped". A run held because its worktree had files an earlier run left (this happens in Auto mode too) gets no one-click Approve: review its diff in the Loop page's Ship panel first. Every loop board draws its lanes and cards through the same `LaneBoard` and `Card` components as the Factory board; `loopRunCardView` / `loopRunLanes` (`ui/screens/factory/loop-board-run.ts`) turn the run journal into that model.

### The Done lane and check-only loops

A loop's board keeps a finished card in its **Done** lane by rule, not by age (`doneState` in `ui/screens/factory/loop-board-run.ts`):

- **A run that opened a merge request** shows the MR ("MR open - shown until merged", with an Open PR/MR action) and stays on the board until the MR is merged; the board polls `/kb/loop/ship-status` like the Factory board (every 5 minutes while shown, and on Refresh) and hides a merged run's card by itself. An MR closed without merging gets **Done**.
- **A finished run with no MR** (the setting is off, or a blocked ship) gets **Done** too. Done removes the run's worktree and hides the card, but only for the loop's newest run and never while the loop has a run live or queued; an older card, or any card while the loop runs, is only hidden. For an MR loop, Done never deletes unshipped work: when the worktree has changed files or unpushed commits it removes nothing and says "This run's branch still has unshipped changes: open the run to ship them, or Discard to remove them." Every removal (Done, Discard, Approve) re-checks the run manager right before it and refuses with "This loop started a run; try again when it ends." when the loop has a run.
- **Check-only loops** (Regression, Plan MGMT and Issue Generation, `isCheckOnlyLoop` in `ui/screens/loop/native/check-only.ts`) never open a merge request, whatever `openMergeRequest` says, and never use a worktree (`loopRunsInWorktree`): they run on the project folder, so Plan MGMT's output (`llm-doc/loop/plan/`, such as `PLAN.md` and `INDEX.md`) lands there directly; the Issue Generation follow-up reads that same checked file. The Loop page shows the merge-request and worktree settings off and disabled with the reason. Without a worktree the run takes the plain single-pass driver. Their Done button only hides the card; an old worktree from before this rule stays until it is discarded. A held check-only run left over from before offers Done instead of Approve.
- The board shows "MR status unavailable" when the status poll answers with an error for every request; cards stay as they were.

### Where a loop run executes

Every loop except the Factory runs in the **background run manager** (`ui/screens/loop/native/run-manager.ts`, the loop part in `run-manager-loop.ts`), the same place Factory runs live. The Loop page's ▶ Run and a loop board's ▶ Run call `startRun(projectRoot, loopRunItem(loop, request), "full")`; the run manager reads `loop.json` when the run starts, so the saved loop is what runs. Consequences:

- **A run survives leaving the Loop page.** Nothing in a screen owns it. The page and the board only observe it (`liveRuns`, `subscribe`, `subscribeLoopRunEvents`): the page mirrors the run's log, its Pause, Resume and Stop go to the manager (`setRunPaused`, `cancelRun`; a Pause holds the run at the next step boundary, which includes the one before its end, so a Pause during the last step also holds the record until Resume, and it times out after the loop's pause timeout), and the board draws the running card from the live run (stage, step progress, model), not from a stored card. A run whose project is closed holds at the next step boundary ("Waiting for its project"), and a run that ends while its project is closed (even a cancelled one) writes its record only when the project is open again.
- **One loop run per project at a time.** A loop run copies the loop's saved state into its worktree and back, so two at once would overwrite each other. A second run of another loop waits in the manager's FIFO queue (state `queued`) and starts when the first ends; a second run of the *same* loop is refused while one is running or queued. A Factory run is not held up by loop runs. The queue is the manager's: the Loop page's **Leave queue** and **Clear queue** cancel queued runs, and Stop cancels the running one and clears the rest.
- **A board request needs no Loop page.** The board's ▶ Run publishes the `run-loop` shell-bus event; the shell answers it (`board-run-request.ts`, installed from `Shell.tsx`) by starting the run and telling the board "Started" or "Queued behind the current run". A run the manager refuses later (a declined approval, a stage that cannot run) is answered when it ends.
- **A Loop never runs on a cron.** Scheduling is an Auto Task feature: `ui/screens/tasks/scheduler-host.ts` owns the one scheduler, reads the task schedule, and runs tasks while the app is open. The Loop page and `loop-kit` no longer start loops on a timer.

- **A run that needs a person reaches the page.** A run held for review, or whose ship was blocked, announces it in its end event; if the Loop page is open it opens the Ship panel for that run. Otherwise the run's record carries it and the board's **Waiting for you** lane or **Review worktree…** reaches it later.
- **Phone and bus.** Loop runs call the same `onStage` and `onRunFinished` hooks as Factory runs. The Factory board ignores them (`factoryLiveRuns`): their item key is `loop:<id>`, so no Factory card matches.

The single-stage **Run stage** button is not a run and stays on the page. A Factory run started from the Loop page's picker still runs on the page, as before.

### Input path

A loop that plans, applies or tests code (Refactoring, Test, or any loop with a Refactor Plan, Test Write, Refactor Apply or Refactor Conform stage) has an **Input path** in its Overview: the folder of the repository it works on. It is empty by default, which means the whole repository; enter a folder such as `src/billing` to limit the work to it. The path is relative to the repository root, and a path that is absolute, contains `..`, or points into `.git`, `.factory`, `node_modules`, `system/` or `llm-doc/loop/` is refused. A run does not start when the folder does not exist.

With a path set, the stages work on that folder only, and code checks the result:

- Plan, Apply, Conform and Test Write are told to work only under the path (the planner's Target path and the Apply and Conform Output path show it).
- The plan is rejected when a batch's `- Files:` names a file outside the path.
- Apply and Conform may change a file outside the path only by import or reference updates that a move inside it needs: the file's whole change must be import lines, with the same imported names, pointing at a module the batch names. Any other change outside the path fails the stage with the file named. This check applies in a worktree run; in a run in the main working tree it fails closed.
- The test map counts only the functions under the path; tests may live anywhere.
- The code graph stays whole-repository, so the dependants of a moved file are visible.

### Issue trail

Every runner reports to a GitHub/GitLab issue the same way, through one shared module,
`ui/screens/loop/native/issue-trail.ts`: one comment per finished step
(`**<process> · <step>** — passed/failed`, the run id, the attempt, and only safe facts —
changed file names, a test command with no `=` or `://`, one verdict line), then one **run
summary** as the last comment (outcome, a table of every step with its result and attempts,
changed files, time, cost, and the MR link or why none was opened). Comments are posted in
order, one run at a time, and never fail or slow the run. Names from agents or users sit in
code spans, so they cannot mention people or render links.

- **Factory** (board and Loop screen): a run started from an issue comments on that issue.
  Intake, Implement, Verify and Review post; Setup and the two gates stay silent. The Ship
  comment and the run summary come last.
- **Any other loop** (Refactoring, Test, a user loop): turn on *Open an issue per run and
  comment each step on it* in the loop's options. The run then opens one issue in the
  repository of its run root (it must be in Settings → Repositories), titled
  `<loop name> run <run id>` and listing the enabled steps, and comments there. It is **off by
  default** because it writes to the hosted repository.

Settings → Repositories gates both writes: *Comment on issue* for comments and *Create
issue* for a new issue. The token is the one saved for the provider in Settings → Built-in keys.

### Issue Generation

The **Issue Generation** starter is Plan MGMT's plan stages followed by a native app-side task. The plan still
passes Plan Check before anything is written. After the stages pass, a **pre-record after-run gate** calls the core
task `issues.generate` with the saved repository linked to the run's project (or the loop's explicit Issue
repository option). A missing repository, invalid issue plan, provider refusal or failed hierarchy readback marks
the Loop record failed; it cannot pass while issue generation failed. The same native issue-plan engine also accepts `source: plan-tasks` with a meeting `planId`: it maps the stored
plan tasks through the same validation, mapping and publisher (with each task as an issue). The legacy
`/kb/dispatch` route remains for its preview and guardrail-reviewed Backlog/Linear path; for GitHub it records the
same meeting-plan mapping and reuses an issue already filed by this engine, so the two paths cannot file the same
task twice; a legacy issue body is preserved when the first new-engine run adopts it. For Plan Director it reads
`llm-doc/loop/plan/PLAN.md` and `areas/*.md`, writes `llm-doc/loop/issues/ISSUE-PLAN.json` and `ISSUE-PLAN.md`,
refuses invalid plans before the provider call, files one issue per accepted area/file group, splits large
single-file areas by function, links multi-file and large-area children through GitHub sub-issues or GitLab
work-item hierarchy, verifies the links, and records every filed group and Plan Director task ID in
`issue_source_links`. A changed group updates its existing issue; a rerun does not create it again. If an older
GitLab lacks the work-item hierarchy API, the flow keeps the mapping and Issues-board hierarchy instead of failing.
Completed `[x]` tasks, `status: proposed` areas and tasks without a `Done when:` check are not filed. Each submitted
task also carries deterministic code evidence in the artifact: a real function, a todo-marked existing file, a
file-only match with a warning, or a new file. The Issues board joins the durable mapping to show parent and
sub-issue counts.

The **Preview** checkbox in the Loop's Issue options writes the plan artifacts only; the user publishes later with
the **Plan → Issues** Auto Task. The Issue repository select overrides the project-linked active repository for
this Loop; blank keeps the project-linked active repository. This flow is not a Loop agent stage and never gives
the agent an issue token or network path.

## Stages

A stage is one step of the run (`LoopStage`). Seven kinds are described here; the enum also has `incidentTriage` and `sdkSurfaceDiff`, which this page does not cover:

- **`testMap`** — a native, deterministic step of the Test loop; the model never runs it. Its `testOp` is one of three operations. `structure` detects the test roots and runners (`extension/tests` with `npm test`, `desktop/src-tauri` with `cargo test`, and so on) and writes `llm-doc/loop/test/TEST-STRUCTURE.md` and `system/loop/test/TEST-STRUCTURE.json`; it fails only when Test Setup ran since the last structure detection and detection still reports a missing runner. Otherwise a missing structure passes with a note, so a loop whose Setup is disabled (a runner such as `make test` was detected) is not blocked; Test Map then reads no existing tests. A Python folder counts as a pytest root when it has a `tests` or `test` folder and pytest is configured by `pytest.ini`, `conftest.py` (beside the tests folder or inside it), a `pyproject.toml` naming pytest, a `setup.cfg` `[tool:pytest]` section or a `tox.ini` `[pytest]` section. `map` reads the code graph at `<repo>/system/graph/graph.json` (or, when absent, falls back to file-level stem matching, recorded as `source: files`) and writes `llm-doc/loop/test/TEST-MAP.md` (for people) and `system/loop/test/TEST-MAP.json` (the machine data the stages read). A function counts as tested when its exact name appears as an identifier or string-literal token in a test file under the matching test root whose name or tokens also match the source file's stem. Untested files are sorted into four sections by the code classification matrix (`CodeQuadrantClassifier`; complex = at least 60 lines and 3 functions, many collaborators = 6 or more, counting only imports that resolve to a file in the graph plus the files it calls into, so stdlib and third-party imports never count; over-complex = 500 lines or complex with many collaborators):

  | Section in TEST-MAP.md | Quadrant | What the loop does |
  | --- | --- | --- |
  | `Unit-test candidates (domain logic / algorithms)` | complex, few collaborators, and no mapped test yet | Test Write picks from here; it skips a candidate whose test file already exists |
  | `Integration-test candidates (controllers / pipelines)` | glue: view / view-model / router role, or many collaborators | covered by an end-to-end test, not unit tests |
  | `Refactor first (over-complex — no tests until split)` | complex with many collaborators, or 500+ lines | split first, with a regression test as the safety net |
  | `Not tested by policy (trivial)` | small and simple | no tests |

  Within a section files rank by fan-in (the `usedBy` count), then size. On a layered Python root (`tests/unit/` exists), TEST-STRUCTURE.md's "Where a new test goes" mirrors the source path (`logic/domain/x.py` → `tests/unit/domain/test_x.py`), the suite command is `pytest --ignore=<tests>/performance` (`<tests>` being the root's test directory, relative to its package) whenever `<tests>/performance/` exists (performance tests excluded; every other test folder still runs), and Python files under a top-level (or one-level-down) `analysis/` are never test targets. A `map` stage placed after Test Write is advisory: it notes when Test Write reported changes and `untestedFunctions` did not fall, and passes. `ledger` diffs the Test stage's failing ids against `system/loop/test/ledger.json` (see "Regressions become faults"). In a worktree run these outputs are written to the main checkout root while reads use the run root; the ledger stage reads and writes `ledger.json`, faults and approvals under that main checkout root.

- **`testPrune`** — the Test loop's native, advisory prune report: it scans the
  test roots and writes `llm-doc/loop/test/TEST-PRUNE.md`, a list of candidates
  for deletion; it never deletes a file. It is its own kind, not a `testMap`
  operation, because a build that predates it reads an unknown kind as
  unsupported (kept, never run) but rejects an unknown `testOp`, which would
  set the whole `loop.json` aside.
- **`artifactCheck`** — an in-app check of generated artifacts, with no shell and no agent: files that must exist, line caps and resolvable citations, configured by `check`. Refactor Plan Check is one. Its `verdict` rule (`check.verdict: { path, line }`) reads one explicit file under the run root, dot-folders such as `.factory/` included, and fails with `verdict file missing: <path>` or `verdict line missing: "<line>" in <path>` unless a trimmed line equals `line` exactly; the Factory gates use it. A build that predates this kind reads it as `.unsupported`.

- **`codeGraph`** — a native step of the Refactoring loop; the model never runs it. Its `graphOp` is `snapshot` or `verify`. `snapshot` asks CodeGraph for a rescan through the `GraphRescanning` protocol in `Core/Contracts/` (optional: without a rescanner, as in a build with no code graph, snapshot still reads an existing `graph.json` and passes when none loads; with an existing file but a busy or unavailable rescan it uses the existing file with a warning), rescans and loads the graph at the run root, and writes `system/loop/refactor/graph/before.json` and `llm-doc/loop/refactor/GRAPH.md` under the main checkout root. It is taken once per run; later iterations pass without rewriting it. `verify` rescans again: a rescan that is busy or unavailable fails the attempt ("graph not regenerated (<reason>); batch R<n> not verified"), so a stale graph is never compared. Without a rescanner `verify` never compares either, even against a `graph.json` an earlier build left behind: it passes with "code graph not available in this build; batch R<n> not verified", records no delta, and the run summary prints `**Graph:** not verified (no code graph in this build)`. Otherwise it writes `system/loop/refactor/graph/after.json` and `GRAPH-DELTA.md` and fails when a structural counter regressed or the batch's `Expect:` counter did not fall. A batch marked `skipped` passes with nothing to verify. Builds older than this read `.codeGraph` stages as `.unsupported` and leave them untouched.

- **`regressionSweep`** — re-runs the `RegressionRunner` sweep over the project's
  fault reports. Its own score is the failing-fault count (every fault not
  `unchanged` or `repaired`). The sweep's own fault repairs run inside the same
  protected-path guard and transport retry as a stage repair; a repair the
  policy rejects is recorded `repairFailed` without being re-verified. Those
  repairs also honour the loop's scope allowlist (`scopeGlobs`): a fault repair
  that edits outside it is a violation, as a stage repair's would be. A fault
  whose verify command still needs approval ends the run `needs approval`
  instead of retrying.
- **`shellCommand`** — an arbitrary project command (`swift test`, `npm test`).
  The desktop host requires a native Cancel-first dialog approval pinned to the
  command's exact SHA-256, the loop/stage id and the working folder before it will
  ever spawn `/bin/sh`; the retired Mac app's equivalent was `VerifyApprovalStore`. A
  page-side `window.confirm` or localStorage list is not an approval: the host
  re-reads `system/loop.json` and refuses when the command changed.
- **`skill`** — a central skill executed as a *generate* step: it edits the tree,
  and the verify stages decide whether that helped. When the agent call fails
  (retried once first only when the request provably never reached a running
  agent — could not connect / `ECONNREFUSED`; a timeout, a dropped connection
  or any 5xx is not retried, since the agent may already have edited) the stage is recorded
  **errored**, and a run in which any stage's last attempt errored ends
  `error`, never `success` — a passing verify stage does not launder it (tests
  passing on an untouched tree, or a check passing on an earlier run's files,
  prove nothing about this run); only that stage running cleanly in a later
  iteration does.

Which stages a default loop starts with is `LoopStageDetector`'s decision — see
[Loops](#loops) above.

Four per-stage properties shape how a stage participates:

- **`enabled`** — `true` (default) or `false`. A disabled stage is skipped
  entirely: not run, not preflighted for approval, never gating the run. This is
  the escape hatch for pinned default stages, which cannot be deleted (the
  detector re-adds them on load) — disabling is how a project runs a smaller
  loop than its detected defaults. `ensureDefaultStages` preserves the flag, so
  a disabled default stays disabled across loads.
- **`severity`** — `blocking` (default) or `advisory`. An advisory stage runs, is
  logged, and is journalled, but never triggers repair, never counts toward a
  stall, and never fails the run. This is what makes it safe to put a linter or a
  formatter in the list; as a blocking stage, one formatting nit would consume
  every iteration.
- **`timeoutSeconds`** — per-stage override of the runner's 600 s default. A full
  build-and-test cycle and a two-second format check do not belong under one
  number.
- **`runOnce`** — `false` (default) or `true`. A `runOnce` stage that passed is
  skipped in later iterations of the same run, so a repair does not pay for it
  again. It is written to `loop.json` only when `true`.

### Where a loop writes what it generates

Everything the default Plan MGMT, Refactoring and Doc Optimization loops **generate** lives
under `llm-doc/loop/<loop key>/` — `llm-doc/loop/plan/` (`INDEX.md`, `PLAN.md`,
`areas/`), `llm-doc/loop/refactor/` (`REFACTOR.md`) and `llm-doc/loop/docs/` (the doc
tree, inside the **repo**). The paths come from one place, `LoopOutputLayout`.
`llm-doc/plans/` is **not** loop output: chat's "Save Plan" and the knowledge-base
export write plans there, and the Plan MGMT loop reads them from there as its Input — so it
does not move. (`llm-doc/loop/<yyyy>/<MM>/` still holds the dated run-summary notes;
loop keys are never four digits, so the two do not collide.)

A project saved by an older build is brought forward by the ordinary default-stage
revision mechanism (`DefaultRevisionCatalog`, revision 2): a stage whose content still
equals its recorded revision-1 content is replaced, an edited stage is left alone and
shows "update available" with a one-click reset. The loop's goal / acceptance text moves
with it **only if it still equals the text the loop was created with**. At the same time
`LoopOutputMigration` moves the files the upgraded stages had generated (see the
invariant in `invariants.md`).

### How a skill stage's paths are resolved

The Mac resolves a skill stage's Input/Output to **absolute** paths
(`LoopStagePaths`) and sends both forms ("Input: /abs/llm-doc/plans
(llm-doc/plans)"), so the agent never has to infer a folder. The rule mirrors the
stage prompts: absolute paths as given, `.` is the git root, doc stages resolve
against the git root only, and every other stage uses the git root when the
Input (or the Output's parent directory) exists there, else the project root
(an LLM-IDE project, git root at most 3 levels below it). If a resolved path is
outside the git root and the project's `llm-doc`, the stage fails **before** the
agent is called (`Input|Output path … is outside the repo and the project's
llm-doc`) instead of silently writing nothing. The artifact check applies the same parent-folder rule (repo when the file's
parent folder exists there, else the project root). A non-doc stage writing
`llm-doc/…` inside a throwaway sibling worktree is refused up front; a leading
`~` is expanded and containment is case-insensitive.

### How a shell stage runs

On the desktop the gate is `desktop/src-tauri/src/loop_approval.rs`, not the Mac's
`VerifyApprovalStore`: `system/loop.json` and the fault reports are working-tree
files the webview can write, so the host derives the stage list and every
`verify:` command itself, shows the exact commands and folder in a native dialog,
and mints a token bound to their hashes. Editing a command after approval
invalidates the token and nothing runs. A scheduled run never opens a dialog: it
reuses a still-valid token for the exact same command set or skips the loop.

A shell stage (and every verify command) runs through `GroupedSubprocess`: `/bin/sh -c`
in its own **process group**, stdin from `/dev/null`. Stop, a timeout, and the
resource guard send SIGTERM and then SIGKILL to the **whole group** (plus any
descendant that left it), so `swift test`'s compiler and test processes stop, not
only the shell. Output is captured as the first 64 KB plus the last 192 KB with an
elision marker between them, and decoded leniently (a non-UTF-8 byte cannot empty
it).

When the shell exits normally, a background process it left behind that **still
holds the output pipe** is stopped after a 2 s drain window, so the stage's result
never waits on it. Background members that **do not** hold the pipe (for example
`server >/dev/null 2>&1 &`) **survive** a normal exit — by design, since a stage
may legitimately start a server for a later stage.

## Verification steers on a measured score

`StageOutputParser` extracts a failing-test count from recognised runners (XCTest,
swift-testing, `node --test`, pytest, jest, `go test`). `ProgressWatch` then
compares successive failures for that stage:

- **Score strictly decreased** → progress. The streak resets and the loop keeps
  going.
- **Score equal or worse** → no progress. The streak increments; at
  `consecutiveFailureStop` the run gives up with `noProgress`.
- **No score** (an unrecognised runner) → fall back to comparing a normalised hash
  of the failure output, which is the pre-score behaviour: identical output
  increments, different output resets. Giving up this way reports
  `repeatedFailure`.
- **Score disappeared** (the last failure had a count, this one has none) → worse,
  never progress: the change broke the build or the test run itself (a compile
  error prints no summary). The next repair is always granted, even at
  `consecutiveFailureStop`, and is told "your last change stopped the tests from
  running" with the first error lines. Count-less failures after that stay
  not-improved until a count returns; giving up this way reports
  `stoppedReporting` (`given_up.stopped_reporting`).

### Smarter run flow (flake gate, stop rules, stage-only re-verify)

- **Flake gate.** Before the FIRST repair of a failing shell stage **in a run —
  in a batch, for a refactor run that moved on to another batch** (the
  flake-checked set resets with the rest of the per-batch state), the
  stage is re-run once. A pass is journalled (`flaky` on the attempt plus an
  `agentNote`), warned in the log, counts as passed for that iteration, no repair
  is spent, and the summary note and finish notification say "passed after a
  re-run — possibly flaky" (a stage flagged flaky in two different batches of
  the same run is still named once, not once per batch). A re-run that fails
  too is journalled, and the repair is shown the re-run's output when it failed
  differently. Timeouts and exit 127 skip the gate; the budget is re-checked
  after the re-run.
- **Re-verify only the failed stage.** After a repair the runner starts the next
  iteration and re-runs just that stage; each repair round is charged as one
  iteration, so `maxIterations` still means at most `maxIterations - 1` repair
  rounds per batch (advancing to the next batch resets the iteration count,
  repair streak and per-stage repair counts). Only once the stage passes does
  the full pipeline run again (in that same iteration); a code-applying stage
  still never re-runs within the same batch and still needs an enabled,
  non-advisory verify stage after it.
- **Stop rules.** `consecutiveFailureStop` defaults to 3 for NEW loops (persisted
  configs keep their value). The first no-progress verdict after one repair always
  gets one informed repair (the attempt ledger is in its prompt). The run stops
  early (`repeatedFailure`) when the same failure set returns after two repairs
  with DIFFERENT diffs. A partial fix (a test fixed, another newly failing, no
  better count, and the failing set did not grow) is neutral: the streak is
  neither reset nor incremented.
- **Repair model tier.** `LoopEngineConfig.repairModel` (the loop's budgets
  editor and the new-project defaults, "Repair model"; picker fed by the live
  model list, plus Default) is passed, for stage repairs and the regression
  stage's fault repairs (skill stages keep the server default), to `/kb/loop/agent-run` as `model`;
  empty means the app's default model. Each repair's timeout stays
  min(stage/agent timeout, remaining run budget).

For XCTest only the run-wide total counts — the `Executed … with M failures` line
right after `Test Suite 'All tests'` / `'Selected tests'` — added to the
swift-testing issue count when both frameworks ran. Output with per-suite lines but
no total (a crash) scores as unknown, never as a partial count.

The distinction between the two give-up reasons is diagnostic, and it is the whole
reason for scoring. A hash comparison cannot tell "three failures, then three
*different* failures" (thrashing — stop) from "three failures, then one failure"
(working — continue); both simply look like "the output changed".

The measured delta is also handed to the repair agent as `RepairEvidence`, which
turns a retry into an iteration: the agent is told its last change reduced the
count from 7 to 4, or that the count is unchanged and the change did not work.
Without that, the agent sees the same failure every round and has no way to know
its previous edit did nothing.

## Repairs cannot edit the verifier

The repair prompt asks the agent not to weaken tests. That instruction is
unenforceable on its own — the agent has write access to the whole tree, and for a
stubborn failure the cheapest way to make `swift test` exit 0 is to delete the
failing test. The loop would then observe exit 0 and report success, certifying a
regression as fixed.

`RepairScopeGuard` therefore snapshots the working tree around every repair and
every skill stage, and compares the **newly** dirty paths against a protected set:

1. **Tests** — the assertions that define "passing".
2. **Build and verify config** — `Makefile`, `Package.swift`, `package.json`,
   `pytest.ini`, `.githooks/`. The stage command resolves through these.
3. **The harness's own state** — `system/faults.csv`, `system/faults/`,
   `system/loop-runs/`, and the Loop's machine data `system/loop/` (the test
   ledger, `TEST-MAP.json`, `TEST-STRUCTURE.json`, the refactor graph snapshots).
   Editing the fault list makes a sweep pass directly; rewriting the ledger or
   the test map would change what "tested" and "regressed" mean. Before D6 the
   ledger and map sat in `llm-doc/loop/test/` and were protected only by the
   `**/test/**` glob; `system/loop/**` now protects them by name.
   That part of the set does not depend on git: a project whose `.gitignore`
   covers `system/` never lists those files in `git status`, so the guard
   snapshots their bytes before a repair and compares them after it, and a
   violation is undone by writing the pre-repair bytes back.

`LoopEngineConfig.extraProtectedGlobs` widens the set per project; it cannot
narrow the built-ins.

| Policy | Effect |
|---|---|
| `revert` (default) | Undo the offending paths, end the run as `blocked`. Exception: a **stage repair** (not a review repair, not a Factory loop) whose protected edits were all undone is retried instead, see below |
| `stop` | Leave the edits for inspection, end the run as `blocked` |
| `warn` | Log it and keep looping |
| `off` | Skip the check entirely (pre-guard behaviour) |

The load-bearing half is that **a stage which turns green only after a protected
edit is not a pass**. Under `stop` and `revert` (outside the retry above) the run
ends immediately and the stage is never re-verified, so the exit 0 the violation
bought is never observed.

**Repairs are told the protected paths are read-only.** Every repair message says
that test files, build and test configuration, CI and git-hook files, and the
Loop's own records are read-only: the agent fixes the source, and if a test itself
is wrong it says so in its reply instead of editing it.

**A protected edit by a repair is retried, not a halt** (`revert` only, stage
repairs outside Factory loops). The edit is undone exactly as above and logged
(`protected file(s) undone: …`), and that repair attempt counts as failed, spending
one of the stage's `maxRepairsPerStage` attempts. Nothing new is counted: the
iteration cap (`maxIterations`) still bounds the run as for any repair. The next
attempt's message says the file was undone and to fix the source instead. When the
budget is spent, the stage fails the normal way and its status reads
`repair budget exhausted; its last repair edited a protected file, which was undone: <paths>`.
The run is not `blocked`. The halt still applies when the undo itself fails, when
the edit is also out of the Loop's scope, in a Factory loop, and in a review repair.
Only the protected paths are undone: the repair's other allowed edits stay in place and the next iteration re-verifies them.

Two deliberate limits, both recorded rather than hidden:

- A file that was **already dirty before** the repair is not attributed to the
  agent merely for being dirty. Otherwise every run started from a tree with
  uncommitted test edits — the normal state while developing — would be blocked,
  and the guard would simply be switched off. The snapshot does record each dirty
  path's `git hash-object`, so a repair that edits such a file *again* (or
  restores it) is caught; under `revert` that file is left in place rather than
  checked out (which would discard the earlier edits), and the run still blocks.
  Rename sources count as dirty paths (a reverted source is restored with
  `git checkout HEAD --`), and the check also runs when the agent call throws.
  Only dirty paths that could produce a violation — protected, or outside a
  non-empty scope allowlist — are hashed, in one `git hash-object --stdin-paths`
  process; files over 1 MB are judged by membership alone. The attribution is
  by content, not by author: if the user edits such an already-dirty file
  while the repair runs, that edit is attributed to the repair.
- When git cannot report (not a working tree, git unavailable) the check is
  **`indeterminate`, never `clean`**, is logged as a warning, and the run
  continues. Refusing to loop at all in those projects would be a worse outcome
  than an unverified repair, which is what every run did before the guard existed.
  The guard's git probes are captured **uncapped** (their output is paths and
  hashes); if one were ever elided anyway, the check is **`unverifiable`** and
  fails **closed** — the run is blocked like a violation, because an incomplete
  path list could hide exactly the protected edit.
- **Hidden tracked files.** A tracked file marked assume-unchanged or
  skip-worktree is invisible to `git status`, so its local content can differ
  from HEAD with no trace. The snapshot hashes such files (when they could
  violate); an unlisted write to one is restored from HEAD only if its pre-edit
  content equalled HEAD's blob — otherwise it is left in place and the run
  blocks (fail closed).
- **Late writes.** A client abort does not stop the server-side agent instantly,
  so after a cancelled or thrown agent call the scope check runs once more
  ~500 ms later and the two results are unioned.
- **Outside git — not guarded.** Edits under the project's `llm-doc/` extra
  root (the split layout, where it sits outside the git root) are outside git:
  they are never checked or reverted by this guard, and they persist when a
  worktree run is discarded.
- **Repo registration.** The Loop (and the Auto Task regression sweep's repair
  guard) register the run's repo root with the server's allow-list before an
  agent call. A too-broad root (`/`, the home folder, `/Users`, …) is refused on
  both sides — the stage fails with "repo root … is too broad for a Loop agent".

## Regressions become faults

The Test loop's `ledger` stage compares the failing test ids of the run's Test
stage against the previous `ledger.json`. It is gated on the Test stage's real
exit status, so a run where the suite never executed cannot record a clean
ledger. It also sees a Test stage that fails: the runner hands the failing
output to the ledger before the stage repairs or gives up (the ledger's own
position after Test is never reached once Test fails), so the faults are
written even when no repair succeeds; a flaky pass on the immediate re-run
records nothing, and the ledger reads the nearest preceding blocking shell
stage, not just any shell stage. Each newly failing test becomes a `FaultReport` in `system/faults/`
tagged `test:<id>`, whose `verify` command runs that single test through
`VerifyCommandBuilder`: `swift test --filter` for XCTest, `--test-name-pattern
'^leaf$'` for `node --test`, a node id for pytest, `-t` for jest and `-run` for
`go test`. A `package.json` test script counts as `node --test` only when it is plain `node --test [path]`; any flags or globs make the root `npm`. Cargo, npm and make have no portable single-test form and fall back
to the suite command. The Mac Loop pre-approves only these natively built commands
in `VerifyApprovalStore`; the desktop host instead binds its native approval to
every fault `verify:` command it read from `system/faults` and every regression check in
`system/self-improvement/regressions/`, so a changed command is refused before it can run.
A regression check is one `.md` file the user adds in Settings → Self-improvement (frontmatter
`title` and `verify`, no `status`): the Regression stage runs it after the fixed faults on every sweep,
and a failed sweep never reopens it, so it stays active until the file is removed. Checks in a folder copied from
another project wait in the inbox; the memory viewer shows each one's command with Adopt and Dismiss. A
test that passes again marks its fault `fixed`. Two faults created in the same
second get a hash suffix so neither overwrites the other. The run journal
records them as `LoopStageAttempt.newFaults`, and the change in each map counter
as `testMapDelta`; the run summary note prints the net `untestedFunctions`
change and the new fault ids.

Two guards keep the writers inside their job. Test Write may only **create**
files under a detected test root (or test-named files anywhere for a root-level
Go package). Test Setup may modify only manifest-named files (Package.swift, package.json, pytest.ini, pyproject.toml, setup.cfg, go.mod, Cargo.toml) and create
only test files, `__init__.py` under a tests directory, `pytest.ini` and
`pyproject.toml`. A violation is reverted, files the user had already modified
before the run are left in place, and the stage fails.

## Structure is verified by the graph

The Refactoring loop checks its structural claims against the code graph rather
than against the model's description of them. `Refactor Graph` writes
`llm-doc/loop/refactor/GRAPH.md` with these counters: `filesOver500Count`,
`cycleCount` and `filesInCycles` (strongly connected components of files over
imports and calls together), `maxFanIn`, `avgLoc` and `totalLoc`, and, on
llm-ide, `boundaryWarnings` (from the repository's lint boundary rules; the Mac-era `feature-boundaries` script was removed).
`totalLoc` and `avgLoc` tolerate up to 2 % growth. The header
`# Code graph (<version>, <commit>, <date>)` carries the commit the planner
reads.

Each plan batch names the counter it is meant to move in an
`- Expect: <counter> <before> → <after>` line. The plan check requires `Files`,
`Expect` and `Tests` in every `### R<n>` section and rejects any other heading
that starts with `### R`. After the batch, `Refactor Graph Check` fails the
attempt when any structural counter regressed or when the batch's `Expect`
counter did not fall; it writes `GRAPH-DELTA.md` with the change in every
counter. A batch skipped in the run passes with nothing to verify.

Graph 1.1 adds `calls` (file-level call edges, `{from, to, symbol}`), `summary.totalCalls`
and `files[].role` to `graph.json`, so Swift files get dependency data. It is a
strict superset of 1.0, so 1.0 readers still read it.

A stage can refuse repair. `LoopStage.allowsRepair` defaults to true; when it is
false and a blocking shell stage fails, the run records the failure in the
ledger, skips the flake gate and the repair, and ends with the error "stage
<name> failed and does not allow repair". The failure reaches the ledger stage after it even past a verifying stage that did not run this iteration (`Test` sits between `Test Baseline` and `Test Ledger` in the Refactoring loop); only a verifying stage that ran this iteration blocks it. `Test Baseline` sets it to
false, so a suite that is already red stops the run before any code moves.

Run journal entries record the batch on each attempt (`LoopStageAttempt.batchId`)
and the counter change (`graphDelta`). The run summary prints `**Batch:** R<n>`
and a `| Counter | Δ |` table, or `**Graph:** not verified (no code graph in this build)`
when the build has no rescanner.

## The test step plan

A Test loop run in its own worktree does not hand the agent the whole repository. The Test Map stage (`testOp: "map"`) of the Test loop writes `llm-doc/loop/test/TEST-PLAN.md` by code, one step per untested source file:

```text
### T3 svc/billing/invoice.py (status: todo)
- Area: svc/billing
- Functions: total, tax, +2 more
- Test file: svc/tests/test_invoice.py
```

- **Statuses.** `todo`, `done`, `skipped` (with a `- Skipped: <reason>` line) and `blocked` (with a `- Blocked: <reason>` line). A regeneration keeps every ID and status, turns a todo step whose file is now tested into `done`, drops a todo step whose file is gone, and appends new untested files. A number is never reused.
- **Order.** Area by area (an area is the first two folder levels, and a folder with more than 40 source files is split into its sub-folders; areas with the most untested files, weighted by fan-in, come first; an area that has been started keeps its place), so one area is finished before the next starts. A file over 500 lines is listed under `## Refactor first` instead of becoming a step; test files and vendored folders are never steps.
- **Size.** Past about 250 lines the plan lists only the next 40 todo steps plus counts, and finished steps move to `TEST-PLAN-DONE.md`.
- **One step at a time.** The planning stages (structure, setup, structure check, map) run once. Then each todo step runs Test Write, Test, Test Ledger, Test Map Check and Test Prune as its own run, with a checkpoint of the worktree first. Test Write marks its own step `done` or `skipped`. A step gets no repair, since a repair agent could change source or build config until the suite is green, which a test-only loop must never do. It gets one fix round instead (two rounds in all, capped by the loop's iteration setting): Test Write cannot run tests, so a failing Test sends the output back to it, and it is told to fix only the test files it created for that step and not to take the next step. In a fix round a test writer may edit the test files it created for that same step (they count as its own, not as your uncommitted edits); a test from before the run or from another step is still never rewritten. Where a test fails because the code under test is broken, it keeps the test as a strict expected failure (`xfail(strict=True, reason="defect: …")`) and the run log records each such defect. A suite that was already red before any step gets no fix round. If the step's tests pass but its AI review asks for changes, the run of that step ends there (a review never starts a fix round that could turn passing tests red) and the step is kept and the review is counted as unresolved in the run summary; a passing test is not rolled back over a review note. A failed step is rolled back and marked `blocked`, and, unlike a refactor batch, the run goes on with the next step (three blocked in a row stop it). A step still `todo` after a passed run stops the run. A step whose run passed without marking it is written off as `skipped`, so it cannot stall later runs. Finished steps move to `TEST-PLAN-DONE.md` only at planning time, never while a step is in flight. Only the Test loop writes the plan: another loop's test map lists the candidates without touching it. A step the agent skipped without changing any file does not run its checks (the suite, the map check, the prune report); a halt ends the run instead of moving on. A mark Test Write puts on any step other than its own is put back right after it runs.
- **Continues next run.** At most "Steps per run" steps run (`maxPassesPerRun`, default 3), also bounded by the time budget and cost ceiling. The plan lives in the worktree's state folder, so the next run continues where this one stopped. The plan files never reach the merge request. A "One item I name" run does not use the plan: it is one plain pass on the task you typed.
- **A suite that was already failing.** The suite runs once after planning. If it was already red, a step that then fails at Test is rolled back, left `todo`, and ends the run with that reason, instead of being blocked. When test files already exist (the plan's `testFiles` counter, or a done step when an older plan has none), a red suite stops the run before any step with the summary `the tests were already failing before any step, so none was run`, and no agent call is made; a repository with no test file yet still runs its first step. The suite is run once for this check with no retry, so a flaky suite can end a run with no step; run it again.

## The refactoring area roadmap

Pointed at a whole repository (or a folder with more than one area), the Refactor Plan stage divides the work in two levels. It keeps `llm-doc/loop/refactor/REFACTOR-AREAS.md` beside the plan, one heading per area:

```text
### A2 svc/billing (status: active)
- Files: 84
- Signals: 2 cycles, 3 files over 500 lines, top fan-in invoice.py (14)
```

- **Areas.** A top-level folder, split one level further when it holds more than about 150 source files; every source folder belongs to exactly one area, vendored and generated folders are left out. Areas are ordered by measured value: cycles, then oversized files, then fan-in and role mixing, then rule violations. IDs are stable and statuses survive every update. `### A` is used for nothing else.
- **One active area.** Exactly one area is `active`, and `REFACTOR.md` holds batches (`### R<n>`, each with `- Area:`) only for it, at most about 15 todo ones. A single file or single-area Input has no roadmap.
- **Next area.** When the active area has no todo batch left and a fresh look finds nothing worthwhile, the planner marks it `done` (with a `- Done:` reason), makes the next `todo` area `active` and writes its batches. When every area is done the plan starts with `All areas are done.` and has no todo batch.
- **Re-planning within a run.** Only for a plan divided into areas (its batches carry `- Area:` lines), and at most three times a run. When such a run has used up the plan's todo batches after applying or skipping at least one, the planning stages run once more (not the dependency Setup or any run-once stage), so the planner can open the next area, and the run continues into its batches. A re-plan that yields no todo batch ends the run with `plan complete: no todo batches left`; a failed re-plan keeps the applied batches. There is never a second re-plan without a batch in between, and none after `All areas are done.`
- **Steps per run (1–50).** The Refactoring loop (`refactorBatchesPerRun`, default 3) and the Test loop (`maxPassesPerRun`) take at most this many steps per run, across a re-plan. The time budget and cost ceiling still end a run early; the plan continues next run. Passes per run for other loops stays 1–10.
- **Checked by code.** The Refactor Plan Check stage reads `REFACTOR.md` and `REFACTOR-AREAS.md` (`checkRoadmap`, `refactor-areas.ts`) and fails with `The refactor plan breaks the area roadmap contract:` plus one line per problem (several active areas, a todo batch outside the active area, a batch with no `- Area:`, a done area with no `- Done:`, `All areas are done.` with a todo batch, several areas but no roadmap file); the stage is repairable, so the repair agent gets those lines. A plan with no `- Area:` line on any todo batch is not divided into areas and is not checked, so a single-file run after a whole-repository one still works; an Input narrowed to a folder does not require a roadmap.

## Four budgets

| Budget | Field | Terminal status |
|---|---|---|
| Iterations | `maxIterations` (1–3, default 3; a stored value outside that range is clamped) | `givenUp(maxIterations)` |
| Non-improving streak per stage | `consecutiveFailureStop` (3 for new loops and built-in templates; 2 in older configs) | `givenUp(noProgress)` / `givenUp(repeatedFailure)` / `givenUp(regressionStalled)` |
| Wall clock | `wallClockBudgetSeconds` (3600, `nil` = unlimited) | `givenUp(wallClockExceeded)` |
| Repairs per stage | `maxRepairsPerStage` (3) | `givenUp(repairBudgetExhausted)` |

`maxIterations` alone is not a time budget: three iterations of a ten-minute suite
plus their LLM repairs can take most of an hour, and on an unattended Controller run
nobody is watching. The wall clock is checked between iterations — "stop starting new work",
not a hard kill of a running stage; that is the per-stage timeout's job. A run
always gets one complete pass, so a budget too small to finish startup produces a
fast failure rather than a confusing no-op.

## Self-improvement

A loop learns from how it is used, but only a person changes it. The core records
signals, a periodic review turns them into evidence-backed proposals, and the
Improvements panel on the Loop page lets the user accept, reject or undo each one.
Data lives in the core database (migration `0078_loop_improve.sql`,
`extension/kb/loop-improve.mjs`), per user, and is reached through
`POST /kb/loop/improve/{signal,state,proposals,decide}` (API 150).

### Signals

Signals are recorded fail-open, like the journal: a failed post is ignored and never
blocks a run or an edit. The kinds are `run_finished`, `loop_edited`, `sent_back`,
`human_review`, `output_edited` and `improvement_outcome`. `loop_edited`, `sent_back`,
`human_review` and `output_edited` are user signals. `awaiting_review` counts as a
passed run. Only terminal runs count.

### Review

A review runs every N finished runs of a loop (`reviewEveryRuns`, default 5) or on
**Review now**. It goes through `POST /kb/loop/agent-run` with `readOnly: true`
(Read, Glob and Grep only), so it cannot write. All loop, history, stats and signal
text is fenced as data, never instructions. A proposal needs evidence: the pattern
in at least 2 runs, or at least 1 user signal (an `improvement_outcome` may be cited
alongside other evidence but never counts on its own). Proposals that miss this are dropped.

### What may change

`validateChange` in `ui/screens/loop/native/improve/change.ts` is deny-by-default and
runs when proposals are parsed and again on apply. Allowed:

- the stage prompt addendum (`promptAddendum`, shown as "Accepted lessons", at most
  2000 characters; the stage's own prompt is never rewritten; refused on the gate skills, and never added to a step review: a lesson guides doing a step, not judging it). Lessons are stored in `system/self-improvement/lessons.json` (one entry per loop and stage, with the shared `defaultKey`s so another repo can match the step), never in `loop.json`: `store.ts` puts them on the stages on load, takes them out on save, and moves any left in an older `loop.json` on the first load. A hand-typed lesson gets the same cleaning and 2000-character cap. A corrupt lessons file is reported and never overwritten;
- stage fields `timeoutSeconds`, `runOnce`, `reviewAfter`, `enabled` (`runOnce` only on a regular, unpinned skill step: it makes the runner skip the step after the first pass, so on a check or gate it would weaken verification);
- moving a stage;
- config `maxIterations`, `maxRepairsPerStage`, `stageDelaySeconds`,
  `refactorBatchesPerRun`, `maxCostUsd`, `wallClockBudgetSeconds`, each in a fixed range.

The loop cannot weaken its own checks: only an advisory step can be turned off,
`runOnce` and `reviewAfter` can only be turned on, `maxCostUsd` cannot be raised,
and the Factory intake and review skills never move and nothing moves past them.
A Factory loop accepts only the addendum plus `maxRepairsPerStage` and
`stageDelaySeconds`; the Factory template owns the rest.

### Apply, undo and sharing

Apply re-checks the change against the current loop (the loop may have been edited
since the review) and is refused while any run is starting or running. Undo uses a
revert mode that inverts the applied change. A proposal has scope project or general.

Every apply, adopt and undo is recorded in `system/self-improvement/changes.jsonl`
(`improve/changes-log.ts`): one JSON line with the change, its rationale, at most five
redacted evidence excerpts, the scope and the exact decide call, written after the loop
file and before the DB. When the panel loads, a decision the log has but the DB missed
(the app quit, the core was down) is sent again, and each before/after verdict is added
as an `outcome` line, so the log alone is the shareable record of what the Loop learned.
Once its line is written, the decide call carries `logged: true` and the DB row keeps no
text (change, rationale, evidence): only status, scope, origin, baseline and outcome.
`/kb/loop/improve/state` and the cross-project offers read the text back from each
project's log (folder from the project registry); a row whose line is gone is not shown
or offered. An adopt names its new row (`newId`) so its line and row share one id. A
failed log write keeps the DB copy.
Sharing is by stage `defaultKey` for stage-level changes, even inside custom loops,
and by the loop template key for loop-level changes.

### Outcome

After 5 more runs the change is compared with a baseline of up to 10 runs before it.
Fewer than 3 runs on either side is reported as not enough data. A "worse" result
is recorded as an `improvement_outcome` signal and shown in the history the next review reads, but
the review is never asked for an inverse. In the Improvements panel the accepted change is highlighted
with "This change made runs worse. Undo it?" beside its **Undo** button; the person decides.

## Every run is journalled

`LoopEngineRunner`'s live log is in-memory and dies with the app process. The
journal is what survives, written beneath the project root that already holds the
fault reports:

```text
system/loop-runs/index-2026-08.jsonl # one LoopRunIndexEntry per line, append-only, one file per month
system/loop-runs/2026-08/<runId>.json # the full LoopRunRecord
```

A record carries the trigger (`manual` / `chat` / `autoTask`), a snapshot of the
config the run actually executed under, and per-iteration per-stage attempts:
duration, exit code, output tail, output hash, score, whether a repair ran, what
it changed, and the scope verdict. The config snapshot matters because the stage
list and its budgets are user-editable — "why did this give up at three
iterations" is unanswerable against today's config.

Two invariants make it trustworthy:

- **Journalling is fail-open.** A write failure is logged and ignored. Telemetry
  observes the work; it never gates it. A full disk is not a reason to refuse to
  fix a failing test.
- **Every exit from `run` journals.** A run rejected at preflight for a missing
  approval still writes a record, so "the run started and did nothing" is
  distinguishable from "the run never started".

The index is append-only JSONL rather than a rewritten array so a crash mid-append
costs one unparseable line — skipped on read — instead of the whole history. The
index rotates monthly (`index-YYYY-MM.jsonl`); an older single `index.jsonl` is still
read, as the oldest entries, and recent runs are found by reading each file from
its end rather than whole.

### Crash-safe event log

The final record is only written when a run ends, so a run also appends its
events (`started`, iteration and stage started/finished, repair requested/replied,
`verdict`) to a per-run JSONL as they happen, flushed per event and written off the
main actor. The log lives **outside the project**, at
`<Application Support>/llm-ide/loop-events/<hash of the project root path>/<runId>.jsonl`:
`system/loop-runs/**` is a protected path for the repair scope guard, so a log
appended to there during a repair would read as the repair editing the harness's
own state. When the final record is written the log is deleted.

At the next launch (once per project, off the main thread) and before the first run,
a log with a `started` event but no final record becomes an `aborted` record
("app quit or crashed") rebuilt from the stage results it had logged; a log whose
record exists but whose index line is missing gets that line appended first.

Limitation: the log folder is keyed by the project root's path. Moving or renaming
the project folder orphans any unreconciled log of an interrupted run — it is never
read for the new path (the run's record is not recovered), and the orphan stays in
Application Support until removed by hand.

### Run lanes and timeouts

Loop runs execute on their own lane in the Auto Task service, separate from the
other Auto Tasks: a running loop does not block them and they do not block it, while
two loop sweeps never overlap and runs on one git root still queue (`LoopRunQueue`).
Each lane has its own Stop. The Loop page also shows a lane run of the loop it is
open on — "Running (started from phone)" in the live
header — routes its Stop to the lane, and disables Run until that run ends
(`LoopRunService.laneRuns`, fed by `LoopRunnerProvider`). A stage with no `timeoutSeconds` inherits the app
defaults (Settings → Loop defaults: 30 min shell, 20 min agent; 0 = no
limit), every shell stage, agent call and regression-sweep verify is clamped to the
run's remaining wall-clock budget, and once the budget is used up no repair starts.
At run start, leftover loop worktrees no live run owns are pruned (clean ones whose
commits are already in the main checkout; dirty or divergent ones are kept and
logged).

## Output

The journal is machine-shaped. Everything a run produces is also *findable*, which
is what the Output section is for — each row is a real path with a Reveal link,
and a path nothing has written yet says "not yet" rather than pretending:

| Output | Where |
|---|---|
| Run journal | `system/loop-runs/` — always written |
| Fault state | `system/faults.csv` — refreshed by the Regression stage |
| Working tree | the git root — repair edits land here, review with git before committing |
| Run log | live, panel 3 |
| Summary note | `llm-doc/loop/<yyyy>/<MM>/` — opt-in |

The **summary note** (`LoopRunSummaryWriter`, off by default) is the journal's
human-readable counterpart: a markdown note carrying the outcome, the pipeline,
a per-stage table with failing counts and durations, the files the run changed,
and any protected-path violations called out as violations rather than folded into
"a repair ran". It goes through the same `NoteService` the Source Connectors use,
under its own `loop` note type, so a run lands in the Library — searchable and
filterable by outcome tag alongside meeting and email notes — instead of as a file
you have to know to go looking for. It shares the journal's fail-open contract.

## Finding it in the UI

The Loop is a top-bar section, and its button can be hidden like any other tool
section via **Settings → Menu Bar**. Hiding removes the *button*, not the page —
`.openSection` sets the section directly without consulting the hidden set, so
every other route still works:

- **Settings → Loop → Open Loop** (the deliberate way back in)
- the menu-bar dropdown's open-fault and last-regression rows
- the Code Assistant chat's loop command

Library, Duet and Settings remain non-hideable: Library is the fallback landing
every redirect assumes exists, Settings is the only way back once everything else
is hidden, and Duet is already gated on its enabled tabs. If Loop is set as the Home
landing and then hidden, `resolveHome` falls back to Library.

## Triggers

Both construct their own `LoopEngineRunner` and share one `LoopEngineConfig`
per project (keyed by the stable `Project.id`):

| Trigger | Entry point |
|---|---|
| `manual` | `LoopEngineView` Run button |
| `autoTask` | `AutoCodeUpdateService+PipelineTasks` (cron) |

`LoopRunTrigger` also has a `chat` case, which nothing writes any more: the Code
Assistant chat header carried a Run Loop button until it was removed. The case
stays so journal records written by earlier builds still decode.

A process-wide lock keyed on the symlink-resolved git root rejects a second run
against the same working tree, whichever trigger starts it.

## What is deliberately not built

- **Held-out regression split.** Accepting a fix only at zero regression on a
  held-out set would be stronger than today's single fault list, but it changes
  the `faults.csv` format the in-app Regression view and the release checklist
  both read.
- **Automatic application of improvements.** Self-improvement proposes; a person
  always accepts. There is no auto-apply mode, and a "worse" outcome only highlights
  the change with an Undo button, never an automatic revert.

## See also

- [Engineering invariants](invariants.md) — the do-not-regress list, including the
  three Loop Engineering entries.
