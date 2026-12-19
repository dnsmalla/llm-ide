# Changelog

All notable changes to LLM-IDE are tracked here. Format loosely follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

- **AI Office neon command room:** the dark room is a deep navy neon room with a glowing ring and trim lines, an amber table with an inlay ring, and a neon edge on each wall panel. Each seat has a floor ring and halo tinted by its real status (cyan free, amber answering, red error, brighter when selected, dim when empty), and each agent has a floating status chip with a pulsing dot while answering (static under reduced motion). The daylight room keeps its bright palette with softer rings and the same chips.
- **AI Office selected agent on the wall:** the selected agent's card (name, status, source, skill, template and its latest real question and answer) is drawn on the largest wall screen, and its Ask, Edit, Remove and meeting controls sit in a slim glass command bar at the bottom of the stage. The bar is not modal: the room stays live, clicking another desk switches it, and Close or Escape returns focus to the Agents button. The Conversation above the bar is collapsed by default, scrolls, opens when a question fails, and is hidden when there are no questions. The bar lifts the room so the front seats stay clickable, and long names and text wrap or cut at a whole character. Narrow windows wrap the bar.
- **AI Office focus and 3D recovery:** closing the Add/Edit agent editor returns focus to the Agents button (or the fallback roster), not the page body. A lost 3D context still falls back to the roster, and a new Retry 3D view button builds a fresh room. A question replaced by a newer one reads as cancelled instead of pending, and Allow this folder and ask again is disabled while the folder is being allowed.
- **AI Office controls the Agent meeting:** the office's roster and selected-agent console show the meeting's status and buttons to End the meeting, Ask everyone and Save to Library, beside Start agent meeting, in the command bar. Each button is enabled only when the meeting would take it now: Save to Library is off once the meeting is filed, so it is never saved twice, and Start agent meeting is off while a meeting is open or a save is in flight. The office sends one command at a time through the Duet tab state; the mounted Agent meeting runs it and reports its status back, and a control never switches tabs.
- **AI Office in Duet:** a full-bleed desktop Duet tab shows the shared per-project Agent meeting agents in a 3D command room. The wall screens carry the project, every roster agent with its real status, and the selected agent's source, skill, focus and status. Clicking a workstation opens the agent's docked console (Ask, Edit and meeting actions) on demand, beside the room; Agents opens the accessible roster dialog. There is no persistent bottom or side panel, and WebGL failure shows the roster full-screen.
- **Loop page and cost truth:** when no run is live, selecting a Loop (or first opening the page) shows its own latest run instead of the previous loop's stale log and notice; starting a single stage or a managed run closes an auto-opened past run so its live log is visible. While a run is live, its log and completion notice stay on the page. The live run log names each stage before it starts, and a failed or timed-out agent step keeps the spend the core reports, so the run total, ceiling and summary include it. A Stop or disconnect has no response to read; the core ledger still records that spend. Live-only Copy/Clear controls are hidden while a past run's details are shown.
- **Run summaries on issues are written for people:** the comment a run leaves on its issue now starts with what happened ("No change needed for this issue", "Done: a draft merge request is ready", "Stopped before finishing"), the reason, and what to do next. The step table, lint note, run id, time and cost are folded under "Run details".
- **Fixes from the two-day review:** Plan's "Steps needed" answers are read only from that section, so issue text quoted in the plan cannot switch Review off. The delete and move tools keep a removed file in the step's list of changes even when the step wrote it again first. A Stop pressed just after Plan answers "no change" stops the run and leaves the issue open, and a retried Approve close does not post the finding again. A merge request redone after a conflict keeps its record if the app quits during the check. When a Central Skills update sets your own edits aside, or a ticket is created but its link cannot be saved, a notice stays in the bell. A GitLab merge that fails on a conflict says the request cannot be merged yet. On the iPhone, Forget this desktop no longer clears a Talk pairing made while it was still finishing. The project graph draws no edge to a file outside the scanned folder.
- **An Implement step that changes nothing goes to Review:** when Implement changes nothing and the checks pass, the run no longer ends as passed with "No change needed". Test gaps and Doc review are skipped, because there is nothing to test or document, and Review sees the empty change and sends it back; a second round that again changes nothing stops the run for you. In a run with no Review step (Human mode, or a Plan that answered `Review: no`) the run passes with nothing to ship. A Plan that answers "no change" still ends its run cleanly. Doc review edits only the docs its own run's change affects.
- **Factory runs leave unrelated lint alone:** when a project already fails its lint check, the run no longer auto-fixes and commits the whole project or hands the agent those findings. It fails only on a finding the run adds, so a merge request holds only the task's change, and a task that needs no change can finish without one. In a Factory with a Review step, Implement no longer gets a second review of its own, which saves a review agent per round.
- **Leaner Loop skills:** the skills Loop and Factory steps follow are about 60% shorter, so every step re-reads fewer tokens. Plans are short task lists with exact checks instead of full code; Implement follows the plan instead of searching again; reviews treat lint formatting as minor and describe each fix as a file edit. Chat keeps the full skills. Press Update in Library → Central Skills to get them.
- **Factory runs can delete and move files:** the Implement step may remove, move or rename one file at a time, only in its run's own worktree and only files git can restore. Secrets, CI and hook files and the Loop's own files are refused, and every change is in the diff for the tests and the Review. A fix round that changes nothing while the tests still fail now ends the run and shows the agent's reason.
- **Review findings update the plan:** when a Factory review asks for changes, its findings become open tasks in the run's plan and the next round does only those tasks instead of going through the whole plan again. They are taken out before the next review, so fixed ones never stay in the plan; the last review is kept when the run stops.
- **Required skills are checked when the app opens:** if your Central Skills folder is too old to hold a skill that Loop, Factory or a meeting needs, the copy shipped with the app is used. If a skill is still missing, the app updates Central Skills, and shows a popup with the reason when that fails. A Loop or Factory run whose blocking step needs a missing skill no longer starts: it names the step and the skill. A step that still meets a missing skill says so instead of "the report was not written".
- **Central Skills updates past your own edits:** unsaved edits in its folder no longer block the update; they are set aside in a git stash and the result says how to bring them back.
- **Duet workspace:** the former Live section is now Duet, with Meeting capture, Agent meeting and Hub Agent tabs. On iOS it is the History tab's replacement: the phone's Hub Agent surface with its own chat store and Host API `duet` surface; Talk history moved to **Settings → Talk history** and the desktop's chats stay in **Settings → Desktop chats**. Hub Agent is a separate, ongoing chat surface with quick prompts for a morning brief, planning, changes and meeting prep, schedule controls, Library and the next 7 days of indexed calendar events. Agent meeting offers an agent-to-agent meeting by default that runs the full status meeting and files it, alongside the existing interactive meeting. Meeting capture and Agent meeting stay first-class tabs, so Hub does not repeat their actions.
- **Settings premium pass:** search now covers field names with a result count, clear action and ⌘K/Ctrl+K shortcut; every group has a scope chip and description; remote/SSH hides local-only groups with an explanation; General is split into labelled subsections and theme/Terminal changes roll back on host failure; regression checks can be edited, moved to Trash, and their latest report opened; Paths previews which canonical folders will be rebuilt; Security explains its hidden local controls.
- **Captions from room accounts are no longer dropped:** lines from speakers such as "Meeting Room 4" or "Info Desk", short lines like "give me the info", and Japanese lines with a Latin word ("このchatは便利です") now reach the transcript; toolbar labels are still filtered.
- **Desktop asks before widening phone access:** turning on remote edits, the remote shell, Phone Talk on an SSH server, or adding an allowed web origin needs a native confirmation, as LAN pairing already did. Apply & Rebuild asks too, runs one at a time, and no longer passes credentials to the build script.
- **Chrome extension stays signed in:** a core restart or a second open side panel no longer makes it forget its pairing.
- **Team hubs:** an account can no longer register with an email that team.yaml cannot store (which blocked every role change and the next start); password reset still works for existing accounts.
- **Prompt safety:** a nested prompt delimiter in a caption, a task field or a meeting transcript can no longer close the prompt it is quoted in.
- **Fixes:** Doc Gen no longer sticks on "Saving…" after Refine; a half-typed issue edit survives a list reload; a malformed Doc Gen source is refused before the model call; a failed team.yaml write on project registration answers with the right error; the terminal keeps working after a project switch; the Chrome extension's live transcript stream connects (`/stream?since=`); open dispatched tasks are polled before closed ones; the web app queues an offline prompt once on a double click and keeps push working after Change address; Loop test commands quote unusual folder names.
- **Cancel from the phone stops a running Factory command:** once the desktop had started the runs, a cancel was accepted but nothing stopped; the command now ends as cancelled and the desktop stops its runs at its next progress report.
- **More fixes:** the "Install glab / gh and sign in" button waits for a long Homebrew install instead of showing a timeout after 30 seconds; a meeting agent ends with its recording even when the member's access changed mid-meeting; a Google product that was switched off stays off when an older app saves its options; the web Changes view starts fresh for each project; exporting a note with a long Japanese title works; a double click on Duet's "+" makes one chat.
- **Loop Stop works for a single stage:** after one Stop, "Run stage" runs again instead of answering "Stage cancelled", and Stop now aborts a single agent stage instead of letting it finish. Starting a loop again closes its old Review panel, so that panel's Discard can no longer delete the worktree the new run is using.
- **Safer shipping and installs:** the ship secret scan covers everything the push adds, including files the lint step committed; a plugin installed from git can no longer pull a local file in through a symbolic link; the code-apply step refuses a task id or path that would write outside its own folder; git run for phone-started tasks no longer runs a repository's filter programs.
- **Desktop asks more carefully:** a list of new web addresses that is too long to show in full is refused instead of being cut; SSH key trust dialogs are rate limited; uninstalling the server part asks in a native dialog first.
- **Web app:** two open tabs no longer overwrite each other's queued prompts, and a retry right after a failed upload does not queue the prompt twice.
- **Smaller fixes:** the hub installer picks the highest bundle version and prints it; Backlog and Linear no longer get a duplicate ticket when recording fails after the ticket was created; the GitLab export script refuses to delete a folder that is not its own previous output.
- **More hardening:** the older apply-and-open-a-pull-request path checks that the repository's origin is the pull request's repository, runs without the repository's hooks, and no longer notifies people named in model-written text; a plugin install from git never downloads LFS content; the web app refuses to pair when the host's certificate differs from the scanned code; ticket provider errors are masked against the exact key before they are stored; the background outcome poller reaches every user; the hub installer accepts names such as `node1.5g.example.com`, and Ctrl-C at its key prompt restores the terminal; a failed in-app rebuild copy puts the previous app back.
- **Four smaller gaps closed:** a confirmation dialog (Bypass, Trust folder, a phone-access switch, Rebuild) that is declined five times within minutes pauses for 10 minutes, so a page cannot keep reopening it; Stop is offered while a Factory run is still being prepared and keeps it from starting; a crash in the web app shows a panel with Reload instead of a blank page; the Linux SQLite compatibility build checks `node-addon-api` against the lockfile and pins `node-gyp` to one release.
- **Twenty fixes in the iPhone app, Loop and the project graph:** Anthropic keys with an underscore are masked; the iPhone approval card shows a whole command; a graph scan no longer follows a link out of the project. On the iPhone: a slow push is not reported as failed, a refusal shows its reason, a message that never arrived is reported, Forget also clears Talk, Tasks and Loop, removed sync data stays removed, a retried prompt is queued once, and a Box outage keeps the sign-in. In Loop: Stop during the last step never ships, Factory steps respect your own protected paths, `{a,b}` and `[abc]` work in path patterns, and Regression fails when its faults folder cannot be read. In the graph: `./a.js` imports reach `a.ts`, and two projects with one folder name stay apart.
- **Loop commands run without an approval dialog:** the host grants a loop's shell commands on its own, so a run or a scheduled run never waits for a prompt. Each run is still tied to the exact commands the host read; a command that changes before its stage starts is refused. The Loop page no longer shows "needs host approval" or Revoke command approvals.
- **One QR scan pairs the iPhone:** scanning the desktop's code pairs both Talk and the Work tab (Execute, Tasks, Loop, Changes); a re-scan after a revoke or the 90-day expiry fixes both.
- **Help & Support, refreshed:** ranked search with highlighted matches and keyboard control, a Home with What's new, Fix a problem and Still need help, an iPhone guide, and topic pages with reading time and previous/next links.
- **Safer agent and server defaults:** the agent asks before `git log/diff --output` and `rg --pre`; web search never falls back to another account when your own key fails; the mail connector refuses every spelling of a private address; the repository indexer's git no longer sees server secrets; a stray file in sync storage no longer stalls publishing.
- **Releases:** promoting a desktop release re-verifies every file's signature; the extension release runs its tests without a write token; the nightly push no longer skips every night and refuses to run without the git hooks.
- **Self-improvement is scaffolded with every new project:** `system/self-improvement/` now includes `manifest.json` and an empty `regressions/` folder, so Settings and the Regression board have a folder to add checks to from the start. `regressions/index.json` records the input folder, output folder and each check file name; the app refreshes it whenever it reads the set. Existing projects get the structure from Rebuild.
- **Desktop build:** the core stage drops dangling Central Skills symlinks (the removed `result-explanation` command) instead of failing the whole app build; valid kit symlinks are kept.
- **Regression reports:** a Loop with a Regression step writes its run report under `llm-doc/regression/` (and the Loop page shows that folder), instead of the generic `llm-doc/loop/runs/` archive. The report lists the regression files that were checked and their results. Like `llm-doc/loop/runs/`, that folder is never counted as a run's change or committed by Ship (host `EXCLUDES`, Ship's `STAGED_PATCH_EXCLUDES`).
- **Factory runs check what they ship:** a step after Verify that writes files (Test gaps, Doc review) makes the checks run again; Plan, Implement and Review are told the Verify command, and a new test that command does not run is a review finding. A fix round sent back by a review that changes no files stops and leaves the findings to you instead of re-running every check.
- **Factory steps can run the checks while they work:** Implement and Test gaps get a `run-checks` tool (up to 5 runs per step) that runs the loop's own approved Verify steps through the app and returns the result, so a failing test is fixed inside the step instead of costing a whole round. The core still has no shell: it only relays the ask and the result (`checkChannel`, `/kb/loop/checks/next`, `/kb/loop/checks/result`, API 181).
- **Loop review model:** Settings → Model routing has a **Loop review** role for the Factory Review and Loop step reviews (API 180). Unset, it runs on Standard, so a cheap coding model no longer judges its own work.
- **Factory is quieter and clearer:** one summary comment per run on the issue (no per-step comments), findings kept in `.factory/FINDINGS.md` instead of the plan, the step review reads the work item and plan, step-review verdicts appear in the run log, and the summary says how many approvals needed a fix round. Review findings only a person can settle are a non-blocking `[decision]`.
- **The Loop keeps running in the background on macOS:** the app window is no longer suspended while hidden, which paused long runs.
- **Loop scheduling is gone:** Loops run only from ▶ Run, a board, the Controller or the run manager. Cron scheduling is an Auto Task feature only; legacy `runsOnSchedule` data is ignored, and the Loop page no longer shows a Schedule tab.
- **Loop schedule removal notice, and Controller Revert:** the Loop page tells a project that had a Loop schedule, once and dismissibly, that schedules were removed; reverting an older Controller change to a loop no longer fails because `runsOnSchedule` differs (it is inert and never written back).
- **A loop with no AI step refuses a task:** a Loop or Controller run with a task on a loop that has only checks (such as Regression) is refused instead of ending "passed" without doing it; the run log no longer shows a stray issue-trail line when the trail is off.
- **Skill kits from just a link:** paste `owner/repo` or any GitHub/GitLab page link; skills are found anywhere in the repository (`.claude/skills/`, `plugins/*/skills/`, a single-skill repo), and a master-default repo updates from its own branch.
- **Controller carries on after a failure:** agent steps are given the run's goal and the earlier steps' results, a run with an agent step ends with a read-only goal check, and a failed step or an unmet goal gets one new plan (checked whole before it runs). A check that cannot run never fails the run.
- **Controller does any kind of work:** a new agent step runs one Chat turn with your switched-on skills and MCP servers (normal Chat approvals, Open chat link), capped by the run's remaining budget (`maxTurnUsd`, API 179). The planner sees Auto Task descriptions, skills, MCP servers and which loops cannot start.
- **Controller is clearer:** "Nothing to run" instead of a false "Refused"/"Waiting for the planner", refusals name the loop to approve with an Open loop button, Run again with the same goal, Auto Task and failed-planner spend are counted, and plan checks catch input-path, routing and new-loop problems before running.
- **Loop runs report the truth:** a held run reaches the Controller as awaiting review, Stop is no longer lost between stages (also over SSH and on Resume), a passed run is not failed by the cost ceiling on its last stage, the last iteration no longer pays for an unchecked repair, a timed-out stage ends the run instead of being "repaired", and a scheduled run during another run waits instead of being skipped.

