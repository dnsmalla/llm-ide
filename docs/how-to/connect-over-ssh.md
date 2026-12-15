---
title: Connect the desktop to a Linux server over SSH
applies_to: desktop
---

# Connect the desktop to a Linux server over SSH

SSH server mode runs the LLM-IDE core on a Linux server that you can already log into with SSH. The
desktop installs the core in your home folder on that server, starts it, and reaches it through one
SSH port forward. You do not need a domain, a TLS certificate, root access, systemd, Node.js or curl on
the server.

This is the third server mode. The other two are **Local desktop** (the core runs on this computer)
and **Remote server** (an LLM-IDE hub you connect to, see [Connect the desktop to a server](configure-remote-server.md)).

> The connect path, the Explorer's files, git status, search, watching, and the recent-server list were run
> live against one Ubuntu 20.04 server. Stop and uninstall were run through the Rust live harness. The
> server terminal, a full click-through of the app window, project registration from the app window, key
> install on a real account, and Windows desktops have not been verified. Read the [limits](#limits)
> before you rely on it.

## What you need

- A Linux server on the x86_64 architecture, with at least 2 GB of free disk in your home folder.
- An SSH login on that server: a host name or IP address, a port (usually `22`), a user name, and either
  a private key file on this computer or the account password.
- A login shell that is POSIX-compatible: bash, dash, zsh or ksh. Fish and csh are not supported.
- The `sha256sum`, `tar` and `setsid` commands on the server, and the usual POSIX utilities.
- Optional: the Claude CLI installed on the server and signed in with `claude login`. Without it the
  core runs, but Claude features do not work. See [Claude on the server](#claude-on-the-server).

## Connect

You can connect from the Welcome screen or from Settings. Both use the same form and the same steps.

### From the Welcome screen

1. Press **Connect to SSH server**, then **Connect…**. The dialog opens over the Welcome screen.
2. Enter the server's details and choose the login method, as described below, then press **Connect**. There is
   no separate Test button. The dialog shows each step as it runs:
   - **Checking the server…** The app reads the server's host key. For a server it has not seen, the dialog shows
     the fingerprint and waits for you to press **Trust this key** and confirm; after that it carries on by itself.
   - The facts box appears as soon as the check returns: system, glibc, free disk, the installed server part
     version and Claude.
   - **Installing the server part, starting it and connecting…** (or **Updating the server part if needed, …**
     when a version is already installed). The host runs these as one step, so the dialog shows one line.
     Connect refuses to update a server that is still running chat or Loop work, because the update would end it.
     Wait for that work to finish, or stop the server in Settings, then connect again.
   - An error appears under the facts box in plain words, with what to do next.
3. When the connection works the app restarts into SSH server mode for this session and the server home opens.
   The restart ends Loop work running on this computer, so the dialog asks **Switch to this server now?** only
   when Loop work is running or queued; with nothing running, Connect itself was your answer. If the app is
   already in SSH server mode, Connect attaches at once and there is nothing to switch.
   - **Switch** (when asked): restarts the app. SSH mode lasts for this session only (see [Start screen](#start-screen)).
   - **Cancel**: changes nothing. The app stays local, and the next start is local too. The server stays saved.
     To switch later, connect again (from Welcome or Settings).

### A server part from an earlier session is still running

If the server part on the account was not started by this desktop's current session record (another computer
started it, or this computer did before its app data folder was reset), Connect cannot tell it is yours and stops
with a question: **A server part from an earlier session is still running on this account … Taking over stops it;
any work running in it ends.** Press **Take over** to stop it and continue the same Connect, or **Cancel** to leave
it running. The app never takes over without that click, and the host key is still checked first.

### Start screen

Every start of the app opens the local Welcome screen, with your local recent projects on top. SSH mode is
for the session you switch into: the app saves the start mode back to local as it starts in SSH mode, so the
next start, including one after a crash, opens the local Welcome screen again. To return to the Welcome screen
during an SSH session, use **Close server** (see [Disconnect, stop and uninstall](#disconnect-stop-and-uninstall)).

If you used a team hub (Remote server) before switching to SSH, the next start is local too, not the hub. The hub
URL and its pin stay saved; choose the hub again in **Settings → Server & Backend → Remote server**.

Caveat: if the app cannot save `Local` at start (for example the preferences file is not writable), the saved mode
stays SSH. The next start then opens the server again, and **Close server** does too, until the file can be written.

### Recent SSH servers

The Welcome screen lists up to 10 saved servers, most recent first, under **Connect to SSH server**. A server is
saved as soon as its host key is trusted or its check works, so a later failure does not lose it. **Connect** on a
row connects in one click for a key login and for a password login whose password is in the Keychain (the row says
**Password (in Keychain)**). Any other password login opens the dialog and asks only for the password. A host key
that changed, a server part to take over, or a remembered password the server now refuses also opens the dialog.
**Edit** opens the dialog filled in. **Forget** removes the server, its recent folders, its saved host key
(unless another saved server uses the same host) and its remembered password. **Connect to SSH server…** opens
the dialog for a new server.

### From Settings

1. Open **Settings → Server & Backend → SSH server**.
2. Enter the server's **Host**, **Port** and **User**. Use the real host name or IP address. A host alias
   from `~/.ssh/config` cannot be used: the app's key scan cannot resolve it.
3. Choose how you log in: **Key file** (enter the absolute path to the private key, for example
   `/Users/alice/.ssh/id_ed25519`) or **Password**.
4. Press **Connect**. The app first connects only to read the server's host key. For a new server it shows the
   fingerprint; nothing is installed yet.
5. Compare the fingerprint with the one the server's operator gives you, then press **Trust this key**
   and confirm the dialog. The app saves the key, refuses any other key for this server from now on, and carries on.
6. The app logs in and shows what it found: the operating system and architecture, the free disk space, the
   installed core version, and whether the Claude CLI is installed. The app checks only that `claude --version`
   runs, not that you are signed in.
7. The app uploads the core only when the server's current release is another version, checks the upload's
   SHA-256 on the server, starts the core, opens the forward and checks that the core it reached is the one it
   started. If a server part from an earlier session is running, it asks before taking over (see above).

Connect saves the server, its host key and its entry in the recent list (the entry is written earlier, when the
host key is trusted). It does not change the mode. To use
the server, choose **Switch to this server now** (Welcome screen) or the same switch in Settings. That saves SSH
server mode and restarts the app into SSH mode for this session. In the Welcome dialog the switch happens by itself
after Connect; it asks first only when Loop work is running on this computer, because the restart ends that work.
If you cancel, the app keeps its current mode, and a Connect still running when you cancel does not restart the app.
The next start after that opens the local Welcome screen.

### Signing in to the server core

After the switch, the app signs you in to the server core by itself. It reads the core's key file,
`clone-redeem.key` in the server's data folder (`~/.llmide-server/data/`), over your SSH connection, and asks the core
for your owner session. Only your SSH user can read that file, so you type nothing and no password is kept. The first
connect creates the owner account on a new server. If the automatic sign-in is not possible (an older server part, or
a server whose owner account is missing), the login panel offers **Sign in with an email and password** instead.

The password sign-in has its own **Keep me signed in** box, ticked by default. While it is ticked, the app keeps the
account's email, password and refresh token in this computer's Keychain, for this server only, and signs in by itself
after the next Connect. A login kept for one server is never used for another. The kept login is also tied to the
server's host key: after a host-key change you sign in again. On a shared server, the app first confirms over SSH that
the server part it is about to sign in to is the one it started. Hub servers never keep a login. Untick the box to sign
in without keeping anything.

The kept login is forgotten when you sign out, when you choose **Forget** in Settings → Account, when you trust a
different host key for the server, and on Uninstall. Removing a server from the recent list does not always remove a
kept login: it does so only when a saved SSH password is removed with it, and a server pushed out of a full list
behaves the same way. To remove a kept login for sure, use **Forget** in Settings → Account or sign out. This is
separate from the SSH login password, which has its own **Remember password in Keychain** box (see
[Password](#password)): one is the account on the server core, the other is the login to the server itself.

## Login methods

### Key file

The app uses only the key you named, not an agent or a default key. `ssh` never prompts in this mode, so
a key that needs a passphrase fails to log in. The app passes the key path to the system `ssh` and never
copies the key.

### Password

The password is typed in the app. By default it is kept in memory for this run only and is never saved in the
app's settings, a log, a command line or an environment variable. The app hands it to the system `ssh` through a
one-time helper. Reconnects during the same run reuse it.

Tick **Remember password in Keychain** (unticked by default) to keep it. After the first successful sign-in, the
host stores the password in the same single Keychain item the app already uses for its other secrets (one more
entry in that item, keyed by `user@host:port`), so there is no new Keychain item and no new prompt. The window
never receives a stored password back: it only sends "use the saved one", and the host reads it when it connects.
The recent list stores only a flag that a password exists, not the password. Connecting a remembered server from the
list then takes one click. Untick the box on a later connect, or choose **Forget** on the server, to remove it.

Keychain details:

- A Test never changes the Keychain. The tick box is applied only after a Connect that worked.
- If Connect works but the Keychain refuses the save, the connection stays up and the dialog says "Connected, but the
  password could not be saved in Keychain."
- When you trust a different host key for a server, the passwords saved for that server (every login on that host and
  port) are removed, and you type the password again. A saved password is never sent to a server behind a new key. The
  same happens when a login with a saved password has no stored host key (the app keeps the 32 newest keys, so an old
  one can drop out): trusting the key again means typing the password again.
- A saved password is read only after the server shows the pinned host key.
- The password is removed when its server is pushed out of the recent list (it keeps the 10 newest) and when the login
  is switched to a key.

The password is used for Connect, Stop server and Uninstall. On a platform without a single shared Keychain item,
each remembered password is its own Keychain entry.

### Switch from a password to a key

While you are connected with password login, press **Use a key from now on**. The app then:

1. creates an ed25519 key on this computer, in the `ssh` folder under the app's data folder;
2. adds the public line to `~/.ssh/authorized_keys` on the server;
3. logs in with the new key to check it;
4. only after the check passes, saves key login as the login method.

If any step fails, the saved login method stays as it was (password), and the app removes the new key files
on this computer. The server may keep the public line, which does nothing without the private key.

## Disconnect, stop and uninstall

These actions do different things. The server core keeps running until you stop it, or until a connect after an
app update replaces it with the new version (see [Updates](#updates)).

| Action | Effect on this computer | Effect on the server |
|---|---|---|
| **Disconnect** | Closes the forward, the file-helper channel and the server terminals. | Nothing. The core keeps running. |
| **Close server** | Closes the connection as Disconnect does, then restarts the app. The app opens the local Welcome screen. Unsaved work in the open folder is checked first. | Nothing. The core keeps running, so connecting again is quick. |
| **Stop server** | Closes the forward, the file-helper channel and the server terminals. | Stops the core. |
| **Uninstall…** | Closes the forward, the file-helper channel and the server terminals. | Stops the core and removes the installed releases. Your data is kept. You must type the server's host name to confirm. |

Switching to another server also closes the server terminals and the file-helper channel, so a terminal never
stays open on the old server. The same happens when you connect to a different host or port.

When the link is down (failed, stopped, or waiting for a password), the server home and Settings stay usable,
so you can press **Connect** or type the password again. The other sections stay unavailable until the link is
back.

Stop server and Uninstall act on the saved server. Stop server refuses a form whose Host, Port or User differ
from the saved server, with `Those are not the saved server's details.` Uninstall compares only the host
name you type in its confirmation with the saved host, and refuses another name with
`Type the server's host name to uninstall.` If the core was started by another desktop, both refuse and
offer **Stop it anyway** or **Uninstall anyway**. Use those only when you know the other desktop's work can
stop.

The core also keeps running after you quit the desktop app. The next start opens the local Welcome screen (see
[Start screen](#start-screen)). Choose the server under **Recent SSH servers**, press **Connect** (password login
asks for the password), then **Switch to this server now**: the app reaches the running core without a new upload.

To delete the server's data after Uninstall, remove the folder by hand on the server:
`rm -rf ~/.llmide-server`. The app keeps it on purpose, so the database survives a reinstall.

## Work on the server

During an SSH session, the Welcome screen shows the server home instead of the local project list. The next start
opens the local Welcome screen again.

### Server home

The server home shows the connection state, with **Disconnect**, **Close server** and **Stop server**, and the server's user, the
core version and the Claude CLI version. When the link needs a password, a password field appears on this
screen. **Open folder…** is available only while the link is connected. Below it, the page lists up to 10
recent folders on this server. A folder that is no longer there is marked `This folder is no longer on the server.`
and has a **Remove** button. **Continue** appears when a folder is open and returns you to the app's home section.

**Close server** asks `Close the connection to <host> and return to the Welcome page? The server keeps running.`
Choose **Close** to return to the local Welcome screen, or **Cancel** to stay. It does not stop the server core.

### Folder picker

**Open folder…** shows the folders on the server, starting at the server user's home folder. The picker has
breadcrumbs, a **Show hidden** check box and **New folder** (the name is checked before it is created). Double-click
a folder to enter it. **Open** opens the selected folder, and **Open this folder** opens the current one.
You cannot go above the home folder. A symbolic link that points outside the home folder is listed with
`link`, but you cannot enter or open it. Opening a folder registers it with the server core, so the core's
project list has it.

### New project on the server

Project setup works on the server the way it works locally. In the folder picker, open the folder where the
project should go, then choose **New project…** and type a name. The app creates `<folder>/<name>` on the
server with the same folders and files as a local project, opens it, registers it with the server core and
installs the agent skills kit. Each step runs in that order. If registering or the skills install fails, the
project stays open and the error comes with **Try again**, which reruns the whole registration (register and
install-skills), not only the failed step. Nothing is removed.

New project also makes the project folder a Git repository on branch main, with no commit yet. It is skipped when git is not installed or the folder is already inside another Git repository. Clones under `code/` stay their own repositories, and Source Control and the Loop work in the clone when there is one; the project's `.gitignore` ignores `code/` so the clones are not embedded in the project history.

**New project** works in your server home folder too: with the picker at `~`, it creates `~/<name>`, as it does
locally. It refuses a name that already exists, a name with a path separator or a leading dot, a parent folder
outside your server home folder, and a project folder that would itself be a broad folder such as `~/Documents`
(a project created inside `~/Documents` is fine).

**Copy server path** copies the server path. In SSH server mode the buttons that reveal a path in Finder show
**Copy server path** instead, because this computer cannot open a server folder.

In **Settings → Project**, **Paths** lists the project folders and **Memory** lists its memory files and graph.
Opening an empty server folder sets it up as a project, as it does locally. Opening a folder that already has
files writes nothing. **Rebuild missing folders** works in any open server folder. It creates the folders and files
that are missing, including the project marker, and never overwrites one that exists. Rebuild stops without
writing anything if a folder it has to create or write into is a link that leads outside the open folder, or a
broken link. A linked folder it writes nothing into, such as `code` linked to another disk, does not stop it.

If Rebuild or a clone answers "The server part does not match this app's version.", the server still runs a
helper from another version of the app. In **Settings → Server & Backend → SSH server**, press **Disconnect** and
then **Connect** to update it.

### Clone a repository on the server

**Repositories** can clone a repository into the open server folder. The folder does not need to be a project. The
clone goes to `code/<name>` inside the open folder, for example `code/Hello-World`, and the app shows the server path
when it finishes. A clone is refused if `code` is a link that leads outside the open folder.

The clone runs on the server, so the server needs `git` and outbound https access. Only GitHub and GitLab
https URLs are accepted. If `git` is missing or the network blocks the host, the clone stops with a message that
names the cause. A clone can take up to 30 minutes. It runs in the background, so you can keep using Explorer
while it runs. Only one clone runs at a time on each SSH connection. A second clone while one runs is refused with
"A repository is already being cloned."

There is no cancel button. Only the 30-minute cap stops a clone: the wait then ends with "The clone took longer than
30 minutes and was stopped.", and the app cancels that clone by its id and no other.

Each clone has an id. The server answers the start with that id, and it sends the result with the same id. The app
accepts only the result for its own clone. The server sends a clone's result before it frees the slot, so a clone can
start again as soon as the previous result has arrived.

A token for a private repository is sent to the server over the same SSH channel as the rest of the requests.
The server helper gives it to `git` only through `git`'s own environment, for that one clone. The token is never
put in a command line, a log, an error message, a file or the reply, and it is not stored on the server. If the
server rejects the token, the clone retries once without it, which works for a public repository.

A saved token is used on the server, and it never leaves it. If the token box is empty and no token was typed in
this session, the app asks the server for a one-time clone grant, and the clone uses the GitHub or GitLab token you
saved for the server. The token goes from the server's vault to the clone over the server's own loopback
connection, and the app never receives it. A token you type always wins over the saved one. If no token is saved
for that provider, the clone runs without one, as a public clone does. A saved GitLab token is used only for
gitlab.com; a clone from a self-hosted GitLab runs without it. The server's core keeps the key that protects this
exchange in a file in its data folder, readable only by your server user.

### Explorer and terminal

With a server folder open, the sidebar lists Home, Issues, Gantt, Library, Chat, Settings, Explorer, Loop, Factory,
Auto Tasks, Graph, Doc Gen and Visual. Explorer
reads and writes files, searches, watches for changes and shows **Changes** (git) on the server. Its terminal
opens your login shell on the server, in the open folder. Each terminal tab is its own SSH session, so a
tab keeps running while the file commands reconnect. The terminal closes when you disconnect, stop the server,
uninstall, or switch to another server (see [Disconnect, stop and uninstall](#disconnect-stop-and-uninstall)).
The terminal has not yet been run against a live server; see [Limits](#limits).

When no approval is active, opening a terminal asks **Allow terminal access?**. Press **Allow terminal**. That
approval lets new terminals open for 30 minutes. A terminal is a real shell with your server user's permissions.

Explorer commands never touch this computer's files. Commands that act on this computer, such as opening a PDF
in its viewer, showing a folder dialog on this computer, or creating or cloning a local project, are refused in
SSH mode.

### Deleting files

Deleting in Explorer moves the item to the server's Trash. The confirmation says so, and names
`~/.local/share/Trash`. On Linux the helper uses the freedesktop Trash on the server. If the server has no
usable Trash, the delete fails with `cannot move to trash` and the item stays where it was. Nothing is deleted
permanently.

### git on the server

**Changes** uses the server's `git` to show the state of the open folder. It has no push, fetch or pull. Git runs
with credential helpers and `ssh` turned off, so git in the panel cannot reach a remote. To push or pull, open the
terminal in the folder and run `git push` or `git pull` there. If `git` is not installed on the server, the
panel shows `git is not installed on this server.` The rest of Explorer still works. Explorer has no `git init`,
so run it in the terminal.

### Loop on the server

Loop runs on the server for a folder that is open over SSH. Its project files, worktrees and shell stages stay on
the server. Loop does not read or write this computer's project files in SSH mode.

- **What runs where.** Each run gets its own git worktree in the server folder. Shell stages run in your server
  user's login shell, so tools on the server's login `PATH` are found. Agent steps run in the server core, the same
  core that serves the rest of the server folder. The run record is kept on the server with the project. This Mac's
  run list does not hold SSH runs: the app finds them in the server folder that is open, so a run is listed only
  while that folder is open.
- **Schedules.** Auto Tasks are the only scheduled work. Their scheduler runs only while the app is open; a scheduled
  task that fires while the link is down cannot reach the server, so it does not run there. Loops have no cron.
- **Approvals.** Before a shell stage runs, you approve its command in a native dialog on this Mac. The dialog names
  the server (`user@host:port`) as well as the work path. The approval is bound to the server and to its host key.
  A new host key, or another server, asks again, so after a host key change you approve again. Approvals you gave for
  a local project do not carry over to a server, and approvals for a server do not apply locally.
- **Environment setup.** If a Loop keeps an environment cache, its setup command runs only when the cache has to
  be filled. A cache hit runs no command.
- **Edited commands.** If a stage's command changes between the moment a run is prepared and the moment the stage
  starts, that stage is refused. The next run uses the new command.
- **Stop, link loss and quit.** Pressing Stop stops the running stage on the server, and the run ends with
  `Loop cancelled.` Losing the link also stops the stage on the server: at once when the connection closes, or within
  about 60 seconds when the network vanished without a close. The run then shows **Interrupted** with
  `Interrupted: the connection to the server was lost; its branch is kept.` It is not failed. After you reconnect to
  the same server folder, Resume continues the run. Quitting the app ends the link, which stops the stage on the
  server too. If the app quit during a run, the next start records that run as **Interrupted**. A stage is not left
  running on the server.
- **Older server part.** If the server part is older than the app's Loop support, Loop does not run and shows
  `The server part does not match this app's version. In Settings → Server & Backend → SSH server, press Disconnect and then Connect to update it, then try again.` Explorer keeps working. Press **Connect**
  to install the matching release.
- **Graph.** The Graph screen and the Loop's Graph stage generate the graph on the server, with the server's own Node
  and the GraphKit CLI bundled in the server part, and Stop cancels that job there. The server's graph comes from the
  TypeScript scanner (TS/JS call edges), so it can differ from the graph this Mac builds. Auto refresh runs on the
  server too.
- **Runs belong to a server folder.** A Loop run belongs to the server folder that was open when it started. Open
  that folder again to continue it; from another server folder, the run cannot be reached.
- **Factory runs the same way.** The Factory board runs on the server through the same Loop backend, with the same
  approvals and link-loss behaviour as Loop. Its folder picker is hidden in SSH mode, so type the input path.
- **Still local only.** Online meeting capture stays on this computer: in SSH mode the Duet section shows Agent meeting
  and Hub Agent, while Meeting capture stays local. Agent meeting runs on the server (its dictation mic is hidden; spoken answers still play on this Mac). Graph,
  Auto Tasks, Doc Gen and Visual also run on the server; see their sections below.

### Auto Tasks on the server

Auto Tasks runs against the server folder that is open. Its agent tasks run in the server core, its Loop-based tasks
(such as Regression) run their stages on the server, and the revert guard reverts only edits in that server folder.

- **The schedule lives on this Mac.** Auto Task schedules fire from this app, while the app is open and the link is up.
  A run that fires while the link is down does not run.
- **Two computers, one server folder.** Each computer fires its own schedule. Auto Tasks does not see a run another
  computer started in the same server folder, or work that outlived a reconnect. A scheduled read-only task (the Review
  tasks and Plan Status) reverts the uncommitted edits it finds in the folder, so it can revert another computer's work.
  Do not run scheduled read-only tasks on a folder that another computer is working in at the same time. Give each
  computer its own server folder, or turn the schedule off on one of them.
- **Repositories are cloned on the server.** A task that needs a linked repository counts one only when its clone is
  inside the server folder (see Clone a repository on the server). A clone that exists only on this Mac does not count.

### Doc Gen and Visual on the server

Doc Gen and Visual generate on the server, with the server's core and the server's Claude CLI. The documents are
written to a folder on the server, not to this computer.

- **Log in to Claude on the server.** Generation runs `claude` as your server user. Run `claude login` on the server
  once; without it, generation cannot finish on the server.
- **Choose the output folder on the server.** In the Output folder section, choose **Choose server folder…**. The
  same folder picker as **Open a folder on this server** opens, in choose mode: browse the server's folders, use
  **New folder** if needed, and press **Choose this folder**. The server checks the folder (it must exist, be a folder
  and not be too broad) and keeps it for this server only, so a folder chosen for one server never receives documents
  from another. A folder chosen on this computer is not used in SSH mode.
- **Reveal copies the server path.** This computer's file manager cannot show a server file, so Reveal copies the path.
- **Mermaid diagrams render on this computer.** The diagram renderer is kept in this Mac's data folder and drawn by
  this Mac's window, so the server does not need it.

### The helper

The file, git, search and watch commands run in a helper program on the server:
`~/.llmide-server/current/core/bin/llmide-workspace`. It is installed with each server release, so its version
matches the desktop. The desktop starts it over one SSH channel and talks to it on standard input and output.
It has no network listener, and it ends when the channel closes. It refuses any folder outside the server user's
home folder, and it checks that again on every request. If the server part is a different version from the
desktop, the desktop shows `The server part does not match this app's version. In Settings → Server & Backend → SSH server, press Disconnect and then Connect to update it, then try again.`; Connect
installs the matching release.

The desktop compares the helper's protocol number with its own. It does not compare the version text. The
helper comes from the same bundle as the app, and the app checks that bundle's SHA-256 on the server, so a
matching protocol means the helper is the one this app shipped with.

## What happens on the server

The desktop uses one folder on the server:

```text
~/.llmide-server/
  releases/<version>/   the installed core (one folder per version)
  current               symbolic link to the release that runs
  data/                 your database and plugins; kept by Uninstall
  state.json            pid, port, version and the per-start health nonce
  core.log              the core's log; cut back to empty when it passes 10 MB
  .upload.<pid>         the core bundle while an install receives it; removed when the install ends
```

Folders are private to your user (mode `0700`) and files are private too (mode `0600`).

The core listens on `127.0.0.1` only, on the first free port from `3460` to `3479`. Nothing listens on a
public address. The desktop's end of the forward is one of `127.0.0.1:3456` to `127.0.0.1:3459`, the same
ports the app already allows for the local core.

### One core per data folder

Only one core runs for each data folder, and only one start runs at a time. A start takes the lock folder
`~/.llmide-server/.start.lock` before it reads the state, and removes it when it ends. Install, rollback and
uninstall take the same lock, so two desktops on one server account cannot change the release folders at the
same time. A lock whose holder has exited is reclaimed automatically, and a lock left by a killed script is
recognised even when its process id has since been given to another program. An install receives the upload first,
into `.upload.<pid>`, and checks its checksum, without the lock. It takes the lock only to unpack the bundle and switch
releases, which takes seconds, so a second computer on the same account is not kept waiting for the upload. A server
that is busy when the install begins is reported before the upload is sent. If another script still holds the lock when
the upload is ready, the install waits up to two minutes for it and then answers busy, discarding the upload. It
also answers busy, and changes nothing, when another computer started the core from the very release it is about to
replace while the upload was running: a running core keeps its files. If a start is already running,
Connect says `The server is already starting or being updated. Try again in a moment.`

### Environment

The core starts with an empty environment and a short allow-list: your home folder, user name, shell,
locale, time zone, temporary folder, proxy and certificate settings, and the `PATH` that finds the
Claude CLI. Other variables that your server login exports do not reach the core, so a provider API key
in your shell profile is not passed to it. Sign in to the Claude CLI on the server (`claude login`).

### Health check

After it starts, the core must answer `/health` with the nonce the desktop sent. The check uses the
bundled Node.js, so the server does not need curl. A core that does not answer in about 20 seconds is
stopped, and its state is removed.

The core starts detached from the SSH session, so it does not stop when the SSH connection drops. If the
connection drops during a start, the core can keep running and recorded in `state.json`. The desktop
records each start's nonce before it sends the start, so the next Connect from the same desktop finds that
core, confirms it with STATUS, and reuses it without a second start. Another desktop does not reuse it: it
refuses the core as foreign. The desktop never sends a stop signal to the core, except through **Stop
server**, **Uninstall** or the update described below.

When the connection drops, the app reopens the forward after 1, 2, 4 and 8 seconds, then every 15 seconds,
and checks the core's identity each time. The core is not affected.

### Updates

After an app update that brings a new core version, the first connect stops the running core and starts
the new one. You do not need to press **Stop server** first. If the new release does not answer its health
check, the app stops it, points `current` back at the previous release, and starts the previous release
again if a core was running before the update.

An older app never replaces a newer server part. If the server runs a newer version than the app, Connect stops
with a message to update the app first, and nothing on the server is stopped or changed.

A rebuilt core with the same version number is replaced the same way on the next connect. The app compares the
SHA-256 of its bundle with the one recorded for the server's release, so a new build of the same version does not
stay unused. If that new release does not answer its health check, it is left stopped, because no earlier
release of that version exists to return to.

Each release is large, so the app keeps only the current release and the one before it. Older release folders are removed after an update succeeds.

## Secrets

The desktop sends its own core secrets (the JWT secret, the vault key and the host approval key) to the
server core over the SSH channel's standard input each time the core starts. They never appear in a command
line or an environment variable of the server's start script, and they are not written to the server's disk.

The server core receives these secrets in its memory, so an administrator of the server (root, or anyone
who can read the process memory) can read them. Connect only to a server whose administrator you trust with
this desktop's data.

The per-start health nonce is written to `state.json` on the server (mode `0600`). It identifies the core to
the desktop. It is not one of the secrets above.

One server account belongs to one desktop install. If another desktop started the core, Connect refuses to
use it and shows `Another computer started the server on this account.` Stop server and Uninstall refuse
the same way. **Stop it anyway** and **Uninstall anyway** repeat the action on purpose. Use one desktop per
server account.

## Claude on the server

The core uses the Claude CLI that is installed on the server. Install it there, then run `claude login` on
the server. If the core holds a Claude API key for your account, that key is used before the server's CLI.
The app looks for the CLI in the server's login `PATH`, and also in `~/.local/bin`, `~/.npm-global/bin`,
`~/.claude/local` and `/usr/local/bin`. It checks only that `claude --version` runs. Claude features do not
work until `claude login` succeeds on the server.

## Phone Talk over Tailscale

Talk lets your iPhone ask Claude general questions by voice, also while this computer is shut down. The answer
comes from the Claude CLI on the server, so no API key is needed. Talk is for research, not for project work. It
uses the phone's own chat with read-only tools (web search is allowed). It cannot see your projects.

You need Tailscale on the server and on the iPhone, signed in to the same tailnet.

1. On the server, install Tailscale and make sure it is running. Then connect the desktop to the server, so the server
   core is running.
2. In the desktop app, open **Settings → Phone and browser** while connected to the SSH server. Turn on
   **Phone Talk over Tailscale**.
3. Press **Stop server**, then **Connect**. The switch applies only when the server core starts.
   Turning it off also takes effect only after **Stop server**, then **Connect**: a phone that is already paired
   keeps access until then. The pairing is not removed by the switch. To remove a phone now, turn the switch back
   on and press **Revoke** for that device in the same card.
4. The same card now shows a pairing QR code. On the iPhone, open the **Talk** tab, choose pairing, and scan it.
5. Tap the microphone once and ask. The reply is read aloud, then Talk listens again until you press Stop.

What the phone can reach, in plain terms:

- The server core listens only on the server's Tailscale address. It refuses every other network address. If
  Tailscale is not running, it does not listen at all.
- Pairing needs the one-use PIN from the desktop, which is valid for 10 minutes. The phone checks the server's
  certificate. After pairing, the phone keeps a device token.
- The desktop proves the pairing request with the server core's redeem key, sent over the verified SSH connection.
  That key unlocks only pairing, nothing else.
- The phone can send chat messages, read history and compose. It cannot write files, run shell commands or approve
  tool use.

## Limits

- **Verification.** Live against one Ubuntu 20.04 server: the connect path (password login, install, start,
  forward, sign-up and sign-in, disconnect and reconnect), the Explorer's files, git status, search, watching,
  and the recent-server list. Stop and uninstall were run through the Rust live harness. Not yet verified: the
  server terminal, a full click-through of the app window, registering a project from the app window (the
  folder picker's **Open** calls the server core's project registration), key install on a real account, and
  Windows desktops. The live harness has not run yet against a server, so the project steps (New project, Paths,
  Memory, Rebuild, register and install-skills, and a clone of `octocat/Hello-World` with no token) are not yet
  verified on a live server. Loop on the server has not yet been run against a live server either.
- **Non-empty folders are set up only on request.** Opening an empty server folder sets it up as a project. A folder
  that already has files is not written on open. It becomes a project only when you press Rebuild missing folders.
  A clone into it adds only `code/<name>`.
- **Library notes come from a folder on the server.** With a server project open, SSH mode reads and writes Library
  notes in the project's `llm-doc` folder, as on this computer. With no project open, the Library uses the folder you
  choose: **Choose folder…** in the Library opens the server folder picker, and the server checks the folder and keeps
  it for this server only. **Change notes folder** and **Clear folder** appear only with no project open; **Clear
  folder** forgets the chosen folder. The folder on this computer is never used in SSH mode.
- **Reveal copies the server path.** Reveal buttons show **Copy server path** instead, because this computer cannot
  open a server folder.
- **Auto Tasks run on the server.** Their agent and Loop-based tasks run in the server core. The schedule itself
  lives on this Mac; see [Auto Tasks on the server](#auto-tasks-on-the-server).
- **Live capture stays on this Mac.** Start, stop and recover are refused while the app is connected to a server.
  Capture resumes on this Mac when you switch back to this computer.
- **Loop, Factory, Graph, Doc Gen and Visual run on the server.** See [Loop on the server](#loop-on-the-server)
  and the sections above.
- **No push, fetch or pull in Changes.** Push and pull run from the terminal on the server.
- **Linux x86_64 only.** Other systems are refused before anything is installed.
- **2 GB of free disk.** Test shows the free space, and Connect refuses a server with less than 2048 MB free.
- **glibc version.** The standard server bundle needs glibc 2.34 or newer. Servers such as Ubuntu 20.04
  (glibc 2.31) need the *compat* bundle, which is built for glibc 2.28. The app reads the server's glibc
  version and refuses the standard bundle on an older server. See the "SSH server mode" section of
  `desktop/PACKAGING.md`.
- **The bundle is not in the installer yet.** In this version the server bundle is read from a development
  checkout (`desktop/resources/hub/` or `desktop/hub-dist/`), or from the app's resources if a build put it
  there. It is not downloaded and it is not shipped inside the installer. A build without a bundle says
  `This build does not include the server files that SSH mode needs.` beside the form, and Test and Connect stay off.
  A development build that can find the repository still shows the command that builds the bundle.
- **Sections.** In SSH server mode the app shows Home, Issues, Gantt, Library, Chat, Settings, Explorer, Loop, Factory,
  Auto Tasks, Graph, Doc Gen and Visual. Explorer's files, search, Changes (git), watching and terminal run on the
  server, and so do the others, each in its own section above. Meeting capture is the only part that stays on this computer; the rest of Duet runs on the server.
- **Explorer on the server.** Deletes go to the server's Trash, and nothing is deleted permanently. Opening a
  PDF in this computer's viewer is refused. Local project create and clone are refused too: in SSH mode use New
  project and the clone on the server instead. Explorer has no `git init`.
- **Other users on the server.** Other users on the same server can reach the core's loopback port. The
  core lets only its first account register; later sign-ups need an invite from the owner, and every
  sign-in still needs a valid account. Until the owner exists, another account on the server could register
  first and own the core. The first connect creates the owner, so connect right after the install.
- **Link only while connected.** The desktop sends no requests through the forward while the link is
  reconnecting. Requests wait until it is connected again.
- **Host names.** Use the real host name or IP address. A host alias from `~/.ssh/config` cannot be used.
- **Web and iPhone.** Except for Talk (see [Phone Talk over Tailscale](#phone-talk-over-tailscale)), they cannot
  reach a core in SSH server mode, neither live nor through offline sync. Without Talk, the server core serves no
  pairing listener, and its pairing and sync routes need a proof that the desktop gives only to a core it started on
  this computer. While a server is connected, Settings → Phone and browser shows one sentence that says so. Pairing
  and sync work with this computer's own core again after **Close server**.
- **Phone Talk needs Tailscale when the server core starts.** The server core reads its Tailscale address once. If
  Tailscale starts later, press **Stop server**, then **Connect**. In Tailscale's userspace-networking mode the
  server has no network interface, so the listener does not start.
- **Phone Talk after a server reboot.** The server core is down until the desktop connects again.
- **Phone Talk on the iPhone.** Talk works only while the Talk tab is open. It does not work in the background or
  on the lock screen. It has not yet been checked on a real iPhone with this computer shut down.

The owner of the server core is created by the first connect (or is the first account registered). After that, further sign-ups are refused
without an invite, and the sign-in screen stops offering sign-up. An invite from the owner still lets a
new account in. The server core is started in this single-owner mode (`LLMIDE_REGISTRATION_SINGLE_OWNER=1`).

## Troubleshooting

Each row starts with the exact sentence the app shows.

| Message | Cause | What to do |
|---|---|---|
| `The server refused this login.` | The key or password was rejected. | Check the user name, the key path (absolute) or the password. |
| `Enter the password for this server.` | Password login is selected and no password was entered. | Type the password and try again. |
| `Could not reach the server.` | The host, the port or the network is wrong, or SSH does not answer. | Check the host, port, firewall and that `ssh` works from a terminal on this computer. |
| `The server did not answer in time.` | A command on the server or the network took too long. | Check the server's load and the network, then try again. |
| `Test the connection and confirm the server's host key first.` | No host key is trusted yet, or the saved key belongs to another host or port. | Press Test, compare the fingerprint, and press Trust this key. |
| `The server's host key changed. Test the connection again and confirm the new fingerprint.` | The server presents a different host key than the one you trusted. This can mean a reinstalled server or an attack. | Ask the server's operator for the new fingerprint. Test again and trust it only if it matches. |
| `Another computer started the server on this account.` | A core this desktop did not start is running for this account. | Use the desktop that started it. Press **Stop it anyway** or **Uninstall anyway** only if you are sure that work can stop. |
| `Those are not the saved server's details.` | The Host, Port or User in the form differ from the saved server, so Stop server refused to act. | Put back the saved values to stop that server. To use other values, connect to them first. |
| `The server is already starting or being updated. Try again in a moment.` | Another start, install, rollback or uninstall is running for this data folder (for example from a second computer on the same server account). | Wait a moment, then try again. An install can take several minutes. |
| `The local port for this server is in use. Quit the other program and connect again.` | Another program took one of the local ports `3456` to `3459` for the forward. | Quit that program, then connect again. |
| `This build does not include the server files that SSH mode needs.` (or, in a development build, `This build has no Linux server bundle: run scripts/build-desktop-mac.sh …`) | The app build does not contain the server bundle. | An installed app cannot use SSH mode; use a build that includes the bundle. In a development build, run `scripts/build-desktop-mac.sh` (the message says so); the bundle is written to `desktop/hub-dist/`, and a Ubuntu 20.04 server needs the SQLite module in `desktop/hub-dist/compat/` first. See `desktop/PACKAGING.md`. |
| `the server runs <OS>; only Linux is supported` | The server is not Linux. | SSH server mode needs a Linux server. |
| `the server is <arch>; only x86_64 is supported` | The server is not 64-bit Intel or AMD. | Use an x86_64 server. |
| `only <N> MB free on the server; at least 2048 MB are needed` | Not enough disk space in the home folder. | Free space, then test again. |
| `This server's system libraries are too old for the standard server bundle (glibc <x.y>; 2.34 needed). Build the compatible bundle and try again.` | The server's glibc is older than 2.34, so the standard bundle cannot load there. | Build the compat bundle (see `desktop/PACKAGING.md`), then try again. |
| `The server could not run the bundled Node runtime. Its system libraries may be too old, or it is not a glibc Linux system. Build the compatible bundle or use another server.` | The bundled Node cannot start on the server at all, so the core cannot run there. The new release is rolled back, as for any failed start. | Build the compat bundle (see `desktop/PACKAGING.md`), or use a glibc Linux server. |
| `This server has version <x> of the server part, which is newer than this app (<y>). Update this app, or uninstall the server part in Settings to install this version (the server's data is kept).` | The server already runs a newer release than this app, and an older app would downgrade it over a database the newer core may have migrated. | Update the desktop app, then connect. If you went back to an older app on purpose, uninstall the server part in Settings and connect again: your data is kept, but the older core then runs on a database the newer one may have changed. |
| `Python 3 is not installed where the core runs, and the agent skills installer needs it. Install Python 3 there, then try again.` | Agent skills are linked into a project by the installer of the skills kit, which is a Python program. A minimal server image has no `python3`. The project itself is created and works without the skills. | Install Python 3 on the server (for example `sudo apt install python3`), then use Rebuild missing folders in Settings, or open the project again. |
| `Another SSH action is still running (for example Connect or an update of the server part). Wait for it to finish, then try again.` | Connect, Stop, Uninstall, Forget and the other server actions run one at a time, and one has been running for more than 10 seconds. | Wait for the running action (an install can take several minutes), then try again. |
| `This folder is no longer on the server.` | The open folder was deleted, renamed or replaced on the server. The app shows the server home. | Open the folder again from the picker, or remove it from the recent folders. |
| `The connection to the server was lost.` | The channel to the server's helper ended, so a file, git, search or watch request failed. The folder stays open. | Try the action again; the app reconnects on the next request. If it keeps failing, press **Connect** again. |
| `The server part does not match this app's version. In Settings → Server & Backend → SSH server, press Disconnect and then Connect to update it, then try again.` | The helper on the server speaks a different protocol from this desktop. | Press **Connect**. It installs the matching release and then works as usual. |
| `git is not installed on this server.` | The server has no `git`, so **Changes** cannot run. | Install `git` on the server, then reopen the folder. |
| `cannot move to trash: <reason>` | The server has no usable Trash, so the delete was refused and nothing was removed. | Remove the item in a terminal on the server, or from the server's own tools. |
| `The upload was damaged. Try again.` | The core upload did not match its checksum on the server. | Connect again. |
| `The server could not unpack the bundle.` | The uploaded bundle could not be unpacked on the server. | Build the bundle again and connect again. |
| `the server could not start the core (<reason>)` | The core did not start. The reason is the script's result word: `timeout`, `exited`, `invalid`, `no-port`, `version-mismatch`, `pin-failed`, `state-failed` or `lock-failed`. For `exited`, the message ends with the core's last log line. | Read `~/.llmide-server/core.log` on the server. A glibc error there means the server needs the compat bundle. |
| `the port forward to the server stopped` | The SSH forward ended. The app reconnects with a delay. | Wait for the reconnect. If it keeps failing, check the network. |
| `no local port in 3456..=3459 is free for the forward` | Four local ports are busy. | Close the program that uses them, then connect again. |
| `The server core is not running. Connect again to start it.` | The core was stopped on the server. | Press Connect. |
| `A different core is running on the server now, so it was left alone.` | Another desktop started a core on this account while this app was connected, so the server's core is no longer the one this app started. | Press **Stop server**. It answers `Another computer started the server on this account.` with **Stop it anyway**. That button stops the other desktop's core, so press it only when you are sure that work can stop. Then connect again. |
| `The server core is not answering. Stop the server and connect again.` | The forward stayed up, but the core did not answer its health check with its nonce on five reconnect attempts in a row. | Press **Stop server**, then Connect. If Stop server asks for **Stop it anyway**, another desktop started this core: see the row above. |
| `The server did not accept the new key. Your password login is unchanged.` | The key check failed. | Connect with the password and try Use a key from now on again. |
| `Type the server's host name to uninstall.` | The confirmation text does not match the saved host. | Type the saved host name exactly. |

To see what the server is running, read `~/.llmide-server/state.json` and `~/.llmide-server/core.log` on the
server.

## Related

- [Connect the desktop to a server](configure-remote-server.md) — the hub mode
- [Install a server](install-a-server.md) — the one-command Ubuntu/Debian installer for a hub
- `desktop/PACKAGING.md`, section "SSH server mode" — packaging and bundle notes for engineers
