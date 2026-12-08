# Master Controller: design

Status: draft for owner approval, 2026-12-08. Remove this file when the work is merged and pushed.

## Intent

The owner wants one controller above Chat, Loop, Factory and Auto Tasks. The owner gives it a goal once. It then
plans the work, runs it, and sets the app's own data, with no question to a person on the way. A person only
watches. (Owner, 2026-12-08: "one time auto and do all by agent, no human review ... interaction off, only view".)

The owner then made two things clearer (2026-12-08): "user only view and can not interrupt it until stopped from
this master controller", and the controller must reach the whole project life: "project setup in the github or
gitlab, project related plan, execution plan, loop plan, meeting, etc." Outside a controller run the app stays
exactly as it is today.

## What exists today

- Nothing sits above single runs. A chat turn, a Loop run, a Factory card and an Auto Task each run alone, and no
  one place lists all running work.
- The in-app agent cannot write app data. Its only writing tools post issues and keep a per-chat task list in
  memory (`extension/llm_agent/tools/registry.mjs`).
- A chat plan is not stored. It is the reply text, and its steps are in-memory session tasks
  (`extension/llm_agent/plan/plan-pipeline.mjs`).
- Loop and Factory are run by TypeScript in the desktop webview (`ui/screens/loop/native/run-manager.ts`,
  `runner.ts`, `loop-drivers.ts`). The core only runs one confined, non-interactive agent step
  (`POST /kb/loop/agent-run`, `extension/llm_agent/sdk/loop-agent.mjs`). The core cannot start a Loop: bus kind
  `loop.run` is marked unavailable (`extension/routes/bus/registry.json`).
- A Loop's shell commands need a host approval from a native dialog. The approval is bound to the exact command
  hash, and editing the commands in `system/loop.json` cancels it (`ui/screens/loop/native/approvals-host.ts`).
- Settings are written by many routes and host commands with uneven guards. Some are audited, some are not, and
  none has an undo.

## Goals

- One start, then no prompt: after the owner presses Start, the run never waits for a person.
- While a run is going the rest of the app is view-only. Only Stop on the Controller screen ends it. With no run
  going, nothing in the app behaves differently from today.
- The controller can start a Loop run, a Factory run and a registered Auto Task, and wait for each result.
- The controller can set a fixed list of app data (see "Data keys").
- Every plan, step result and data change is recorded and shown, with the value before and after.
- A finished run's data changes can be put back with one action.

## Parts and order

The controller is one core and several areas it must be able to drive. Each area is its own part, with its own
design and plan, built in this order. This document and its plan are Part 1.

| Part | Area | Exists today | What is missing |
|---|---|---|---|
| 1 | Core, view-only mode, Loop plan | Loops, schedules, Auto Tasks, the run manager | The controller itself, the lock, data keys for loops and schedules |
| 2 | Execution | The Factory builds one work item to "Ready to ship" or a draft merge request | Running a list of work items in order, and carrying each result to the next |
| 3 | Project plan and execution plan | The Plan Director loop writes a master plan; issues can be filed from meeting notes; the Gantt holds a schedule | Turning a goal into plan tasks, filing them as issues, and scheduling them, as controller steps |
| 4 | Meetings | The status meeting (four agents report, the result is filed in the Library) | Holding one at set points of a run and using its verdict to go on or stop |
| 5 | Project setup on GitHub or GitLab | Connecting a repository that already exists, registering the project folder | Anything that creates or configures a project on GitHub or GitLab |

Part 5 is last because it writes outside this computer with the owner's token.

## Non-goals (Part 1)

- No schedule and no start from the phone or the browser. A person starts a run on the desktop.
- Parts 2 to 5 above.
- No free-form agent step. Work is done by a Loop, the Factory or an Auto Task. A new kind of work is a new Loop.
- No replanning after a failure. A failed step ends the run.
- No push, merge request or merge by the controller itself. A run it starts ships or holds exactly as that loop's
  own settings already decide (today a finished run can open a draft merge request). The controller never presses
  Ship and never merges.
- No list of all running work across the app. The controller shows its own runs and links to the runs it started.

## Anti-goals

- The model must never hold a tool that writes app data.
- The controller must never be a way around an existing guard: command approvals, workspace trust, permission
  rules, usage limits, team roles, host proof.
- No second run manager and no second run log. The runs the controller starts are ordinary run-manager runs.

## Approaches

| | Approach | Trade-off |
|---|---|---|
| A | A controller in the desktop webview, beside the run manager | Chosen. It can call the run manager directly, and the runs it starts reuse the journal, logs, queue, Stop and budgets. It runs only while the app is open. |
| B | A new mode of the chat agent in the core, with new write tools | The core cannot start a Loop today. In-process writes would skip the HTTP guards (role, rate limit, host proof, audit). |
| C | A separate subsystem with its own table, runner and screen | It copies the run manager, against the one-copy rule in `docs/explanation/invariants.md`. |

