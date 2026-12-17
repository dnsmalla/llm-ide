---
title: "Configure GitHub & GitLab"
applies_to: desktop, server
---

# Configure GitHub & GitLab

LLM-IDE supports both GitHub and GitLab. Each provider has its own access token, and both can be saved at once. When both are saved, one is chosen as the **primary provider**, which Issues, Gantt and code workflows use.

This guide explains how to save credentials, add repositories and choose the primary provider.

## Quick Start

### For GitHub Users

1. **Settings → Repositories**, then the **GitHub** tab
2. Paste your GitHub Personal Access Token (PAT) into **Access Token** and click **Save token**
3. Click **Check token** to confirm GitHub accepts it
4. Under **Repositories**, click **Add repository** and enter `acme/web-app` or the full URL
5. Click outside the URL field: LLM-IDE clones the repository into the project's `code/` folder and imports its open issues (this needs a project with a `code/` folder)
6. If you also use GitLab, tick **Set as primary provider** on the tab you want primary (the checkbox appears once both tokens are saved)

### For GitLab Users

1. **Settings → Repositories**, then the **GitLab** tab
2. For a self-hosted GitLab, set **Instance URL** first (the default is `https://gitlab.com`)
3. Paste your GitLab Personal Access Token into **Access Token** and click **Save token**
4. Click **Check token** to confirm GitLab accepts it
5. Under **Repositories**, click **Add repository** and enter `mygroup/subgroup/project` or the full URL
6. Click outside the URL field: LLM-IDE clones the repository into `code/` and imports its open issues. If you also use GitHub, tick **Set as primary provider** on the tab you want primary (shown once both tokens are saved)

## Two Providers, One Primary

Each provider has its own token, and both can be saved at once. When both are saved, the **Set as primary provider** checkbox chooses the primary provider. The checkbox is not shown while only one token is saved.

- Ticking **Set as primary provider** on one tab unticks it on the other.
- **Clear token** removes only that provider's token. The other provider and the saved repositories stay.

## GitHub Setup

### Get Your Token

#### Step 1: Create a Personal Access Token