## [desktop-1.1.0] - 2026-12-11

- **Task is one page:** Auto Tasks and Controller are tabs under Task, with their own remembered page, like Loop and Work.
- **Controller goal intake:** the Controller opens with a read-only Assist Plan talk that ends in a goal brief; `planIntake` turns are clamped by the core (API 178), and "Skip talk" keeps the direct goal box.
- **Controller plans are specific and linked:** plan steps show their title and target, the Plan section expands, and Open loop/Open Factory jumps to the exact loop or Factory card.
- **MCP servers start off:** adding a server never enables or consents it; disabled servers contribute no tool schemas or chat tokens.
- **MCP catalog and sign-in:** ComfyUI and Blender are one-click entries; remote MCP servers can sign in through the browser, with tokens bound to the server URL and refreshed only for turns that mount MCP.
- **Project-scoped Issues and Gantt:** only repositories cloned inside the open project are shown; a project with none gets a clear linking note instead of another project's issues.
- **Meetings hear the room:** status-meeting agents receive the newest conversation lines, answer in their own voice, and a whole-room question goes round the table once.
- **SSH connector sign-ins work:** Google, Slack, Box and MCP OAuth redirects use the loopback port the app reached the core on, and server-folder writes are refused where the server is installed.
- **Terminal and graph reliability:** terminal output survives a section switch, and graph reads/SSH reads/Graph node details respect the scanned repo and its limits.
- **Security and dependency fixes:** OAuth codes and tokens are kept out of request logs, codegen checks the real repository path, throwaway in-memory secrets cannot touch the real data folder, and cross-spawn/ws/minimatch/serde advisories are resolved.
- **iPhone Talk and sync:** Talk history and offline sync keep the right project and survive backgrounding, and re-pairing clears the previous desktop's snapshot, cache and queue.
- **Push switch is enforced by the core:** with Settings → Repositories → Push off, the core itself refuses
  `git push` from the agent's shell, Loop ship, pull-request dispatch and the Host API `git.push`, not just the UI.
  It is a guard against accidents, not a sandbox: a command that hides `git push` (a script, an alias) is not caught.