The owner left the choice to the author ("if you want"). A is chosen for one reason above the others: with A the
model only writes a plan, and fixed code applies it through the same routes and host commands the screens use
today. Taking the person out does not take any existing check out.

## Design

### Run life cycle

1. **Start.** The owner types a goal and presses Start. One controller run at a time per app.
2. **Plan.** One read-only call to `POST /kb/loop/agent-run` with `readOnly` and `outputSchema`. The prompt holds
   the goal, the project's loops (id, name, whether their commands are approved), the registered tasks, each data
   key with its schema and current value, and the list of what is never allowed. The answer is a plan (JSON).
3. **Check.** Fixed code checks the whole plan before anything runs. A step with an unknown type, an unknown or
   forbidden data key, a value that fails the key's check, a loop that does not exist, or a loop whose commands are
   not approved makes the plan invalid. The planner gets one more try with the reasons. A plan that is still
   invalid ends the run as "refused", and nothing has been changed.
4. **Run.** Steps run in order, one at a time. The first failed step ends the run. Later steps are marked
   "not run".
5. **End.** The run record is written. The view shows the result.

Nothing in steps 2 to 5 opens a dialog or waits for an answer. Where a guard would ask a person, the step is
refused instead, which is the rule the Loop agent step already follows.

### Master control mode

While a controller run is going:

- Every section except Controller is view-only: it can be opened and read, and nothing in it can be pressed or
  typed into. The shell already has this state per section (`sectionInert` in `ui/screens/shell/gate.ts`, the
  `inert` attribute in `Shell.tsx`), used today while the core is down.
- The chat dock is read-only (`ChatDockSlot` already has `readOnly`).
- Nothing else starts work: the Auto Task schedule, the Loop schedule, the phone-queued Factory commands and the
  daily Self-Heal run all hold, through the "a run is busy" check each of them already has.
- The controller's own starts are not held.
- The mode ends when the run ends or when Stop is pressed on the Controller screen. Closing the app ends it too;
  the record then reads "interrupted".

A phone or a browser paired with the desktop is not locked in Part 1: the lock lives in the desktop window.

### Step types

| Type | What it does | Done when |
|---|---|---|
| `run` | Starts a Loop run (`loopId`, optional `task`, `inputPath`), a Factory run for a work item, or a registered Auto Task | The run it started ends. Success of that run is success of the step. |
| `data` | Sets one data key to one value | The writer returns and a read-back gives the new value. |

A started Loop or Factory run keeps its own rounds, loop-back, AI review and budgets.

- A Factory work item is free text (a title and a body the planner writes), or an issue the goal names by its id.
  The planner is not given the issue list.
- The review mode is a field of the Factory template and of each loop, not an option of a run. The controller does
  not change it. A loop or Factory template set to human review is refused by the plan check, because its run
  would wait for a person.
- The plan check asks the host for the loop's approval state and never opens the dialog. A loop that has a step
  needing its own approval is refused the same way.
- A `run` step the run manager refuses when it starts (the loop already has a run, the approval is no longer
  valid) is a failed step. There is no retry.

### Data keys

One table in code lists what the controller may set. Each entry has a check for the value, a reader (used for the
"before" value and the read-back), and a writer that calls the existing write path. First version:

| Key | Store | Existing writer |
|---|---|---|
| `loop.definition` | `system/loop.json` | `saveLoops` (`ui/screens/loop/native/store.ts`) |
| `loop.schedule` | The one Loop cron of the project | `ui/screens/loop/native/loop-schedule.ts` |
| `autotasks.config` | Auto Task on/off and time per project | `ui/screens/tasks/store.ts` |
| `routing.tiers` | Model per role | `POST /kb/routing-tiers` |
| `ui.prefs` | Only `language` and `bilingual` | `PUT /auth/me/prefs` |
| `desktop.prefs` | Only `theme`, `notifications`, `loop_defaults` | host command `set_prefs` |

`loop.definition` may add or change steps that have no shell command. A change that adds or edits a shell command
is refused, because it would cancel the command approval and need the native dialog.

A project has one cron, and each loop has a `runsOnSchedule` flag in its definition. "Run Regression every night"
is therefore two `data` steps: the cron (`loop.schedule`) and the flag (`loop.definition`). The plan check refuses
the flag on a loop the schedule pass skips (the Factory, and a loop that works on one item per run). The schedule
runs only while the app is open, as today.

Adding a key later is one table entry and its test.

### Never set by the controller

The check refuses these whatever the plan says. There is no setting that turns the refusal off.

- Secrets, API keys, tokens, provider connections.
- Login, account, password, team members, invites, project members.
- Workspace trust, tool permission rules, permission mode, bypass, the repo allow-list.
- Install, toggle, consent or hook trust of a plugin, MCP server, extension or LLM source.
- Remote access: the pairing listener, workspace write, remote shell, server mode, remote server.
- Usage limits and the run's own budgets.
- Feature toggles (they apply at the next core start, and the core is never restarted for one).
- Loop command approvals.
- Deleting user content: notes, chats, history, an account.

