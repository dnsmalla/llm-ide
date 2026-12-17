---
title: "Configure Auto Tasks"
applies_to: desktop
---

# Configure Auto Tasks

Auto Tasks runs reviews, regression checks, issue and plan updates and your own prompts on the open project, by hand or on a cron schedule. This page covers the **Auto Tasks** screen. The task list is generated from `schema/tasks/registry.json`.

## Prerequisites

- **A linked repository.** Every task except **Source Update** needs an active GitHub or GitLab project with a local clone and a matching token. Without one the screen shows "No linked repository detected" and an **Open Settings** link.
- **An open project** to choose folders, skills and custom tasks.

## Setup

### Step 1: Save a repository token

In the desktop app open **Settings → Repositories**, then the **GitLab** or **GitHub** tab, enter the **Access Token** and click **Save token** (for a self-hosted GitLab set **Instance URL** first). Under **Repositories** click **Add repository**. Token scopes and the primary provider are in [Configure GitHub & GitLab](configure-github-gitlab.md).

### Step 2: Turn Auto Tasks on

Open the **Auto Tasks** screen. The switch at the top of the left list reads **Enabled** or **Disabled** and is the master switch: while it is off nothing runs on a schedule and **Run all** is refused.

### Step 3: Choose tasks

The left list groups tasks (Review, Maintenance, Pipeline, Automation, Factory, Loop). Tick a task to enable it; **Show only enabled** filters the list. A task marked **Unavailable** cannot run in this app (hover for the reason). Examples: Review Code, Review Doc, Review Conflicts, Regression, Update Plan Status, Source Update, Implement Issues, Review & Merge, Sources → Issue, Plan → Issues.

### Step 4: Run and schedule

- **Run now** (top right) runs the selected task once and becomes a stop button while it runs. **Run all** (bottom of the left list) runs every enabled task top to bottom.
- **Schedule** opens a dialog with **Run on schedule** and a **Cron expression** (for example `0 * * * *`). Schedules run only while the app is open; missed runs are not backfilled. Only some tasks are schedulable.
- The line under the task title says whether it will run (for example "Task disabled" or "Auto Tasks paused: master switch off").
- Only one Auto Task runs at a time; a second request is told to wait.

The right side shows the selected task's cards: **Settings**, **Template**, **Effective prompt** and the live **Log** (**Clear** empties it). **Recent runs** is in the left list.

### Custom tasks

Under **Custom Tasks** click **Add**. The editor has **Name**, **Mode** (Review is read-only; Implement can write), **Schedule** (empty means manual only) and **Prompt**.

## Per-Task Settings

Settings and Template appear only for tasks that run a prompt. Tasks that run a fixed pipeline show a **Runner** card instead.

### Input and output paths

| Field | Meaning |
|:--|:--|
| **Input path** | The folder the task should read. Empty means the whole project. |
| **Output path** | The folder the task should write into. Empty leaves the choice to the task. |

Both are chosen from the project's Library folders (`source/`, `code/`,
`data/`, `llm-doc/` and their subfolders) via **Choose…**, or typed by hand —
useful for an output folder that does not exist yet. They are stored relative
to the project, so moving the project on disk does not break them, and a path
that points outside the project is rejected.

Prompt-based tasks run in a temporary `git worktree` of the current commit, not
in your checkout, so your uncommitted work is never swept into a commit or
reverted. Review tasks are read-only by design: the worktree is discarded after
the run and their findings go to the log. For those tasks the output path is
passed as the *intended destination* — the run describes what it would write
there rather than creating files that would vanish seconds later. Only a custom
task in **Implement** mode actually writes: it commits on its own `fix/custom-*`
branch inside the worktree, and your checkout stays on its current branch.

The worktree is a fresh checkout of the current commit: it has no untracked or
ignored files (build products, `.env`, local settings), and submodules are
initialised best-effort. A task that depends on such files sees them missing;
commit what the task needs, or reference it from outside the repository.

Settings are per project. The same task in two projects keeps two independent
sets of paths, skills, and template choices.

### Skill

Picks an agent skill from the open project's `.claude/skills/` — the same
central kit `install-skills.sh` installs. The prompt is then prefixed with
`Use the <name> skill:`, which is how the AI CLI invokes a skill. If the list is
empty, the project has no skills installed yet; rebuild the project or see
[Install central skills](install-central-skills.md).

### Templates

A template is a reusable prompt: what the task should actually do. Saved templates are kept in the app's local
browser storage on this computer (not as files in the project), so they are not shared between computers.

The **Template** card has a **Built-in prompt / Custom prompt** picker, a **Saved templates…** picker, a **Prompt**
text box, **Save prompt template** (names the current prompt and saves it), **Delete template** and **Restore Default**.

#### Placeholders

| Placeholder | Replaced with |
|:--|:--|
| `{{INPUT_PATH}}` | The absolute input path |
| `{{OUTPUT_PATH}}` | The absolute output path |
| `{{PROJECT_ROOT}}` | The project's absolute root |

A path referenced through a placeholder is not repeated in the prompt's header
block; a path that is configured but never referenced is announced there, so it
still reaches the model.

### Effective prompt

Expanding this card shows exactly what the task will send to the CLI — the
selected template with the skill directive and resolved paths applied. It is
composed by the same code the runner uses, so it cannot drift from the real
thing.

### From the iPhone

The companion app mirrors this surface. On the **Auto Tasks** screen, tap the
slider icon on any task row to set its paths, skill, and template, and to
create, edit, rename, or delete templates. The desktop app remains the executor and the
source of truth: every change is a request, and the desktop app's reply is what the
phone displays.

## Troubleshooting

### "No linked repository detected"

1. Go to **Settings → Repositories**, then the **GitHub** or **GitLab** tab.
2. Save the token and add the repository.
3. Clone it (**Clone repository** on its row) and make sure the clone folder exists.
4. Return to **Auto Tasks** and try **Run now**.

### A scheduled task did not run

1. LLM-IDE must be open; schedules do not run while it is closed.
2. The master switch must read **Enabled**, the task must be ticked, and **Run on schedule** must be on in its Schedule dialog.
3. Check the line under the task title and the **Log** card.

### "Another Auto Task is running"

Wait for the running task to finish, or stop it with the stop button.

## Integration with External Services

Token scopes for GitHub and GitLab are in [Configure GitHub & GitLab](configure-github-gitlab.md). Linear and Backlog tokens are saved in Settings; see [Connectors](../spec/connector-catalog.md).

## Next Steps

- [Configure GitHub & GitLab](./configure-github-gitlab.md)
- [Error codes](../reference/error-codes.md)
