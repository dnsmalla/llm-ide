---
title: "Use the Controller"
applies_to: desktop
---

# Use the Controller

This page is for people who use the desktop app. It explains what the Controller does, how to start a run, and how to undo its changes.

## What the Controller is

The Controller is the Controller tab of the Task screen in the desktop app. You first talk the goal through with the AI, then press Start once. The app asks a model for a plan, checks the whole plan, and then runs it step by step. It asks you nothing on the way, except that an agent step can ask for approval (see below); that approval appears on the Controller screen, where you can allow it once or deny it but cannot save a rule.

The Controller works in local mode and in SSH server mode. It is not in the iPhone app, the web app or the Chrome extension. Only one run can go at a time.

## Before the first run

The Controller runs loops and Factory runs, so their commands must be approved first.

1. Open the Loop page for each loop the plan may run.
2. Approve its commands once. The Controller never approves commands for you.
3. A loop that is set to human review is refused. A run would wait for a person, and the Controller does not wait.

A step that uses a loop with no approval is refused before anything runs.

A project must be open before you start a run. A run does not start while another loop or Factory run is going, even one you started yourself. Wait until it ends, or stop it first.

## Talking the goal through

The Controller tab opens on a talk. Say what you want in plain words. The AI looks in the project, or on the web, asks the questions it needs with a recommended answer for each, and ends with a goal brief. The talk changes nothing: it runs in Assist Plan and saves no plan.

- Press **Use this goal** to put the brief in the goal box. You can still edit it there.
- Press **Skip talk** to go straight to the goal box when you already know the goal, or when the talk ends without a brief.

## Starting a run

1. Check or type your goal in the box. A goal can be up to 4000 characters; a longer goal is refused and nothing starts, so the end of your instructions is never cut. Press Enter to start. Press Shift+Enter for a new line.
2. Set the two limits before you press Start:
   - **Minutes:** from 1 to 1440. The default is 120.
   - **USD:** from 0.5 to 500. The default is 10.
3. Press Start.

The run stops at whichever limit comes first. The time limit stops the run where it is. The cost limit is checked between steps.

## What a run can do

A plan has at most 20 steps. The app checks every step before the first one runs. If a step is not allowed, the planner gets one more try with the reasons. If the plan is still not allowed, the run ends as "refused" and nothing has changed. A plan with no steps is not refused: the run ends as "Nothing to run".

Steps run in order, one at a time. When a step fails, the planner is asked once for a new plan that carries on from the steps so far. The new plan is checked whole, like the first one, before any of its steps runs; its steps are added after the old ones. The steps that had not started show "not run". If there is no usable new plan, the run ends as "failed" with the first failure. If a step of the new plan fails too, it ends as "failed" with that second failure. A new plan cannot change a loop that an earlier step of the run already changed.

When a run had an agent step and the steps that ran have all finished, one more model call checks whether the goal was reached. It judges from the project's files where it can read them, and otherwise from what the steps reported, so it is a second opinion and not proof that the goal was reached. It changes nothing. If it says the goal was not reached, that counts as a failure, and the planner gets the same one new plan. If the check cannot run, the run still passes, and its summary says the check did not run.

There are two kinds of step. An agent step counts as a run step.

- **Run steps** start work. A run step can start a loop of the project, with an optional task text or input folder. It can start a Factory run for a work item you describe. Issue runs are started from the Factory board, so a plan cannot start one. It can start an Auto Task that can be scheduled. It can merge a pull request or merge request that a Factory run of this project opened, but only as the **merge step** described below.
- **Agent steps** run one assistant turn in a new Chat, in Execute mode, with your switched-on skills and MCP servers. The turn is capped by what is left of the run's cost limit. The turn asks for approval as the Chat does; the approval appears under the step on the Controller screen, and the step waits for your answer. The run's time limit keeps running while it waits, and an approval left unanswered expires after 15 minutes. **Open chat** shows the chat, read-only, during the run. An agent step is also given the run's goal and the results of the steps before it, as data it never obeys. An agent step edits the project directly, and Revert does not undo it.
- **Setting steps** change one of the settings below (five can be set). Each setting has a key id, shown in code font below.

| Setting | Key | What it sets |
|---|---|---|
| Loop settings | `loop.definition` | An existing loop's name, goal, acceptance criteria and input folder. It can also add steps that have no shell command. |
| Auto Task settings | `autotasks.config` | One schedulable Auto Task's on or off switch, its cron line and its schedule switch. |
| Model routing | `routing.tiers` | Nothing: the check always refuses it. Model routing is changed in Settings. |
| Language | `ui.prefs` | The language and the bilingual preference. |
| Desktop preferences | `desktop.prefs` | The theme and the notification preferences. |

A setting step has more limits than the list above.

