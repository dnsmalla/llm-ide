---
title: Edit the Factory process
applies_to: desktop
---

# Edit the Factory process

## Goal

Change the steps a Factory run goes through for one project, without the risk of a typo silently changing what runs.

## Where the process lives

Each project keeps its Factory process in `system/factory-template.json`, next to `system/loop.json`. Open it in the
desktop app under **Factory → Process**. A project that has none gets it written from its current Factory loop the
first time the Factory runs or the Process tab opens.

The template is the source of truth. At the start of every Factory run its steps replace the Factory loop's steps in
`system/loop.json`, so edits made to the Factory loop on the Loop page are replaced at the next run.

## The default process

A new project, or one whose Factory loop was never edited, starts with:

Set up → Plan → Implement → Structure verify → Verify → Test gaps → Doc review → Review → Review gate

- **Structure verify** checks the code without running it: `npm run lint` when `package.json` has a lint script, else
  `npx tsc --noEmit` when there is a `tsconfig.json`, else `ruff check .` when Ruff is configured. It blocks the run.
  When nothing is detected it stays off; give it a `command` (or keep `"auto"` and add a lint script) to turn it on.
  When the project already fails it before the run, its findings are counted and left alone: nothing is auto-fixed or handed to
  the agent, and the step fails only on a finding the run adds. The run card says how many old findings there are.
- **Test gaps** adds tests for behaviour the run changed and has none; **Doc review** updates the documentation of that
  behaviour. Both are advisory: a failure is reported and the MR still opens.
- Implement and Test gaps (`skills/test-gap-writer`) may write test files; every other step that writes a test or
  build-config file is reverted and stops the run. CI and hook files are protected for every step. Custom skill steps
  never write under `.factory/`.
- There is no Intake step: the issue is expected to be prepared already, and the person reviews at the MR. **Run
  intake** on a card says so instead of running.

### Add Intake back

Put these two steps first (before `plan`):

```json
{ "role": "intake" },
{ "role": "intakeGate" },
```

Intake then writes `.factory/READINESS.md`, and the Intake gate stops a run that is not ready for a decision.

## Format

```json
{
  "version": 1,
  "budget": { "maxIterations": 3, "maxCostUsd": 10, "wallClockMinutes": 120 },
  "stages": [
    { "role": "setup", "command": "npm ci" },
    { "role": "plan" },
    { "role": "implement", "prompt": "Keep the change small and add a test." },
    { "role": "custom", "name": "Structure verify", "kind": "shellCommand", "command": "auto" },
    { "role": "verify", "command": "auto" },
    { "role": "custom", "name": "Test gaps", "kind": "skill", "skill": "test-gap-writer", "input": ".factory/PLAN.md", "output": ".", "severity": "advisory" },
    { "role": "review" },
    { "role": "reviewGate" }
  ]
}
```

| Role | What it is | You can change |
|------|------------|----------------|
| `setup` | Installs dependencies once per run | `command`, `name`, `enabled`, `severity`, `timeoutMinutes` |
| `intake`, `plan` | The Factory's own skill steps | `prompt`, `name`, `enabled`, `severity`, `timeoutMinutes` |
| `implement`, `review` | The Factory's own skill steps | `prompt`, `name`, `timeoutMinutes` |
| `intakeGate` | Reads the verdict Intake wrote | `name`, `enabled`, `severity`, `timeoutMinutes` |
| `verify`, `reviewGate` | Run the tests (`"auto"` = the detected test command) / read Review's verdict | `name`, `timeoutMinutes`; verify also `command` |
| `custom` | Your own step; see below | `name`, `enabled`, `severity`, `timeoutMinutes` and the fields of its kind |

A `custom` step has a `kind`:

- `shellCommand` runs `command`; `"auto"` means the detected structure check (lint, TypeScript or Ruff), and the step
  stays off while none is detected.
- `skill` runs `skill` (`doc-writer` or `skills/doc-writer`) with an optional `prompt`. Set `input` to the file or
  folder the skill reads (for example `".factory/PLAN.md"`, or `"."` for the whole repository) and, optionally, `output`
  to what it writes. Both are repository-relative paths without `..`. An `output` under `.factory/` is deleted before
  the step runs, and the step fails if the skill does not write it again; the Factory's own files (`TASK.md`,
  `PLAN.md`, `READINESS.md`, `REVIEW.md`, `STEP-REVIEWS.md`, `HUMAN-REVIEW.md` and `reviews/`) cannot be an `output`.
  For a Factory loop these paths are edited here only: the Loop screen shows them read-only.
- `artifactCheck` passes when the file `verdictPath` (under `.factory/`, for example `.factory/LINT.md`) contains the
  line `verdictLine`, for example `Verdict: clean`. An earlier step writes that file. `.factory/READINESS.md` and
  `.factory/REVIEW.md` belong to the Factory's own gates.

`severity` is `blocking` (the default: a failure stops the run) or `advisory` (a failure is reported, the run goes on).

The built-in steps keep their fixed skill, verdict file and repair rules, so the Factory always recognises them.

A built-in step without `prompt` follows the built-in prompt, including its later updates. Once you set `prompt`, the
step keeps your text and no longer gets those updates; delete the `prompt` key to follow the default again.

## Step reviews and the final review