1. Go to [github.com/settings/tokens](https://github.com/settings/tokens)
2. Click **Generate new token → Generate new token (classic)**
3. Name it: "LLM-IDE"
4. Set expiration: 90 days (rotate before expiry)

#### Step 2: Select Required Scopes

LLM-IDE needs these permissions:

- **`repo`** — Full control of private repositories
  - Needed for: read/write issues, comments, creating branches
- **`workflow`** — Read/write GitHub Actions workflows
  - Needed for: triggering CI/CD on auto-task fixes (optional)

Recommended scopes for most users:

```text
✓ repo (includes: repo:status, repo_deployment, public_repo)
✓ workflow
```

#### Step 3: Copy & Store

1. Click **Generate token**
2. **Copy immediately** — GitHub won't show it again
3. Paste into LLM-IDE **Settings → Repositories → GitHub → Access Token**
4. Click **Save token**
5. Click **Check token**

### Verify Your Configuration

After **Save token**, the GitHub tab shows **Connected · github.com**. **Check token** asks GitHub whether the token works and names the account it belongs to. Repository clones go to `code/<repo>` in the project.

**If Check token fails:**

| Error | Fix |
|-------|-----|
| "Invalid token" | Check token is copied correctly; regenerate if expired |
| "Repo not found" | Verify org/project name (case-sensitive); ensure token has `repo` scope |
| "Permission denied" | Check token has required scopes; ensure you have access to the repo |

### GitHub Integration Points

Once configured, GitHub enables:

#### Issues View

- List all open/closed issues in your repo
- Filter by assignee, label, milestone
- Create new issues from meeting action items
- Update issue status during Auto Tasks runs

#### Code Workflows

- Create feature branches
- Commit code changes
- Open pull requests
- Request reviews

#### Auto Tasks

- Review code on PRs
- Comment with findings
- Update issue status
- Trigger workflows (if `workflow` scope enabled)

#### Gantt View

- Fully supported — the same timeline GitLab gets (zoom, filters, milestones)
- GitHub issues carry no start/due date, so LLM-IDE stores them for you: right-click a row → **Edit Schedule…** to set start, due, estimate and blocking issues
- Issues in a milestone fall back to the milestone's due date until you schedule them

### Rotate Your Token

GitHub recommends rotating tokens every 90 days:

1. Go to [github.com/settings/tokens](https://github.com/settings/tokens)
2. Find your "LLM-IDE" token
3. Click **Regenerate token**
4. Copy the new token
5. Update LLM-IDE **Settings → Repositories → GitHub → Access Token**
6. Click **Save token**, then **Check token**
7. Return to GitHub and delete the old token

## GitLab Setup

### Get Your Token

#### Step 1: Create a Personal Access Token

1. Go to [gitlab.com/-/user_settings/personal_access_tokens](https://gitlab.com/-/user_settings/personal_access_tokens)
2. Click **Add new token**
3. Name: "LLM-IDE"
4. Expiration: 90 days (rotate before expiry)
5. Select scopes (see next step)

#### Step 2: Select Required Scopes

LLM-IDE needs these permissions:

- **`api`** — Full API access
  - Needed for: read/write issues, merge requests, pipelines
- **`read_repository`** — Read repository files
  - Needed for: clone operations, file access

Recommended scopes:

```text
✓ api
✓ read_repository
```

**Optional for advanced features:**

- `write_repository` — Push branches and commits. Opening a merge request (Ship and review) needs `api`.

#### Step 3: Copy & Store

1. Click **Create personal access token**
2. **Copy immediately** — GitLab won't show it again
3. Paste into LLM-IDE **Settings → Repositories → GitLab → Access Token**
4. Click **Save token**
5. Click **Check token**

### Verify Your Configuration

After **Save token**, the GitLab tab shows **Connected** with your instance host. **Check token** asks GitLab whether the token works. It needs an `https://` Instance URL. Repository clones go to `code/<repo>` in the project.

**If Check token fails:**

| Error | Fix |
|-------|-----|
| "Invalid token" | Regenerate token; copy carefully |
| "Project not found" | Use full path: `group/subgroup/project` (not just project name) |
| "Access denied" | Ensure you're a member of the project; token has `api` scope |

### GitLab Integration Points

Once configured, GitLab enables:

#### Issues View

- List all open/closed issues in your project
- Filter by assignee, labels, milestones
- Create new issues from meeting action items
- Update issue status and assignee

#### Merge Requests

- View open/closed MRs
- Add review comments
- Approve/request changes
- Trigger pipelines

#### Auto Tasks

- Review code on MRs
- Comment with findings
- Create/update issues
- Auto-create branches for fixes

#### Gantt View

- Shows project timeline with milestones
- Uses GitLab's native issue due dates and milestone start/due dates

### Rotate Your Token

GitLab recommends rotating tokens every 90 days:

1. Go to [gitlab.com/-/user_settings/personal_access_tokens](https://gitlab.com/-/user_settings/personal_access_tokens)
2. Find your "LLM-IDE" token
3. Click the **Revoke** button
4. Create a new token (repeat Step 1–3 above)
5. Update LLM-IDE **Settings → Repositories → GitLab → Access Token**
6. Click **Save token**, then **Check token**

## Switching the Primary Provider

1. Open **Settings → Repositories** and select the tab of the provider you want (GitLab or GitHub)
2. Tick **Set as primary provider** (shown when both tokens are saved)
3. Issues, Gantt and code workflows then use that provider

Both tokens stay saved, so you can switch back the same way. When both providers have an active repository, the primary provider's active repository wins.

## Self-Hosted Instances

If you use **self-hosted GitHub Enterprise** or **self-hosted GitLab**:

### GitHub Enterprise

The GitHub tab has no server field: it always uses `github.com`.

### Self-Hosted GitLab

1. **Settings → Repositories**, then the **GitLab** tab
2. Enter your instance URL in **Instance URL**, for example `https://gitlab.yourdomain.com`
3. Save the token. **Check token** needs an `https://` Instance URL.

## Troubleshooting

### "Token invalid or expired"

**Cause:** Your credentials are no longer valid.

**Fix:**

1. Generate a new token on GitHub/GitLab
2. Ensure it hasn't expired
3. Verify required scopes are selected
4. Paste the new token into LLM-IDE and click **Save token**
5. Click **Check token**

### "Repository not found"

**Cause:** LLM-IDE can't access the repo with your token.

**Fixes:**

- **Check the project path:**
  - GitHub: `owner/repo` (e.g., `microsoft/vscode`)
  - GitLab: `group/subgroup/project` (e.g., `gitlab-org/gitaly`)
- **Verify token has `repo` (GitHub) or `api` (GitLab) scope**
- **Check you're a member of the project** (not just a viewer)
- **If private repo:** token must have full `repo` scope (not `public_repo`)

### "Set as primary provider" checkbox is missing

**Cause:** The checkbox appears only once both tokens are saved, one on the GitLab tab and one on the GitHub tab.

**Fix:**

1. Save the second provider's token on its tab (**Access Token**, then **Save token**)
2. Reopen **Settings → Repositories**; the checkbox appears on both tabs

### "Nothing to chart yet"

**Cause:** No issue in the selected project has a date to place it on the timeline.

**Fix:**

1. GitLab — set a due date on an issue, or start/due dates on a milestone
2. GitHub — right-click an issue row → **Edit Schedule…** and set a start or due date
3. Uncheck **Hide undated** in the filter bar to see every issue regardless of dates

## Security Best Practices

### ✓ Do This

- **Rotate tokens every 90 days** — Use expiration dates to force rotation
- **Use fine-grained tokens** (GitHub) — Grant only needed permissions
- **Revoke old tokens immediately** — Don't leave stale tokens active
- **Use strong, unique tokens** — Don't reuse across tools
- **Store tokens securely** — LLM-IDE keeps them in the operating system's credential store (see [desktop-secret-store.md](desktop-secret-store.md))
- **Monitor token usage** — Check GitHub/GitLab logs for suspicious access

### ✗ Don't Do This

- **Don't share your token** — Tokens are credentials; treat like passwords
- **Don't commit tokens to git** — Set `git config core.hooksPath` to prevent accidental commits
- **Don't use an organization token** — Use personal tokens; easier to rotate
- **Don't grant unnecessary scopes** — Follow principle of least privilege
- **Don't leave expired tokens lying around** — Clean up old tokens regularly

## Integration with Issues & Gantt

### Issues View and the Primary Provider

The Issues board lists the repositories you added in **Settings → Repositories**, from both providers, each with its own provider. Its filters are:

- **Repository**: one repository, or **All repositories** when you have more than one
- **State**: Open, Closed or All
- **Label** and **Search** (title, label or `#number`)

**New issue** creates an issue in the chosen repository. Opening a card shows its comments. **Send to Factory** sends the selected cards to the open project's Factory, and is offered only with a project open.

### Gantt View (GitHub and GitLab)

One timeline serves both providers — same chart, same controls.

**Gantt features:**

- Day / week / month zoom, today marker, weekend shading
- Milestone markers across the timeline
- Filters: search, state, milestone, assignee, label, date range
- Legend chips that toggle open / closed / overdue

**Where the dates come from:**

- **GitLab** — the issue's native due date, plus milestone start/due dates
- **GitHub** — GitHub has no per-issue dates, so LLM-IDE stores start, due,
  estimate and blocking issues locally. Right-click a row → **Edit Schedule…**
  Until an issue is scheduled it falls back to its milestone's due date.

## Next Steps

- [Configure Auto Tasks](./configure-auto-tasks.md) — Set up automated code reviews and testing
- [Reference: Error Codes](../reference/error-codes.md) — Troubleshoot specific errors