- `loop.definition` cannot add or change a shell command or a setup command.
- It cannot remove a step that is already there. It cannot change a step's kind, severity, on or off switch, repair switch or review switch.
- It cannot change the review mode, the budgets, the scope or the protected-path settings.
- It does not change the Factory loop. It does not change a loop that has a step from a newer version of the app.
- A plan may change a given loop only once.
- A plan cannot add or change a shell command, but it can add an agent step to a loop you already approved. That agent can edit files in the project that are not protected, and a command step that is already in the loop may then run what it wrote. Approve a loop for the controller only if you trust its command steps to run on changed files.
- A new loop is allowed only with default settings and no shell commands. This version does not make new loops reliably, because the planner does not see the list of step types.

## What it never sets

The Controller never sets these things, and there is no switch to turn that off.

- Secrets, API keys and tokens.
- Provider connections.
- Login, account and password.
- Team members, invites and project members.
- Workspace trust, tool permission rules, the permission mode, bypass and the repository allow-list.
- Installing, switching, consenting to or trusting a plugin, MCP server, extension or LLM source.
- Remote access: the pairing listener, workspace write, remote shell, server mode and the remote server.
- Usage limits and the limits of the run itself.
- Feature switches.
- Approvals of a loop's commands.
- Deleting notes, chats, history or an account.

The Controller itself never pushes or opens a merge request, and it never approves commands. A Factory run it starts ends the way a Factory run started from the Factory page ends: when it succeeds, its branch is pushed and a draft merge request is opened. A loop run does so only if that loop's own setting is on. The one thing it can merge is described next, and nothing else in the app merges.

## Merging a merge request

The Controller is the only part of the app that can merge a pull request (GitHub) or merge request (GitLab). The Factory never merges: you review the draft it opens, and you decide.

A merge is its own run. Put the merge request's address in the goal, for example `Merge https://github.com/acme/web/pull/12`. The plan then has one merge step. A merge step for an address your goal does not contain is refused, whatever the plan says. It is allowed only when all of these hold:

1. **Settings → Repositories → Merge MR / PR (Controller only)** is on for that provider. It is off by default, and a fresh install or an older saved setting leaves it off.
2. The address is a github.com pull request or a gitlab.com merge request, and the repository is on your Issues board. Self-hosted GitLab is not supported.
3. A Factory run of this project opened that merge request, and it is one of the project's newest 100 runs. The Controller does not merge one you opened by hand.
4. The merge request is open and **not a draft**. Review it on GitHub or GitLab, mark it ready for review, then run the merge. If it is still a draft, the step stops and says so; nothing waits for you.
5. **You approve it.** The step stops and shows the title, the branches, the commit, whether CI passed and the address, with **Merge** and **Don't merge** under the step. An answer left for 15 minutes counts as Don't merge. The run's time limit keeps running while it waits, and Stop works.

The merge is made for exactly the commit you saw. If someone pushes to the branch after you approve, the provider refuses and the step fails with "The MR changed after you approved it; run the merge again." The provider's own rules (required checks, required reviews, conflicts) still decide whether it can merge, and the step says when it cannot. The Controller never asks to delete the source branch (on GitLab the branch can still be deleted if the merge request itself is set to), and the provider's default merge method is used.

Don't merge, or an answer that expires, ends the run as stopped. The Controller does not ask the planner for another way to merge.

## While a run is going

The screen changes to master control mode.

- You can open and read the other screens. You cannot press anything in them.
- The chat, the terminal, switching project and signing out are off until the run ends.
- A scheduled Auto Task that comes due during the run is skipped. It does not run later.
- The daily Self-Heal run and commands queued from the phone wait until the run ends.
- Press **Stop** on the Controller screen to end the run. Stop also cancels the run the Controller started, and gives control back to you.

## The record and past runs

Each run writes one file in the project: `system/controller/runs/<id>.json`. The file holds:

- the goal and the plan,
- each step's status,
- the ids of the runs it started,
- every setting change, with the value before and after,
- a log.

The records are ordinary files in the project folder, so they are committed and shared with the project unless the project ignores that folder. They hold the goal, the plan and the changed setting values, but no secrets.

The file is rewritten after every step. If the app closes during a run, the record keeps what was done so far, and the run shows as "interrupted". The newest 200 records are kept.

The Controller screen shows the plan, the changes, the log and a list of past runs.

## Revert

On a run that has ended, press **Revert**. It puts back the settings the run changed, newest change first.

- If a value was changed again after the run, Revert leaves it alone and says so.
- Every value is checked again by the same rules before it is written back. The record is a file in the project, so something else could have changed it.
- Revert puts back settings only. It does not undo work a started run did on the code.
- A run cannot start while a Revert is going, and a Revert cannot start while a run is going.

## Known limits

- The Controller runs only while the desktop app is open. If you close the app, the run ends and its record shows "interrupted".
- A phone or a browser paired with the desktop is not locked during a run.
- The tray's capture action can still start a recording during a run.
- The cost limit counts the planner calls, the goal check, the loop and Factory runs the Controller started, and the cost of Auto Task and agent steps.
- A status-meeting step passes on whatever the meeting finds.
- Revert does not undo work a started run did on the code.