- **Largest graph file is a setting:** Settings → Code Graph, 16–400 MB (default 400). The app window parses the
  graph in one piece and cannot hold a much bigger file; a larger value saved by an earlier build is read as 400.
- **SSH server core accepts the desktop's proof only for task runs:** its approval key is stable, so the core itself
  now refuses that proof everywhere except the agent meeting and the Auto Tasks it runs (it was the app alone).
- **Phone terminal honours the Push switch:** Host API `terminal.exec` and `terminal.shell` refuse a `git push` while
  Push is off, like `git.push`. As for the agent's shell, this is a guard against accidents: a shell command that
  hides the push (an alias, `git send-pack`, a script) is not caught.
- **Terminal history survives a section switch:** coming back to a terminal shows its recent output again.
- **Controller-made loops never ship by themselves:** a loop the Controller adds holds its passed runs for a person
  to review; it can change only a stored step's name, and a change too large to revert is refused.
- **Fixed:** the terminal lost its output after switching sections and back, and a terminal hidden during a long
  build could be paused and closed; "Try again" after a refused terminal permission did not ask again; Library →
  LLM Doc opened the wrong file in a project; hub deploy could not find the Ubuntu 20.04 compatible bundle.

## [desktop-1.0.0] - 2026-12-09

- **Zoom:** View → Zoom In (⌘=), Zoom Out (⌘−) and Actual Size (⌘0).
- **Explorer preview tabs can be turned off:** Settings → General → "Open files in preview tabs". Off: a single click
  opens every file in its own tab instead of replacing the last one.
- **Agent meeting and Auto Tasks over SSH:** Live shows the agent meeting when connected to an SSH server (Online
  capture stays on this computer), and the meeting and the Auto Tasks that run in the core now run on the server.
- **Central Skills is installed by default:** the app and the SSH server bundle ship the skills kit, so a fresh
  computer or server has Central Skills without a download. A skills clone you keep in `~/skills` still wins.
- **Light theme:** buttons, disabled controls, checkboxes and icons are readable and consistent across every screen.
- **Fixed:** Skill kits → Update said only "Request failed (UPDATE_FAILED)"; it now says why (uncommitted changes,
  local commits, no network or a missing kit) and what to do.

- **Controller (new screen, desktop):** type one goal and press Start once. The app asks a model for a plan, checks the
  whole plan, and then runs it: loops, Factory runs and Auto Tasks, plus a short list of settings (the loop schedule,
  Auto Task settings, model routing, language and preferences). It never sets secrets, permissions, remote access or
  loop approvals. While a run is going the other screens are view-only, and Stop ends it. Every change is listed with
  its value before and after, and Revert puts back the settings a run changed. It runs only while the app is open. See
  [Use the Controller](docs/how-to/use-the-controller.md).
- **iPhone Talk over the SSH server (ADR 0024):** a Talk tab on the iPhone for general research by voice: tap once,
  speak, hear the answer, and it listens again until Stop. The answer comes from the Claude CLI on the SSH server core,
  so it works with the desktop shut down and needs no API key. The server core now pairs a phone with its redeem key
  on an SSH core (pairing only, nothing else), and its phone listener binds to the server's Tailscale address only and
  refuses other peers. The desktop switch is Settings → Phone and browser → **Phone Talk over Tailscale** (off by
  default; applies at the next server-core start). See [Phone Talk over Tailscale](docs/how-to/connect-over-ssh.md#phone-talk-over-tailscale).
- **Build your own loops from processes:** every Loop step is now a named process (27 of them: checks, tests, code
  graph, refactor, plans, docs, plus a custom command or skill) with what it needs and what it produces. On a loop you
  added, use Add process, Move up/down and Remove; a Structure check on the Steps tab says what is missing (for
  example "Doc Writer needs Doc index before it") with a one-click fix, and ▶ Run waits until the loop can work. Save
  a loop as your own template under ＋ New loop → My templates. Built-in loops keep their structure: duplicate one to
  change its steps.
- **Fixed:** a Refactoring or Test Growth loop added from ＋ New loop ran without its step-by-step engine and lost its
  plan checks; Test Setup's new test files were undone by the protected-file check.
- **Status meeting:** Live now has two tabs: Online is the capture of a live online meeting, as before, and Agent is a
  meeting room for the open project. The setup is at the left (project, agents, model, voice, and who is in the room)
  and the chat is at the right. You run the meeting: nothing happens until you press Start, and an agent speaks only
  when you call it, by name ("Docs agent, …" or "@code …"), with its Ask button, or by asking about its area. When it
  is not clear who is meant, the Moderator asks you. Four agents (Docs, Code, Graph, Self-Heal) answer from checks the
  app runs itself at that moment: uncommitted and unpushed work, dead documentation links, a code graph older than the
  code, open Self-Heal incidents. A reply starts with the agent's name and its status, and shows its evidence. In the
  room, an agent's icon changes colour on its turn: amber while it works on the answer, green while the answer is read
  aloud. Choose who attends: remove an agent, or add one of your own for a folder of the project (New agent). Choose
  who moderates (Moderator: Agent or You). The app's Moderator runs the meeting: after Start it asks every agent in
  turn and then closes the meeting; your own question stops the round and keeps the meeting open. As the Moderator
  you open the meeting and call the agents under that name, and the app's own Moderator stays silent. On a Mac, Speak starts macOS Dictation in the message box, so you can talk
  instead of typing. Replies are read aloud, the name first, with a Sound switch and a volume control; choose each
  speaker's voice under Settings → General → Meeting voices. End the meeting and press Save to Library to keep it;
  nothing is saved otherwise. The one-shot meeting stays as an Auto Task ("Repo Status Meeting"), so it can run on a
  schedule. Choose the model under Settings → Model routing → Status meeting: the meeting uses that model only, and
  when the model cannot be used the agent reads out its facts instead.
- **Fixed:** an Auto Task that runs in the core (a review, Source Update, the status meeting) was cut off after 30
  seconds; it now gets the time its task allows.

## [desktop-0.1.1] - 2026-12-04

- **Loop page, one layout for every loop:** a header with the loop's name, badges (Built-in or Custom, Primary,
  Scheduled, Check only), its goal and the Run and Save buttons, which stay in view while you scroll. Below it the
  same tabs for every loop: Overview (description, how it runs, environment), Input (what each run works on, folder,
  scope), Steps, Settings (run size, limits, review and delivery, safety), Schedule, Output and Improvements. Each step
  is edited in the same four groups (Basics, What it runs, Behaviour, Lessons), with previous and next buttons.
- **No account to create on the desktop:** the app signs in to its own local core (or your SSH server) by itself, so
  there is no account screen on first run. The Chrome extension connects with a short code from Settings → Phone and
  browser → Chrome extension → Connect Chrome extension, instead of your password. Password sign-in is still there for existing accounts.
- **Licences:** every bundled package now ships its licence text in the app.

### First launch on Windows

Windows shows "Windows protected your PC" because the installer is not signed. Click **More info**, then
**Run anyway**. To check the file first, compare its hash with `SHA256SUMS` from this release:
`Get-FileHash .\LLM-IDE_0.1.1_x64-setup.exe -Algorithm SHA256`.

## [desktop-0.1.0] - 2026-12-04

The first release of the LLM-IDE desktop app for macOS, Windows and Linux.

- **One app for your AI meeting and coding work:** the Library (meetings, notes and connected sources), chat with
  Claude in your projects, the Explorer with a code assistant, Issues and Gantt, the Loop for multi-step tasks, and
  Self-Heal. Everything runs on your computer; the app starts and stops its own local server.