Two switches control reviews. Both live in `system/factory-template.json`: the Board header toggle writes `reviewMode`,
and the Process tab edits `reviewAfter`. The Loop screen does not offer either for a Factory loop, because every Board run
rebuilds the loop from this file and would drop a value set there.

```json
{
  "version": 1,
  "reviewMode": "human",
  "stages": [
    { "role": "implement", "reviewAfter": true },
    { "role": "verify", "command": "auto" },
    { "role": "custom", "name": "Doc review", "kind": "skill", "skill": "doc-writer", "reviewAfter": true },
    { "role": "review" },
    { "role": "reviewGate" }
  ]
}
```

- `reviewAfter` (on a step) turns the AI review of that step's changes on or off. It is allowed on `intake`, `plan`,
  `implement` and on custom skill steps. Leave it out to use the default for the skill.
- `reviewMode` (top level) is `"auto"` (the default, key absent) or `"human"`. In **auto** the AI reviews and the run
  ships. In **human** the run ends on **Awaiting your review**.

Verify is the tests, then the AI review of the code step's changes. If it fails, the findings are added to
`.factory/PLAN.md` and the code step runs again, for up to 3 rounds (a lower iteration setting lowers it; any code-writing loop, not only the
Factory). The same failure twice in a row stops the run early. After the last round, or on a cost or time limit, the run stops
with a warning and no MR is opened: a failed run no longer opens a labelled draft (tests, Review gate, `check` mode,
cost/time). Only a passed run ships (auto) or waits for you (human). Auto mode needs no clicks until that final warning.

Default for `reviewAfter` when the key is absent:

| Step | Reviewed by default |
|------|---------------------|
| Skill that may write code (`implement`, `test-gap-writer`, `test-structure-setup`, `refactor-apply`, `refactor-conform`, and any unknown skill) | yes |
| Skill that only reads or plans (`factory-intake`, `writing-plans`, `factory-review`, `plan-director`, `plan-structure-index`, `doc-structure-index`, `refactor-planner`, `doc-writer`, `step-review`) | no |
| Shell command and verdict check steps | no |

Each step review writes its verdict to `.factory/reviews/<step id>.md`. Findings the repair loop could not resolve are
collected in `.factory/STEP-REVIEWS.md`. A run without a git worktree cannot diff a step, so it always records its step
reviews as skipped.

In human mode, **Approve** lets the run ship. **Request changes** takes your note, writes it to
`.factory/HUMAN-REVIEW.md` and re-runs from Implement. A run that is waiting for your review survives quitting the app
and is never resumed automatically; open it and decide. Interrupted runs, by contrast, resume once on their own.

Auto-resume applies only when all of these hold: the run was interrupted by an app quit, the app is in Local mode with
the core it spawned itself, the loop is not manual-only, the card was not discarded, the run id has not been resumed
before (at most once per run id), and the run is not awaiting review. When it cannot be sure (for example the state
is unreadable), it starts nothing.

These safety gates stay human, whatever the review settings are:

- the native shell-command approval the app shows before a run starts;
- the Ship secret-scan override;
- the block on auto-shipping changes to CI or hook files;
- Intake "needs decision" (a run stops there until you decide).

The **Final review: Auto / Human** control in the Factory board header edits `reviewMode` for you: Human adds the key,
Auto removes it, and every other key stays as it was.

## Rules

- `implement`, `verify`, `review` and `reviewGate` are required, appear once each, in that order, and cannot be turned
  off or made `advisory`. `reviewGate` is the last step.
- `setup`, `intake`, `intakeGate` and `plan` appear at most once; `intakeGate` needs `intake` before it.
- Step names are unique. A step without `name` uses the built-in name.
- A custom `skill` step cannot sit between `review` and `reviewGate`: the gate reads Review's report, and an agent step
  in between could change it. A shell or verdict check there is fine.
- Unknown keys are errors. Budgets: `maxIterations` 1–3, `maxCostUsd` 0–1000 (0 = no limit), `wallClockMinutes`
  1–1440; `timeoutMinutes` 1–240.

The full format is `schema/factory/template.v1.schema.json`; the app's validator is authoritative.

## First run after the switch

The first Factory run in a project without the file writes it from the project's current Factory loop. When a setting
of that loop cannot be written in the template, for example a step of another kind or an advisory Review, the file is
written anyway and that run stops, listing each step and why. Review the file under **Factory → Process**, then run
again; the next run uses the file.

## Which steps a re-run uses

A full run, and a restart after a rejected MR, run every step. **Send back** runs Implement, Verify, Review and the
Review gate; **Continue** (on an interrupted card) runs Verify, Review and the Review gate. Both also keep your blocking custom checks
(shell and verdict steps such as Structure verify) and skip custom skill steps such as Test gaps and Doc review.

## Errors

The Process tab checks the file as you type. Each problem shows its line, for example
`Line 12 stages[4].role unknown role "implemnt"`, and clicking it moves the cursor there. **Save** stays disabled until
there are no problems.

A file edited outside the app is checked again when a run starts. A file with problems stops the run before anything
happens, and the card says which lines to fix.

## Reset to default

**Reset to default…** shows what would change (lines marked − go, + come in) and then puts the default process in the
editor. Nothing is written until you press **Save**.
