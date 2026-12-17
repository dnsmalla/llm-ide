---
title: "Run a remote project host"
applies_to: server
---

# Run a remote project host

Phase 1 of remote projects lets a browser open, edit and save a text file in a project that lives on a server. The
project, git, the agent and the model keys stay on that server; the browser receives only the file it opens.

## 1. Prepare the server

```bash
# a project on the server
git clone <repo> /srv/projects/app
cd /srv/projects/app
mkdir -p system
printf '{"name":"app"}\n' > system/project.json

# a data directory owned by the service user
sudo install -d -o llmide -g llmide /var/lib/llmide
```

The core must run with its own data directory, never the repo's `kb/`:

```bash
LLMIDE_DATA_DIR=/var/lib/llmide node /opt/llmide/extension/server.mjs
```

Bind it to loopback and reach it through a tunnel or a TLS reverse proxy. Do not expose port 3456 directly.

## 2. Register the project on the host

The project id must exist in both the canonical registry and the user's project map. Use the authenticated
`POST /kb/projects/register` route (the desktop Settings path calls the same route):

```bash
curl -X POST http://127.0.0.1:3456/kb/projects/register \
  -H "authorization: Bearer $LLMIDE_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"root":"/srv/projects/app","name":"app"}'
```

A successful response has `{ "id": "...", "root": "/srv/projects/app", "name": "app" }`.

## 3. Pair a client

1. In the host Settings, enable the Host API and show the pairing PIN.
2. Open the web app, enter the host address and PIN.
3. Pick the project in the project picker.

The browser now has `read`; `files.list` and `files.read` work as before, and the new `files.stat` / `files.write` are
available.

## 4. Use the Workspace tab

1. Open **Workspace**.
2. Choose a file.
3. Edit and press **Save**.

A save sends `expectedHash` from the last stat. If another writer changed the file, the host answers
`conflict` and the client says to reload.

## 5. Review changes

Open **Workspace → Changes**. The host returns:

```text
git.status  branch, ahead/behind, changed files
git.diff    the selected file's unified diff, capped at 256 KiB
```

Click **Open** on a changed file to edit it, then Save.

### Commit

In **Changes**, tick the files to include, write a message and press **Commit**. The host stages exactly those paths,
runs the normal git hooks and commits exactly those paths. A failing hook fails the commit and leaves the working tree
intact.

When the branch is ahead, **Push ↑N** pushes the current branch to its already-configured upstream. There is no force,
no remote/ref argument and no terminal prompt.

## 6. Terminal (allowlisted)

**Workspace → Terminal** runs one command at a time from a fixed allowlist:

```text
git status / diff / log / show / branch / rev-parse / ls-files
ls, pwd, rg
pytest, python3 -m pytest
npm test
cargo test, go test, swift test
```

It is not a shell: argv is executed without a shell, shell metacharacters are refused, paths cannot contain `..` or
start with `/`, and `.git` / `.ssh` / secret paths are refused. The host returns stdout, stderr, exit code, truncation and
timeout.

**Full shell** is a separate, explicitly dangerous mode:

1. start the host core with `LLMIDE_ALLOW_REMOTE_SHELL=1`
2. tick **Full shell** in Terminal
3. confirm the command in the browser dialog

Without the environment flag the host refuses every shell command. The shell runs as `/bin/sh -lc` in the project
root, with a 30-second timeout and 256 KiB output cap. Audit records a command hash, never the full text. This is
remote code execution: enable it only for a single-owner host you control.

### Limits of the path denylist

- **Tracked secrets.** The `.env` / `.ssh` / secret denylist covers path operands only. If a secret was ever committed,
  `git log -p`, `git show <rev>` and `git diff` without a path print it. Keep secrets out of history, and do not grant
  a device access to a repository whose history contains them.
- **`workspace_write` is code execution.** `files.write` can change `package.json` `"test"` (or any test config), and
  `terminal.exec` then runs `npm test`. Once a device holds `workspace_write`, `shell` is not a separate boundary:
  grant `workspace_write` only to a device you would trust with a shell on the host.

## 7. Acceptance checklist

Run each on the server and record the result:

- [ ] open a text file, change one line, Save → `git diff` shows exactly that line
- [ ] open the same file in a second browser, Save from both → second gets `conflict`
- [ ] save a path `../outside` → `invalid_payload`
- [ ] save `.git/config` → `denied`
- [ ] project viewer role → write refused
- [ ] file over 262,144 bytes → `invalid_payload`
- [ ] binary file → not opened as text
- [ ] audit row `file_write` has project, path and size, and no file text
- [ ] no repository clone or sync is created on the client
- [ ] clean repo → Changes says "No changes"
- [ ] edit a file → it appears with M and the diff shows the line
- [ ] a diff over 262,144 bytes is truncated
- [ ] a viewer can read Changes; Commit is refused for a viewer
- [ ] commit one file → `git log -1` shows only that file
- [ ] leave another modified file unticked → it stays uncommitted
- [ ] empty message / empty selection → Commit disabled
- [ ] a failing hook → commit refused, changes kept
- [ ] a committed branch shows Push ↑1 and pushes to its upstream
- [ ] no upstream → push fails with a clear message
- [ ] `git status` in Terminal exits 0
- [ ] `sh -c id` is refused
- [ ] `ls ../` is refused
- [ ] full shell without the env flag → denied
- [ ] full shell with the flag + confirmation → runs

## Limits

- Text files only; no binary, rename, delete or mkdir UI.
- Git commit and push are available; both use the host repository's configured identity and upstream.
- Terminal is allowlisted by default; full shell requires `LLMIDE_ALLOW_REMOTE_SHELL=1` and per-command confirmation.
- No Loop on the host.
- The web client and the iPhone (Changes tab) are the remote clients; the desktop reaches the host through the browser (see below).
- The model provider still receives the code sent to it; for licensed code use a self-hosted model or a no-training
  enterprise agreement.

## Desktop access

The desktop app's **Window → Remote Workspace in Browser…** opens `https://llm-ide.com/app/` in the system browser. The
desktop does not embed the remote app: its `frame-ancestors 'none'` policy blocks embedding, and the desktop has no native Host API client. Use the browser window as the desktop remote client.

## iPhone review

With the `read` capability, the iPhone shows a **Changes** tab for the selected project:

- branch, ahead/behind, clean/dirty
- changed-file list from `git.status`
- one unified diff from `git.diff`

The same screen can commit the listed files (with a message) and push the current branch. Both actions ask for confirmation;
the commit path only includes the files shown by `git.status`.