- **macOS** (Apple silicon and Intel): signed with a Developer ID and notarized by Apple, so it opens without a
  warning.
- **Linux:** a `.deb` package and an AppImage.
- **Updates:** the app checks once a day and always asks before installing. Every update is signed, and the app
  refuses one whose signature does not match. You can turn the check off in Settings, Updates and About.
- Sign in to Claude with `claude login` (Claude Code), or add your own API key in Settings.

### First launch on Windows

Windows shows "Windows protected your PC" because the installer is not signed. Click **More info**, then
**Run anyway**. To check the file first, compare its hash with `SHA256SUMS` from this release:
`Get-FileHash .\LLM-IDE_0.1.0_x64-setup.exe -Algorithm SHA256`.

## [2.3.0] - 2026-12-03

### Safety and self-improvement (2026-12-03 review)

- **Chat reads stay in the project.** In every mode, the chat's file reads and searches are limited to the project's folders (and a loaded plugin's own folder) and skip secret files such as `.env` and SSH keys. A shell command that names a path outside your trusted folders asks first.
- **Self-Heal is stricter and measured.** A fix can be applied only if that exact patch passed the regression check and it changes no build or CI file. On macOS the check runs in a sandbox that can write only to its own worktree and cannot read your SSH, cloud or Keychain folders. A problem that returns after a fix counts as a spent attempt and goes to you after three. Settings shows how many fixes held, came back, or need a person, and warns when a fix changes no test. A Loop on the app's own checkout that ends on a failing check is recorded as an incident.
- **Email and Slack past the 200-message limit:** "fetch again" now brings in the older messages that were skipped.
- **Box:** a file whose download fails for a moment keeps its place in the search index.
- **Captions:** a caption line that could not be sent is sent again while it is still on screen.
- **Loop over SSH:** Stop pressed before a server step has started now stops it; a busy server no longer cancels healthy steps after a minute.
- **Server Stop and Restart** in Settings wait while a Loop run is in progress.
- **Phone reconnects:** bad device tokens lock out only the address that sent them, not every phone.
- **Clean-up:** recordings the desktop never confirmed are removed after 7 days; empty worktrees left by runs that ended early are removed in the background.
- **GitHub/GitLab sign-in on token save** is skipped on a core with more than one account.

### Desktop: simpler Connect to SSH server

- One **Connect** button replaces Test then Connect. The dialog shows its steps (checking the server, the facts box, installing or updating the server part, starting and connecting) and shows an error under the step that failed.
- The restart into SSH mode asks first only when Loop work is running or queued on this computer; otherwise Connect switches by itself.
- **Take over**: when Connect finds a server part that this desktop's session record does not own (for example after its app data was reset), the dialog explains it and offers Take over, which stops that server part and continues the same Connect. It never happens without the click, and the host key is still checked.
- A server is added to the recent list as soon as its host key is trusted or its check works, so a later failure no longer loses it.
- Optional **Remember password in Keychain** (off by default): the password goes into the existing single secrets Keychain item, the window never receives it back, a remembered server connects in one click from the list, and Forget or unticking removes it.

### API v162: removed chat routes and desktop Remote screen

- `POST /chat` and `POST /code-assist` now answer the generic unknown-route 404 (they answered 410) (`SERVER_API_VERSION` 162).
- The desktop **Remote** screen is gone from the navigation. Remote **server** mode in Settings is unchanged, and the web app and iPhone still reach a host over Host API v1 (guide: `docs/how-to/remote-project-host.md`).
- In SSH server mode the desktop host now refuses the Loop, graph and notes host commands instead of running them against the local machine.
- The hub check reports `not_a_hub` when `/health` lacks `status`, `checks.db` or `apiVersion`, so a plain web server is no longer mistaken for a hub.
- The terminal is refused in Remote-hub mode.

### Desktop: clone and git credential environment

- Repository clones and git credential runs now ignore `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM`, `GIT_CONFIG_PARAMETERS`, `GIT_ASKPASS` and `GIT_DIR` from the inherited environment. Proxy or CA settings supplied that way no longer reach clones; put them in the repository or user gitconfig file instead.
- The SSH helper now reports a sanitised folder display name (control characters removed, capped, `project` when nothing is left), the same one the desktop shows for a local folder.

### Loop: Refactoring area roadmap

- Pointed at a whole repository, the Refactoring loop keeps an area roadmap (`REFACTOR-AREAS.md`), plans batches for one area at a time and re-plans into the next area within the same run; "Steps per run" (1–50) now applies to the Refactoring and Test loops. Guide: [Loop Engineering](docs/explanation/loop-engineering.md#the-refactoring-area-roadmap).

### Loop: Test step plan

- A worktree run of the Test loop now divides the repository at plan time into one step per untested source file (`llm-doc/loop/test/TEST-PLAN.md`, `### T<n>` steps) and runs one step at a time through the shared step driver; "Passes per run" becomes "Steps per run" for it. Guide: [Loop Engineering](docs/explanation/loop-engineering.md#the-test-step-plan).

### Loop: Work and Approval switches

- Every non-Factory loop has **Work** (`workMode`: everything it finds, repeated as passes up to `maxPassesPerRun`, or one item you name at ▶ Run) and **Approval** (`reviewMode`: AI, or hold the finished run for you) in its settings. Guide: [Loop Engineering](docs/explanation/loop-engineering.md#work-and-approval-the-two-process-switches).

### API v150: Loop self-improvement

- **A loop now learns from use** (`SERVER_API_VERSION` 149 → 150). The core records signals (run finished, loop edited,
  sent back, human review, output edited, improvement outcome), and the desktop app reviews them (through the read-only Loop agent) every N finished runs (default 5) or on
  **Review now**, offering evidence-backed proposals in a new Improvements panel on the Loop page. You accept, reject or
  undo each one; nothing applies on its own. Guide: [Loop Engineering](docs/explanation/loop-engineering.md#self-improvement).
- New routes `POST /kb/loop/improve/signal`, `/state`, `/proposals` and `/decide` (feature `auto_tasks`, migration
  `0078_loop_improve.sql`). `POST /kb/loop/agent-run` accepts `readOnly: true` (Read, Glob, Grep only).
- New stage field `promptAddendum` ("Accepted lessons") and loop setting `reviewEveryRuns`.
- Changes are allowlisted and cannot weaken a loop's checks; Factory loops accept only the addendum, `maxRepairsPerStage` and
  `stageDelaySeconds`. An applied change is measured over the next 5 runs; a worse result is highlighted with an Undo button.

### API v149: removed endpoints with no caller

- **Removed 31 HTTP endpoints that no client in the repo called** (`SERVER_API_VERSION` 148 → 149): `POST /kb/ingest-code-graph`,
  `POST /kb/ingest-scip`, `GET|POST /kb/agent/personas`, `PUT /kb/agent/personas/active`, `PUT|DELETE /kb/agent/personas/:id`,
  `GET /kb/agent/feedback/by-task`, `GET /kb/agent/generation-library`, `POST /kb/agent/ask`, `GET|DELETE /kb/agent/ask/history`,
  `GET /kb/review/get/:id`, `POST /kb/review/reject`, `DELETE|POST /kb/review/delete`,
  `GET /kb/plans`, `DELETE|POST /kb/plan/delete`, `PATCH|POST /kb/plan-task/update`, `GET /kb/outcomes/stats`,
  `GET /kb/outcomes/task/:id`, `POST /kb/outcomes/retry-failed`, `GET /kb/index/status`, `POST /kb/index/reconcile`,
  `GET /kb/system/status`, `GET /kb/export-all`, `GET /kb/meeting/:id`, `GET /kb/entity/:id`, `DELETE|POST /kb/delete`,
  `POST /kb/connect-tickets-json`, `POST /kb/usage/record`, `POST /kb/custom-providers`, `POST /kb/providers/turn`,
  `POST /code-assist/decision`, `POST /agent-sdk/spike`. They now answer the generic unknown-route 404. `POST /code-assist`
  still answers 410. Kept: `GET|PUT /kb/agent/persona`, `/kb/agent/feedback`, `/kb/agent/feedback/stats`, `/kb/index/scan|search|notes`,
  the other `/kb/usage/*` routes, `/kb/archive-receipts`.
- The `code_graph_3d` feature key stays (desktop toggle and `/health` features) but owns no route now.
- Removed the dead Agent SDK spike engine (`llm_agent/sdk/spike-engine.mjs`), the SCIP connector
  (`connectors/scip.mjs`, `connectors/scip-scanner.mjs`) and the unused `llm_agent/global/compose-prompt.mjs`.

### SSH server mode (desktop)

- **Connect to your own Linux server over SSH**, like VS Code Remote-SSH: the desktop installs the core
  under `~/.llmide-server/` (no sudo), forwards it over one `ssh -L`, and pins the server's host key. Key or
  password login; the password is never stored. Guide: [connect over SSH](docs/how-to/connect-over-ssh.md).
- **Work on server folders**: Explorer, Changes (git) and Terminal run on the server through a static helper;
  deletes go to the server's Trash.
- **Project setup on the server**: New project in the server folder picker, Settings → Project (Paths, Memory,
  Rebuild), repository clone into `code/` (the token reaches only git's environment on the server), and Copy
  server path instead of Reveal in Finder. Existing folders are never set up as projects.
- **Every start opens the local Welcome screen**; SSH lasts for the session you switch into, and **Close
  server** returns to Welcome while the server keeps running.

### Remote server: URL-first connection

- **Settings → Server & Backend → Remote server** is URL-first: enter a running hub's https URL,
  email and password, then Connect / Test connection / Sign out. The host logs in at `/auth/login`,
  stores the refresh token in the OS keychain bound to the URL and optional pin, and shows the
  account role and connection state.
- Public-CA TLS is the default and needs no manual pin; the leaf pin is an optional, explicitly
  trusted fallback. A changed pinned certificate still fails closed.
- Switching back to **Local desktop** is explicit and restarts the core. SSH deploy, update, backup
  and uninstall moved under **Install or manage server over SSH**, collapsed by default.
- `deploy/hub/install-hub.sh` installs a hub on Ubuntu/Debian in one command using the existing
  helper/bundle/unit/nginx flow; the domain is an argument and the model key comes from the
  environment or a hidden prompt (never argv/logs).
- Web pairing accepts a hub's `https://` (or `/app/`) address and normalises it to
  `wss://host/host-api/v1`.
- Docs: [connect to a server](docs/how-to/configure-remote-server.md) vs
  [install a server](docs/how-to/install-a-server.md).

### Shipped in October 2026, by surface

Summary of this month's `feat` and `fix` commits (`git log --since=2026-10-01`), grouped by the surface a
user touches. Detail for individual changes is in the Security, Added, Fixed and Changed sections below.
Maintenance rules: [docs/how-to/maintain-the-changelog.md](docs/how-to/maintain-the-changelog.md).

#### Mac

- Provider catalog in Settings: one Providers list and one Model routing section replace four older sections;
  carried-over keys, needs-review entries, a one-click session router switch and an egress switch.
- Per-chat model routing: route control, chat file mirror, route notices, catalog models in the model picker
  with a tools badge (K1 P6, P6b).
- Live-then-archive: note index reconciler, chat archive with verify-then-purge, delete-everywhere tombstones,
  clear agent history by age, and async quit hooks with a 6 s cap.

#### Server

- Provider catalog, per-user connections, base-URL guard, tool-capable turns on non-Anthropic models through the
  adapter, session token cap and learned per-key limits (API 87 to 93).
- Extensions catalog: install at a pinned commit (per user, default off, consent for executable kinds), GitHub
  source, allowlist `anthropics/*` and `modelcontextprotocol/*`, catalog routes (API 93).
- Core job runner (persisted queue, lane lock, cancel, process-group kill; migration 0055) and chunked note-index
  scan (`POST /kb/index/scan`, migration 0050).
- Agent SDK signals surfaced (retry, rate-limit, permission, refusal, thinking), `fallbackModel`, sandbox options.
- `/code-assist` and `POST /chat` answer 410; `POST /kb/complete` added.

#### Extension

- The side-panel chat is a live client of the v2 engine; no workspace path needed.
- A capture draft is kept only until the Mac acknowledges it; verified legacy copy to the Mac.

#### Desktop (Tauri, Phase 0 spike, not a product build)

- Spike app with Mac-matching shell and generated design tokens, WebGL graph, Monaco editor, xterm over a Rust PTY
  with credit-based flow control, chat stream replay, packaged Node core, and bench runner.
- Security: least-privilege capabilities with a gate, `read_graph_file` limited to the project root, pinned
  DOMPurify 3.4.17, no bundled SDK `claude` binary at staging.
- CI: `make test-desktop`, `desktop-ci.yml` (macOS, Windows, Linux) and an unsigned manual `desktop-release.yml`
  draft. No signed or distributable desktop build exists yet.

#### Mobile (iOS)

- Tab shell with Chat first and a Project tab (Files, Issues, Source Control, Self-Heal sections), project
  switcher, Activity tab with unread badge, usage and limits screen, Doc Gen / Visual and a Docs browser.
- Permission card for tool and edit requests; only the features the paired Mac serves are shown; reconnects back
  off while the Mac throttles auth.

### Security

- **Review items keep only the fields their kind uses, and no credentials at any depth.** `POST /kb/review/submit`
  now stores a per-kind whitelist of payload keys (dispatch: target, planId, taskIds, config, items; codegen-apply:
  repoPath, taskId, files, tests, summary, pr, allowedRepos) and strips token / apiKey / secret / password /
  credential / auth / bearer keys recursively; unknown payload keys are no longer stored or echoed. Migration 0045
  scrubs existing rows. Rejecting a review item now requires it to be pending (409 `REVIEW_NOT_PENDING` otherwise).

### Added

- **API v78: `GET /kb/meeting/:id?include=transcript`.** The meeting record gains an opt-in `transcript` field. The default response is unchanged. The Mac's Doc Gen uses it to read the transcript; `SERVER_API_VERSION` 77 → 78.

- **API v76: four served routes added to the endpoint roster.** `/kb/issues`, `/kb/export-all`, `/kb/live/:id/stream` and `/kb/email/classify` were answered by the server and called by clients but missing from `ALL_ENDPOINTS`, so `/health` did not advertise them. No request or response change; `SERVER_API_VERSION` 75 → 76.

- **Measured context split per v2 chat turn (API v77, migration 0044).** `turn_composition` now records the
  approximate tokens (chars / 4) of the system append, skill text, llmide tool definitions, the
  `<<<LLMIDE_CONTEXT>>>` fence (memory and skills parts), and this turn's tool-result text, plus the SDK's own
  end-of-turn context categories (system prompt, system tools, MCP tools, memory, messages). Read it per user
  with `GET /kb/usage/turn-composition?limit=`. Read-only; no model calls.
- **Warm CLI pool for the chat mode classifier.** On subscription (CLI) installs the auto-mode classifier
  no longer pays a cold `claude` start on every turn: one idle `claude -p --input-format stream-json`
  child is kept for the classifier's exact argv, user and env, answers one prompt, and is replaced
  after use. It dies after 2 min idle, is never started when free memory is under 1 GiB (on macOS,
  free + inactive + speculative + purgeable pages from `vm_stat`), and is flushed on shutdown, logout,
  SDK/plugin update and MCP consent revoke. Measured 2026-10-16: the same classifier call went from
  7.0 s to 2.6 s warm (about 4 s saved per turn); the idle child holds about 210 MB. Env:
  `LLMIDE_WARM_CLI=0` disables it; `LLMIDE_WARM_CLI_MAX`, `LLMIDE_WARM_CLI_IDLE_MS`,
  `LLMIDE_WARM_CLI_MIN_FREE_BYTES`.

- **Image tier + Image generation role (Settings → Tiers & Roles).** A fourth tier, **Image**, holds an
  image model from OpenAI (`gpt-image-*`, `dall-e-3`) or Google (`gemini-*-image-preview`) using the keys
  Model Providers already has; the new **Image generation** role (group "Media") is the only role that can
  pick it, and it is never Standard. Settings-only for now: no feature generates images yet, so the row
  says so, and neither the tier nor the role is sent to the server (no API version change).

- **Premium Refactoring loop, code graph 1.1, kit pin.** The Refactoring loop
  now plans, applies and verifies against the code graph. With a runner it runs
  thirteen stages: structure detection, a native `codeGraph` snapshot taken once
  per run (`llm-doc/loop/refactor/GRAPH.md` and `graph/before.json`), a test map,
  a plan checked for `Files`, `Expect` and `Tests` per batch, test writing for the
  next batch's gaps, a baseline test run that is never repaired, the apply stage,
  the test run, the ledger, and a `codeGraph` verify that compares structural
  counters (files over 500 lines, file cycles, max fan-in, average and total LOC,
  llm-ide boundary warnings) with each batch's `Expect:` counter. A failed rescan
  fails the attempt rather than comparing a stale graph. Stages gain
  `allowsRepair` (a blocking failure with it off ends the run). Graph `graph.json`
  is version 1.1: it adds file-level `calls` and `files[].role`, so Swift gets dependency data, and is
  a strict superset of 1.0. Saved Refactoring loops upgrade in place. The kit
  `refactor-planner`, `refactor-apply` and `test-gap-writer` skills are at version 1.1.0 in the kit's `registry.yaml` (pin 146ea8c).
  Downgrade note: builds older than this read `.codeGraph` stages as unsupported
  and leave them untouched; graph.json 1.1 is readable by 1.0 readers.
- **Test loop upgrade: structure, code-graph test map, test writing and regression faults.** The Test loop is no
  longer just the detected command. New native stage kind `testMap` (`structure` | `map` | `ledger`) detects the
  test roots, ranks untested functions from `system/graph/graph.json` (file-level fallback), and records a
  per-test ledger; two kit skills (`test-structure-setup`, `test-gap-writer`) set up a missing runner and write
  tests for the top gaps, under guards that let them create only test files. A test that newly fails becomes a
  `test:<id>` fault with a single-test verify command, and a test that passes again marks it fixed. Detection
  now also covers `go.mod` and `Cargo.toml`; outputs are under `llm-doc/loop/test/`; the run summary shows the
  untested-function change and new faults. Saved Test loops are upgraded in place by revision (a "Test Growth"
  template mirrors the loop). Downgrade note: builds older than this read `.testMap` stages as unsupported and
  leave them untouched.
- **Decisions role + Jev provider + `decide` agent tool (server API v73).** The new `decide` tool makes
  calibrated yes/no, pick-one or score decisions about material the agent already has, returning
  probabilities and confidence (`{ engine, model, answers, fallback? }`, one answer shape whichever engine
  answered). It runs on Jev (jev-ai.pro, vault `jev.apiKey`) when the `decisions` tier role points at a Jev
  tier, otherwise on the role's LLM; a transient Jev failure or an over-size request falls back to the LLM
  and says so. Jev is decision-only: every chat/completion path refuses it, and a Jev tier on any other
  role reports `decision_only` and keeps that role's default. Tool schemas may now declare `type: object`.

- **iPhone app redesign + much more from the Mac.** Chat is the first screen; project work lives in a
  Project tab (Explorer, Auto Tasks, Loop, Docs, Files, Git, Issues, Self-Heal) with a project switcher;
  a new Activity tab mirrors the bell; Settings has Usage & limits. The phone can run Doc Gen / Visual
  (saved to `llm-doc/generated/`), browse `llm-doc/`, read project files and git status/diffs, read issues,
  review Self-Heal proposals, and answer tool/edit permission prompts.
- **Settings → Mobile Control → Phone access.** Every capability that edits files, posts as you or
  approves a tool (apply/discard Self-Heal fixes, comment on issues, approve tool requests) is a Mac-side
  switch, **off by default**; read-only/reversible ones (files, git, issues, project switch) default on.
  The Mac re-checks the switch on every request and tells the phone when one changes.
- Wire protocol: `Connected` now carries `protocolVersion` and `capabilities`, and `mac_capabilities` is
  pushed when a switch changes, so a phone only shows what its Mac serves. New message families are
  additive; an older Mac or phone ignores them.
- Phone reads are bounded and safe by construction: paths resolve inside the project (symlink targets
  are re-checked), dotfiles/secret names/PEM keys are never shown, git runs with literal pathspecs and no
  textconv/fsmonitor, and all redaction is line-bounded (`PhoneRedaction`).

### Fixed

- **Local clones ignore inherited Git config.** A local clone now drops inherited `GIT_CONFIG_*` environment
  pairs before it runs `git`, so settings in the launching shell cannot change how a clone runs.
- **Remote hub deploy helper, container pass (2026-11-08).** A privileged Ubuntu 24.04 run found and
  fixed the blockers this path had only been tested against with fakes: the `env` stage rejected every
  real env on GNU grep (`\r` read as a literal `r`) and skipped a final line without a newline; the
  `bundle` stage extracted the staged node 0700 via `umask 077` and then could not run it as `llmide`;
  the helper wrote a stale, unhardened unit and `start` swallowed the failed `enable` (the unit had no
  `[Install]`); `uninstall` exited inside `conf()` when `core.env` was missing, leaving the root helper
  and its NOPASSWD grant behind; and a rejected first vhost stayed in `sites-enabled`, breaking later
  `nginx -t` runs. Regression coverage is `desktop/scripts/helper-temp-root.test.mjs`.
- **System review 2026-10-24 fixes.** Box re-index swaps rows in one transaction and pages the ingest
  (a large folder no longer leaves the index empty); saved bash prefix rules never skip the prompt for
  commands that name a sensitive path; the Loop agent-run rate limit can't be skipped with a query
  string; account deletion removes agent sessions, code graph, session memory and tool-permission data;
  `/kb/dispatch` is pinned to the approved destination (409 `REVIEW_CONFIG_MISMATCH`); the iPhone backs
  off instead of reconnecting in a tight loop while the Mac throttles pairing; the editor keeps unsaved
  edits when the file changed on disk; project export no longer stamps a foreign repo's README; a
  superseded backend child's exit no longer disturbs its successor; caption capture starts only in the
  active meeting tab, and Stop from a second panel window saves the transcript.

- **`search-kb` no longer hides the open workspace's code.** Code hits were scoped to the workspace
  only after fetching the top 40 rows across every indexed repo, so other repos filled the window:
  on a real 5-repo index, 6 of 30 probe queries returned 0 code hits while matches existed. The
  scope (`codeRoot`) is now applied in SQL before the LIMIT, and also reaches the Loop's internal
  agent and plugin subagents granted `search-kb`. `truncated` is now true only when more hits exist.

- **Code index rows of deleted or moved repos are pruned at server start.** Nothing removed them
  before: on a real KB 97% of code rows pointed at folders that no longer existed, and planner
  grounding cited deleted files in 49 of 50 code references (0 of 42 after). Only a definite
  "does not exist" prunes (a permission error or an unmounted `/Volumes` drive keeps the rows); a
  pruned project is re-indexed when it is opened again. The one-time prune of rows indexed before
  migration 0037 took 40 s (past the Mac app's 20 s `/health` deadline); it now takes about 2 s.

- **Plugin subagent tool grants now work.** A subagent's `allowed_tools` (e.g. `[search-kb]`) never
  actually reached its loop — every granted tool answered "Unknown tool". Granted tools are now callable;
  `decide` can be granted the same way (`allowed_tools: [decide]`).

### Changed

- **Token usage bounded and metered (2026-10-24).** The live ledger showed 99.6% of recorded tokens in a
  few long v2 chat turns (one Opus turn re-read 10.4M cached tokens) and Auto Tasks running the `claude`
  CLI 15–47 times a day with no turn cap and no token metering. Now: a per-turn budget stops a chat turn
  past 2M processed tokens (input + cache, subagents included) with a "say continue" notice
  (`LLMIDE_V2_TURN_TOKEN_BUDGET`, 0 = off); auto-compaction defaults to 160k (200k on `[1m]` models;
  `LLMIDE_V2_AUTOCOMPACT_WINDOW`, 0 = SDK default); the ledger now records real output tokens and API-call
  counts (output came from `message_start`'s placeholder). Claude Code Auto Tasks run with
  `--output-format json` and `--max-turns` (30 for review/doc/issues, 120 for implement) and record their
  tokens; scheduled review-code/review-doc runs are skipped when HEAD and the composed prompt are unchanged
  since the last successful run. Mac chat tests no longer write sessions into the real Application Support.

- **Review credentials stay out of the database (API v75).** Tracker and GitHub tokens are stripped from
  review payloads before they are stored (migration 0042 scrubs existing rows) and resolved from the
  vault, a submit-time in-memory hold (24 h), or the approve request. A missing credential answers
  422 `CREDENTIAL_REQUIRED` and leaves the item pending. A `codegen-apply` review with `pr.ghRepo` now
  opens a draft PR whenever the vault holds `github.token`. Saved bash rules no longer cover commands
  with an unquoted glob or `$`; those ask every time.

- **Test loop follows the company test guideline (Mac).** TEST-MAP.md sorts untested files by the code
  classification matrix (Unit-test candidates, Integration-test candidates, Refactor first, Not tested by
  policy), and Test Write takes the first unit-test candidate and writes business-behaviour tests through
  public calls only (not one test per function, no private members or internal state, inputs built in
  memory, only external boundaries mocked). Test Setup creates the layered Python layout (`tests/unit/`
  mirroring the source, `testpaths = tests/unit tests/integration`) and never creates empty folders or
  files; a layered root's suite command skips `tests/performance`, and `analysis/` is never a test target.
  Test Map Check is advisory: coverage counters are reported, not enforced. A new advisory **Test Prune**
  stage lists tests worth deleting in `llm-doc/loop/test/TEST-PRUNE.md` and never deletes anything; the
  Test Map stage editor offers **Prune** for custom loops. Saved Test loops gain Test Prune on load, and the
  Test Setup, Test Write and Refactor Setup prompts move to revision 2 only where the user never edited
  them (an edited prompt shows "update available"). The loop's goal and acceptance criteria, which the
  repair agent reads, now name behaviour (green suite, outputs asserted through public calls, a `Covered:`
  line) instead of a falling untested-function count; unedited saved texts are brought forward. The
  Refactoring loop's Refactor Test Write prompt (revision 2) secures one end-to-end before/after test
  first, then pins each listed file's outputs through public calls. The kit's `test-gap-writer` and
  `test-structure-setup` skills were updated to the same contract.

- **Settings: tiers replace the default provider (Mac).** Model Providers now only connects providers
  (keys, Check CLI, readiness); the ◉ default, the Default model and the Planning / Coding / Reviewing /
  Documents model pickers are gone, and so is Custom Providers' "Code Assistant provider" picker. Tier
  Routing is now **Tiers & Roles**: **Standard** is required and is the default for new chats (choosing a
  custom provider as Standard is how chats use it, on Standard's model) and for Loop, Auto Tasks and Quick
  chat when left unset — a custom Standard those roles can't run (e.g. Auto Tasks need a local CLI) is
  skipped, and Settings names what runs instead. The shared Custom (OpenAI-compatible) endpoint stays
  selectable as Standard; it runs only on the Mac, so server roles on its tier keep their built-in default.
  The four chat modes are roles that pick a tier, used only in chats on that tier's provider. Server roles
  left unset keep their built-in default. Existing settings migrate once at launch with no change in what
  chats or Mac roles run: Standard is built from the old default provider + model, and a composer already
  on a custom provider stays on it (Settings shows "New chats still use …" until you choose Standard).
  One exception: if Standard was already set to a custom provider AND the composer was already on that
  same provider, that Standard is in effect, so Loop, Quick chat and the phone now follow it too.
  A model picked in the chat composer no longer changes the default: it overrides Standard in the composer
  until Standard or a chat role changes, and the phone and quick chat follow the Quick chat role (or Standard) instead of the last composer pick.
- Server `runClaude` now honours an explicit `custom:<id>` provider for EVERY caller, not only tier
  routes: a composer chat on a custom provider whose model id looks like Claude (`claude-*`) now runs on
  that custom provider instead of being re-derived to Anthropic from the model id.
- Tier routing (API v67): a tier on OpenAI/Google without an API key is unusable and keeps the role on
  its default (it used to fall back to the codex/gemini CLI); `GET /kb/routing-tiers` reports per-tier
  usability; the Mac app routes nothing on a server older than v67.
- Tier routing (API v68): subscription providers work as tiers. A tier on OpenAI/Google without an API
  key runs on the logged-in `codex`/`gemini` CLI when it is installed — with the routed model passed
  (`-m`) and, when no project workspace is involved, in an empty private temp directory (codex
  read-only) instead of the server's own directory. `GET /kb/routing-tiers` adds `via: key | cli` per
  usable tier, shown next to each tier in Settings → Tier Routing.
- Tier routing (API v69): a subscription tier must pass a CLI health check (`codex --version` /
  `gemini --version`) before it is used, and a routed call whose provider fails (CLI broken or logged
  out, auth/network failure) is retried once on the role's default and that route is skipped for ~10
  minutes; the Mac's quick chat, phone chat and Loop replay likewise retry once without the route.
  Keyless codex/gemini routes are never used for Internal or Pipeline roles (untrusted email/connector
  text; plan/code output goes to issue trackers). CLI error messages name the right login command
  (`codex login`, `gemini`) and no longer show stack traces or file paths. Usage rows recorded as
  `cli-default` (the CLI ran its own default model) do not count against same-provider quota chains.
- Tier routing (API v70): the streaming Code Assistant now tells the Mac when a routed provider cannot
  run, so the quick chat, menu bar, sheet and phone chats retry once on their default (only if nothing
  had started yet). A routed plugin subagent inside the Code Assistant now gets the same one-time
  fallback. A temporary provider error (rate limit, 5xx, network) skips the route for about a minute,
  not ten; failures are tracked per model, so one bad model id no longer disables the provider's other
  tiers; a usage-limit pause on a routed provider uses the default. Summaries and email classification
  report the model that actually answered.
- Tier routing: a routed chat whose provider's API key was revoked, or whose custom provider was
  removed or disabled since the Mac last checked, now retries once on its default too; the
  "thinking…" status line no longer blocks that retry. Settings says a failed route is "retried
  automatically shortly" instead of promising ten minutes.
- Loop reliability (Mac app). Loop agent runs are headless and confined to the
  run's git root; a stage whose agent call errored ends the run `error` unless
  that stage later ran cleanly (a passing verify stage no longer launders it);
  the protected-path guard also checks edits on the throw path; shell stages run
  in their own process group with capped capture; structured per-runner failure
  extraction and a per-stage repair ledger feed the next repair; a flake gate,
  stall/no-progress stops and run budgets bound every run. Loops run on their own
  lane (no longer blocking Auto Tasks) with a crash-safe run journal. New in-app
  **artifact check** stage for the Plan and Doc Optimization loops (follows the
  generate stages' editable Outputs), versioned default stages with "update
  available", and the Loop page now shows and stops runs started from the phone
  or the schedule; a phone Stop also cancels a start still pending.
- **Downgrade note:** `system/loop.json` files written by this build may contain
  `kind: "artifactCheck"` stages and `schemaVersion: 2`. Builds older than this
  one cannot decode them and quarantine the file — upgrade every machine that
  shares a project together.

### Added

- Auto Task per-task settings and prompt templates. Each prompt-driven task's
  detail pane now has a **Settings** card (input path, output path, agent skill
  — paths picked from the project's Library folders and stored project-relative)
  and a **Template** card that selects, edits, renames, duplicates, and deletes
  reusable prompts stored as markdown in `<project>/templates/auto_task/`. An
  **Effective prompt** card shows exactly what the run will send. Cron and log
  sections are unchanged. Templates support `{{INPUT_PATH}}`, `{{OUTPUT_PATH}}`,
  and `{{PROJECT_ROOT}}`. An unconfigured task composes to exactly its previous
  prompt, so the feature is inert until used.
- iPhone control of the above: the Auto Tasks screen's per-task ⚙ opens the same
  settings, and templates can be created, edited, renamed, and deleted from the
  phone. New `auto_task_setup_*` / `auto_task_config_set` /
  `auto_task_template_*` wire messages; the Mac stays the source of truth and
  answers every mutation with a fresh snapshot.
- SCIP code-graph ingestion: `POST /kb/ingest-scip` consumes a Sourcegraph `.scip`
  index (via the local `scip` CLI) into per-user symbol FTS rows + a node/edge graph,
  giving code-sync compiler-derived relationship grounding. Server API version 21.

## [2.0.0] - 2026-11-08

The 2.0 line replaced the Swift Mac app with the Tauri desktop app and turned the core into a
multi-member Team Hub (ADR 0021). Highlights from the 1.0.0..2.0.0 range, grouped by type.

### Added

- Desktop app (Tauri host + React screens) supersedes the Mac app: Library, Chat, Issues, Gantt, Code
  Graph, Doc Gen, Auto Tasks, Terminal, Settings; the host spawns and supervises the Node core.
- Team Hub (ADR 0021): `members` roles (`owner | admin | member | viewer`), `max_mode` and a monthly USD
  cap, invite-only registration, `team.yaml` as the authoritative assignment file, and route authority
  (`ROUTE_POLICY`) over every HTTP route.
- Project-scoped team roles (ADR 0022): a per-project grant that can only narrow the team role, project
  admin for membership, and a project id on turns and Host API frames.
- Host API v1 (pinned TLS WSS) for the iPhone and web companion: chat, approvals, read and compose
  capabilities, per-device tokens, and `projects.list`.
- Encrypted sync to user-owned storage (MEGA, own-server SFTP, Box): snapshot kinds, device enrollment,
  queued prompts and replies, with a desktop-off read path in the web app.
- Provider catalog and per-user connections (OpenAI, Google, DeepSeek, custom/OpenAI-compatible, GLM),
  provider-adapter turns with tools, and per-role model routing.
- Push notifications (Web Push/VAPID, APNs), Self-Heal capture and the manual fix loop, the SCIP code
  graph, Doc Gen projects and the agent-v2 engine with approvals.
- Node 22 is the supported runtime.

### Changed

- One `make regression` gate for contracts, desktop/ui/web node suites, agent/v2 and graph-kit; generated
  HTTP inventory and OpenAPI snapshots are checked by coverage, never by committing the snapshot.
- Migrations are JS+SQL, append-only, at head 0071; `SERVER_API_VERSION` 126.

### Fixed

- Security hardening across the 2.0 line: disabled accounts are refused on their access token, hub mode
  requires TLS and known projects, stdio MCP servers are refused on a hub, the core receives its secrets
  over stdin (not the environment), and backups run in a read-only child that never leaves a partial
  snapshot.
- Reliability: transcript captures are archived by the desktop host, the outcome poller backs off when
  idle, sync re-uploads only changed kinds, and one semaphore bounds in-flight chat turns.

### Removed

- The Swift Mac app (`mac/`) and the public registration default; the Mac-era `transcripts`/`chatMessages`
  extension storage.

## [1.0.0] - 2026-07-02

### Added

- Visual section in the Mac app sidebar (Data group): three-panel layout
  with the library folder tree (Data + Code), an image viewer with a
  sibling-thumbnail strip (thumbnails decoded off the main thread,
  downsampled via ImageIO), and the shared Code Assistant chat with the
  selected file auto-attached. User-hideable, deep-linkable
  (`?to=visual`), documented in the in-app Help guide.
- Plugin system v1: skills, slash commands, and named subagents.
  Server-side install/uninstall via `POST /auth/me/plugins/install` (zip
  upload) and `DELETE /auth/me/plugins/uninstall/<name>`. Mac UI exposes
  Install-from-zip + per-plugin Uninstall.
- Per-user encrypted credential vault keys (`github.token`, `slack.webhookUrl`,
  etc.) via `POST /auth/me/secrets`. Vault errors return a sanitised
  `publicMessage` to clients.
- `/generate-docx` produces real Word documents via the `docx` package.
  Previously returned a placeholder string with Word's MIME type.
- Generated notes/docs ingested into the KB as `kind: 'doc'` so future
  searches surface them. Per-user ref prefix (`u:<userId>:`) keeps the
  global UNIQUE constraint tenancy-safe.
- Graphify memory inlined into the in-app agent's system prompt when a
  user has registered the corresponding repo path. Allow-list gated
  against `userRepoAllowlist`.
- Search-tenancy enforcement: hydrates plans/tasks/outcomes through
  their own user-scoped tables (was a single meetingMap that dropped
  plan/task/outcome kinds entirely).
- Per-user SSE stream cap (4) on `/kb/live/:id/stream` to bound listener
  + idle-timer slots.
- Rate limit profiles, per-user JTI revocation, refresh-token rotation,
  audit log.
- Opt-in per-route handler timeout budgets for bounded `/kb` POST routes —
  a stuck handler now returns a clean 504 envelope instead of holding its
  slot until the 300 s socket cap.
- HTTP-level test coverage for `/auth/*` routes: register/login,
  refresh-token rotation-on-use, logout JTI + refresh revocation, password
  change, vault secret roundtrip, prefs allow-list, per-IP register rate
  limit.
- Doc→code mention links: backticked paths/symbols in project docs now resolve
  against the code graph's symbol inventory (graph-kit 1.6.0 `DocCodeLinker`) —
  `graph-notes.md` carries real cross-references instead of an always-empty
  section, plus a "Dependency hubs" summary of the most-imported code files.
- Doc routing: `graph-only: true` frontmatter and meeting-style chunks are kept
  in the interactive code graph but excluded from the agent's memory artifact;
  `related-modules:` frontmatter renders a "Doc ↔ module affinity" section so
  the agent knows which docs govern which code.
- `search-kb` is now a first-class Code Assistant tool (previously
  implemented and tested, but never wired into the global agent) — the agent
  can search meetings/decisions/action items directly instead of a costlier
  `ask-internal` round-trip; the base role prompt now states a clear
  preference for it on overlapping trigger phrasing.
- IDF-weighted chat-memory ranking: a query token carried by few stored facts
  now outweighs one carried by most, instead of raw match-count scoring.
- Write-time memory supersede: the fact extractor can identify an outdated
  stored fact (e.g. an npm → pnpm switch) and retire it instead of letting
  both accumulate until FIFO eviction — validated against only the facts the
  model actually saw in its prompt, so it can't invent a removal.

### Changed

- graph-kit bumped to 1.6.0: re-export import edges (including multi-line and
  `export type` re-exports), fence-aware doc parsing (headings/tags/wikilinks
  no longer misread fenced code), multi-word-only title matching and generic-
  tag noise cuts in the doc graph, `graph-only`/`related-modules` routing
  metadata, and the new `DocCodeLinker` API.
- `AutoCodeUpdateService` refactored to use `RepoBackend` so GitHub repos
  participate in the hourly auto-issue → branch → PR flow. GitLab default
  page size set to `per_page=100` to avoid premature pagination cutoff.
- `withTimeout` in the extension's `authFetch` no longer applies the 15s
  default when the caller has supplied its own `AbortSignal`. Long-running
  endpoints (`/generate-plan`, `/kb/connect-git`, SSE streams) keep their
  caller-provided deadlines.
- Search `kind` validation now includes `'doc'`. Unknown kinds fall back
  to no-filter (back-compat) but `'doc'` filters as expected.
- `/health` response trimmed to `{status, apiVersion, uptimeSec, checks}`.
  Verbose fields (`pid`, `env`, `schema`, `endpoints`) removed — operators
  use authenticated `/metrics` for that.
- `SessionStore` annotated `@MainActor` to eliminate torn-read races
  between concurrent token reads and `adopt(session:)`.
- `DeepLinkRouter.pendingTab` is now read-only; callers ack via
  `pendingEvent = nil`. Prevents silent session clobbering.

### Fixed

- Code Assistant no longer collapses every backend failure into the
  generic "The assistant is temporarily unavailable." A server-sent SSE
  `{type:"error"}` event now surfaces its real (already-redacted) reason:
  it maps to a new `APIError.agent` case instead of `.http`, so
  `codeAssistRoundTrip` no longer mistakes it for a transport failure and
  retries on the buffered endpoint (which re-ran the same failing call and
  replaced the reason with the 502 envelope). E.g. an expired Claude CLI
  login now shows "Claude error: …" rather than a dead end.
- Code Assistant prompt-history recall (↑ / ↓) walks through *all* prior
  prompts again. The composer is now backed by an `NSTextView`
  (`HistoryTextEditor`) that intercepts the arrows in `keyDown`; SwiftUI's
  `TextEditor` swallowed them for caret movement once the field had text,
  capping recall at a single prompt. The placeholder is also kept in the
  view tree (opacity toggle) instead of `if draft.isEmpty`, which had
  rebuilt the editor subtree on first recall and dropped first-responder.
- Chat sessions flush synchronously before switching / starting a new
  chat, so the last reply is no longer lost — the `.onChange(of: history)`
  persist is deferred and could miss the final turn on same-runloop
  navigation.
- macOS GUI-launched backend prepends the standard CLI dirs
  (`~/.local/bin`, Homebrew, …) to `PATH`, so the spawned Node server can
  resolve `claude` / `git` / `codex`. Finder/launchd hand the app a
  minimal `PATH` that omits them, which made every CLI-backed AI call fail
  with `ENOENT`.
- `readBody` no longer calls `req.destroy()` before writing the 413
  envelope; clients now receive proper "Request body too large" instead
  of hanging after `100 Continue`.
- `FolderIndexer.fullScan` serialised via `NSLock` to prevent reap-step
  deleting rows another in-flight scan just inserted.
- `MeetingFileStore.Handle` gains an idempotent `close()` + `deinit`
  fallback to plug FD leaks on partial-recovery throws.
- SSE counter rollback math: no longer permanently consumes a slot on
  initial-write failure.
- `unhandledRejection` no longer calls `process.exit(1)` — logs and
  continues. Eliminates a DoS vector from any dangling Promise.
- `authFetch` `_refreshPromise` cleared via `queueMicrotask` to close a
  microtask race where a parallel caller saw `null` and proceeded with
  a stale token.
- `setSession` / `clearSession` now reset `_refreshFailedAt` so a post-
  login 401 within 30s isn't gated by a pre-login refresh failure.
- Shutdown cleanup failures (agent stop, rate-limit bucket save) are now
  logged instead of silently swallowed.
- Plugin `agents/*.md` discovery, validation, sandboxed tool whitelist
  (default empty), and `maxIterations` server-side cap of 5.
- Orphan entries in `plugin-state.json` are pruned automatically on
  plugin reload — removed plugins no longer leave dead enable rows.
- Slack webhook URL validated against `hooks.slack.com` host (SSRF gate).
- `project_memory` log line now includes the actual removed-fact text
  (`removedFacts`) alongside a count, not just a bare number — a capture that
  supersedes a stored fact is now forensically debuggable.

### Security

- All vault decryption errors mapped to a generic `VaultError` envelope
  so internal cipher state (blob length, GCM auth-tag mismatch, key
  version) never reaches the client.
- Extension manifest `host_permissions` and `content_scripts.matches`
  narrowed to actual meeting URL prefixes (`/wc/*`, `/j/*`, `/_*`,
  `/v2/*`, `/l/*`). `web_accessible_resources` emptied. CSP `connect-src`
  pinned to port 3456 in production builds.
- Refresh token rotation on use: replay of a previously-rotated token
  returns 401 "Refresh token revoked".
- Plugin install zip pipeline: path-traversal entries rejected
  pre-extraction; staging dir outside plugin root; atomic rename only
  after manifest re-validation; rollback to backup on rename failure.
- Backup SQL (`VACUUM INTO`) now binds the target path as a parameter
  instead of interpolating an escaped string (admin endpoint +
  auto-backup).
- Shared `AuthRedirectGuard` replaces the duplicated GitHub/GitLab
  redirect delegates; both clients strip credential headers on
  cross-host redirects through one audited code path.

## How to read this file

Until we cut tagged releases, every commit on `main` is implicitly part of
`Unreleased`. On the first tagged release we'll cut a `[1.0.0]` heading and
start dating subsequent entries.