### What stands in for human review

- The plan check before anything runs.
- The allow-list of data keys and the never-set list.
- The AI review the Factory already has.
- A budget per run: a time limit and a cost limit, set by the owner before Start. The time limit cancels the run
  where it is, like Stop. The cost limit is checked between steps and counts the planner call plus every run the
  controller started that has finished; a run it started is still held by that run's own budget while it runs.
- Stop. The view has one control, Stop, which cancels the run and the run it started.
- The record of every change, and Revert.

### Record and Revert

A controller run is not a run of the run manager. It keeps its own live state, so it takes no place in the queue
and is not listed among the Factory and Loop runs, and Stop calls `cancelRun` on the run it started.

Its record is one file, `system/controller/runs/<id>.json`, written when the run starts and again after every
step. The Loop journal is not used for it: that journal is written once per run and read by the Loop and Factory
views, and a controller record must already be on disk when the app is closed in the middle of a run, so that the
changes made so far can still be seen and reverted. A record left at "running" with no live run is shown as
"interrupted". The record holds the goal, the plan, each step's status, the ids of the runs it started,
and each data change (key, value before, value after, time). No secret can appear, because no secret key can be
set.

Revert, on a finished run, writes the "before" values back in reverse order through the same writers. A key whose
current value is no longer the run's "after" value is skipped and reported, so Revert never overwrites a later
change by a person. For `loop.definition` this means: a file that changed after the run is left alone.

Revert puts back data only. It does not undo what a started run did to the code or to a worktree, and the view
says so beside the button.

### View

```text
Controller                                              [Stop]
Goal    Run the regression check every night and move reviews to the cheap model
Status  running · step 3 of 5 · 12 min · $0.84

Plan
 ✓ 1  data  loop.schedule      Regression: every day 02:00
 ✓ 2  data  routing.tiers      review: standard → cheap
 ▶ 3  run   Loop "Regression"  round 1 of 3          open run →
 ·  4  run   Auto Task review.code
 ·  5  data  desktop.prefs     notifications: on

Changes (2)                                    [Revert] (when finished)
 loop.schedule   (none) → 0 2 * * *
 routing.tiers   review: standard → cheap

Log ▸
```

Before a run there is one field (the goal), the two budget fields and Start. Past runs are listed below.

## Constraints

- One copy: reuse `run-manager.ts` and `ui/kit`. Host calls go through `invokeHost`.
- Loop and Factory writes must stay behind the run manager's project guard, as today.
- A controller run that waits for a run it started must not block the queue, also when concurrency is 1.
- Loop rounds stay within 1 to 3 (owner decision).
- The planner prompt is registered the way the Loop and Factory step prompts are: an entry in
  `schema/tasks/registry.json` that only carries the prompt (`backend: none`, not schedulable), with the text
  under `schema/tasks/prompts/`. The controller makes the `agent-run` call itself. A prompt change needs its
  revision bump.
- Logic lives in plain `.ts` modules with injected deps and `node --test` tests, like the Loop modules.
- It must work in every server mode in which Loop works (local and SSH).

## Phases

1. **Engine, no screen.** Plan schema and check, the data-key table with the six keys, the step runner with
   injected deps, the run record. Fully tested without the app.
2. **Planner, start, view and lock.** The registered planner task and prompt, the start entry, the Controller
   screen (view and Stop), the wiring in the shell, master control mode.
3. **Revert and finish.** Revert, budgets, refusal texts, a how-to page and an invariants entry, the SSH check.

Each phase is reviewed, then merged to local `main`.

## Left to the builder

- The exact plan JSON schema.
- Where the code sits (suggested: logic in `ui/screens/loop/native/controller/`, screen in
  `ui/screens/controller/`, added with the `where-to-add` skill).
- How a `run` step waits for its run (`subscribeLoopRunEvents` exists) and how it stays out of the queue count.
- Which fields of `loop.definition` keep a command approval valid (read `approvals-host.ts` and the host side).
- Which registered tasks a `run` step may start (the schedulable ones are the safe set).

## Author's calls, for the owner to check

These were not said by the owner. They are the author's choices.

1. The work is split into the five parts above, in that order. In Part 1 "system data" means the six keys;
   plans, issues, meetings and GitHub or GitLab setup come with their parts.
2. The controller never presses Ship and never merges. A run it starts may open its draft merge request when
   that loop is already set to do so.
3. A Loop the controller starts must have had its commands approved once before, on the Loop page. This is the one
   thing a person does outside Start.
4. Revert is kept, although the owner said "only view". Stop is on the Controller screen only, as the owner said.
7. In master control mode the other sections can still be opened and read. A paired phone or browser is not locked.
5. A failed step ends the run. There is no replanning.
6. The cost limit is checked between steps, not during a step.
