<p align="center">
  <img src="desktop/src-tauri/icons/128x128@2x.png" width="104" alt="LLM-IDE app icon">
</p>

<h1 align="center">LLM-IDE</h1>

<p align="center">
  <strong>Your meetings, sources and code in one local-first AI workspace.</strong><br>
  Capture what was said, plan it in a searchable library, and let Claude review and build the work.<br>
  Nothing leaves your computer unless you approve it.
</p>

<p align="center">
  <a href="https://llm-ide.com/"><strong>llm-ide.com</strong></a> · <a href="https://llm-ide.com/app/"><strong>Open the web app</strong></a>
</p>

<p align="center">
  <a href="https://github.com/dnsmalla/llm-ide/releases/latest"><img src="https://img.shields.io/github/v/release/dnsmalla/llm-ide?filter=desktop-v*&label=release&color=2ea44f" alt="Latest release"></a>
  <a href="https://github.com/dnsmalla/llm-ide/actions/workflows/desktop-ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/dnsmalla/llm-ide/desktop-ci.yml?branch=main&label=desktop%20CI" alt="Desktop CI"></a>
  <a href="https://github.com/dnsmalla/llm-ide/actions/workflows/extension-ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/dnsmalla/llm-ide/extension-ci.yml?branch=main&label=core%20CI" alt="Core CI"></a>
  <img src="https://img.shields.io/badge/platforms-macOS%20%7C%20Windows%20%7C%20Linux-555" alt="macOS, Windows and Linux">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
</p>

<p align="center">
  <a href="https://llm-ide.com/"><img src="https://img.shields.io/badge/Website-llm--ide.com-6E56CF?style=for-the-badge&logo=googlechrome&logoColor=white" alt="Website: llm-ide.com"></a>
  <a href="https://github.com/dnsmalla/llm-ide/releases/latest"><img src="https://img.shields.io/badge/Download-macOS-000000?style=for-the-badge&logo=apple&logoColor=white" alt="Download for macOS"></a>
  <a href="https://github.com/dnsmalla/llm-ide/releases/latest"><img src="https://img.shields.io/badge/Download-Windows-0078D4?style=for-the-badge&logo=windows&logoColor=white" alt="Download for Windows"></a>
  <a href="https://github.com/dnsmalla/llm-ide/releases/latest"><img src="https://img.shields.io/badge/Download-Linux-E95420?style=for-the-badge&logo=linux&logoColor=white" alt="Download for Linux"></a>
</p>

<p align="center">
  <a href="https://llm-ide.com/">Website</a> ·
  <a href="https://llm-ide.com/app/">Web app</a> ·
  <a href="#features">Features</a> ·
  <a href="#download">Download</a> ·
  <a href="#apps">Apps</a> ·
  <a href="#privacy-and-security">Privacy</a> ·
  <a href="#build-from-source">Build from source</a> ·
  <a href="#documentation">Docs</a>
</p>

<p align="center">
  <img src="docs/assets/system-map.svg" alt="LLM-IDE system map: the Library at the centre, fed by meetings and sources, driving planning, automation and code" width="860">
</p>

## Features

| | |
|---|---|
| **Capture** | Live captions from Google Meet, Teams and Zoom, your microphone, email, Slack, Box, repositories and MCP connectors. Everything lands in one place. |
| **Library** | Full-text search across meetings, notes, code and tickets, with summaries, decisions and to-dos pulled out for you. |
| **Plan** | Turn a discussion into issues, a plan and a Gantt chart, with each task's risk explained. |
| **Code** | An Explorer with a docked Code Assistant, a code graph, and changes checked by guardrails before you see them. |
| **Automate** | Scheduled tasks for review, regression and docs; the **Loop** for multi-step work; the **Factory** board that takes an issue to a draft pull request. |
| **Self-Heal** | For developers running from source: the app records its own failures and proposes fixes that pass the full test gate, for you to review and apply. |
| **Anywhere** | Chat, follow runs and approve them from your **iPhone** or a **browser**, paired with your desktop. |
| **Teams** | Run the same core on a server you own: invites, roles, per-project access and monthly limits per member. |

Model calls go through your own Claude account (`claude login`) or your own API key. Other providers can be added in Settings.

## Download

Get the latest version from the **[Releases page](https://github.com/dnsmalla/llm-ide/releases/latest)**.

| Platform | File | Notes |
|---|---|---|
| macOS (Apple silicon) | `LLM-IDE_<version>_aarch64.dmg` | Signed and notarized by Apple: opens without a warning. |
| macOS (Intel) | `LLM-IDE_<version>_x64.dmg` | Signed and notarized by Apple. |
| Windows 10 and 11 | `LLM-IDE_<version>_x64-setup.exe` | Not code-signed yet: on "Windows protected your PC", choose **More info**, then **Run anyway**. |
| Linux (x64) | `LLM-IDE_<version>_amd64.deb` or `.AppImage` | Debian and Ubuntu package, or a single portable file. |

- **Check a download:** each release lists `SHA256SUMS` for every file, plus a software bill of materials.
- **Updates:** the app checks once a day and always asks before installing. Every update is signed, and the app refuses one whose signature does not match. Turn the check off in Settings → Updates and About.
- **First run:** sign in to Claude with [Claude Code](https://docs.claude.com/en/docs/claude-code/quickstart) (`claude login`), or add an API key in Settings. There is no account to create on the desktop: the app signs its own local core in. To use the Chrome extension, open Settings → Chrome extension → **Connect Chrome extension**, then type the code it shows into the side panel.

## Apps

| | Use it for | Get it |
|---|---|---|
| **Desktop app** | Everything: Library, Explorer and Code Assistant, Issues, Gantt, Graph, the Loop, Settings. It starts and supervises its own local core. | [Download](https://github.com/dnsmalla/llm-ide/releases/latest) |
| **Web app** | Chat, history and approvals from any browser, paired with your desktop by PIN. | [Open it](https://llm-ide.com/app/) · [run your own](web/README.md) |
| **iPhone app** | **Ask** (read-only chat), **Execute**, Auto Tasks, the Loop and history. Every start waits for your approval on the desktop. | [Quick start](docs/mobile/quick-start.md) |
| **Chrome extension** | Capture live captions from Meet, Teams and Zoom on the web, and read notes in the side panel. | [Record your first meeting](docs/tutorials/01-first-meeting.md) |
| **Team hub** | The same core on a server you own, always online for every member. | [Run a hub](docs/how-to/run-a-hub.md) · [connect the desktop](docs/how-to/configure-remote-server.md) |

**Phone and browser.** In the desktop, Settings → **Phone and browser** pairs a device for live chat while the desktop is on (PIN and QR code). For when it is off, the **Offline** tab sets up encrypted sync to storage you own (your own server, Box or MEGA), so your history stays readable.

**Integrations.** GitHub · GitLab · Backlog · Linear · Slack · Box · Google (Gmail, Calendar, Drive) · MCP servers · Claude-format plugins.

## Privacy and security

- **Local-first.** Your data lives in a per-user SQLite database on your computer, or on the hub you run. The core listens on `127.0.0.1` only.
- **Your keys, encrypted.** API keys and connector secrets are kept in an encrypted vault.
- **You approve every outbound action.** Pull requests, tickets and messages are sent only after you approve them. A phone or browser can start a run, but the desktop asks you first.
- **Encrypted sync.** Phone and browser sync is end-to-end encrypted, to storage you choose.
- **Signed releases.** macOS builds are notarized by Apple, and updates are verified against a public key [committed to this repository](desktop/release/updater.pubkey).

Details: [architecture](docs/explanation/architecture.md) · [engineering invariants](docs/explanation/invariants.md).

## Build from source

You need **Node 22+**, **Git**, the **[Claude CLI](https://docs.claude.com/en/docs/claude-code/quickstart)** (`claude login`) and, for the desktop app, **Rust 1.90+**.

```bash
git clone --recurse-submodules https://github.com/dnsmalla/llm-ide.git
cd llm-ide
./setup.sh                        # checks prerequisites and installs everything; safe to repeat
cd desktop && npm run tauri dev   # the desktop app; it starts its own core
```

Chrome extension: `cd extension && npm run build && npm run server`, then load `extension/dist/` at `chrome://extensions` (Developer mode → **Load unpacked**). New machine or something failing: [FIRST_TIME_SETUP.md](FIRST_TIME_SETUP.md).

<details>
<summary><strong>Everyday commands</strong></summary>

```bash
cd extension && npm run server       # the core on 127.0.0.1:3456
cd desktop && npm run tauri dev      # desktop app (starts its own core)
make test                            # core tests          make test-desktop   # desktop + Rust
make test-shared-protocol            # iOS wire types      make test-ios-app   # iPhone app tests
make regression                      # the pre-push gate   make lint && make format
make eval MODEL=<id>                 # golden evals against a real model (costs a little)
make docs-serve                      # docs at localhost:8000   make docs-check
```

Agent and developer guide: [CLAUDE.md](CLAUDE.md). Shared agent skills come from the `.skills` submodule: run `bash scripts/install-skills.sh` after a pull. Releases: [how to cut one](docs/how-to/desktop-release.md).

</details>

<details>
<summary><strong>How it fits together</strong></summary>

One Node **core** (`extension/`, pure HTTP on `127.0.0.1:3456`) owns accounts, the knowledge base, AI routing and guardrails. The desktop app starts and supervises it. The extension, the web app and the iPhone app talk to it; phones and browsers use a pinned, encrypted **Host API**. More: [architecture](docs/explanation/architecture.md) · [server internals](docs/explanation/server-internals.md).

```
llm-ide/
├── extension/   the Node core (server.mjs, kb/, routes/, providers/, agents/) and the Chrome extension
├── desktop/     Tauri desktop app (Rust host in src-tauri/)
├── ui/          React screens and the shared kit used by the desktop and the web app
├── web/         browser app             ios_app/   iPhone app (SwiftUI + SharedProtocol)
├── deploy/      team hub installer
├── schema/      wire contracts, model catalog, prompt registry
├── graph-kit/, loop-kit/, .skills/  submodules: graph engine, Loop module, shared agent skills
├── docs/        documentation site      scripts/   setup, generators, gates
└── setup.sh     one-shot install
```

</details>

<details>
<summary><strong>Troubleshooting</strong></summary>

| Problem | Fix |
|---|---|
| "Cannot find module …" or other npm errors | `./setup.sh` |
| "Node.js 22+ is required" | install Node 22+ ([nodejs.org](https://nodejs.org/) or `brew install node`) |
| "cargo: command not found" | install Rust from [rustup.rs](https://rustup.rs), open a new shell, run `./setup.sh` |
| "Port 3456 already in use" | `lsof -i :3456`, stop that process, start the server again |
| Extension won't load or is out of date | `cd extension && npm run build`, then reload it at `chrome://extensions` |
| iPhone tabs missing (Execute, Auto Tasks, Loop) | restart the desktop core and pair the phone again |

More: [FIRST_TIME_SETUP.md](FIRST_TIME_SETUP.md) · [runbooks](docs/runbooks/index.md).

</details>

## Documentation

Everything is in [`docs/`](docs/): tutorials, how-to guides, reference and the design decisions behind them.

| Topic | Read |
|---|---|
| Architecture and invariants | [architecture](docs/explanation/architecture.md) · [invariants](docs/explanation/invariants.md) |
| API | [overview](docs/reference/api/overview.md) · [OpenAPI](docs/reference/api/openapi.yaml) |
| Phone and web | [iPhone quick start](docs/mobile/quick-start.md) · [web app](https://llm-ide.com/app/) ([self-host](web/DEPLOY.md)) · [encrypted sync (ADR 0020)](docs/decisions/0020-box-encrypted-sync.md) |
| Teams | [manage members](docs/how-to/manage-team-members.md) · [project roles](docs/how-to/project-roles.md) |
| Automation | [configure Auto Tasks](docs/how-to/configure-auto-tasks.md) · [Factory demo board](docs/how-to/factory-demo-board.md) |
| Decisions | [docs/decisions/](docs/decisions/) (ADRs 0001–0024) |
| Contribute | [contribute](docs/how-to/contribute.md) · [naming convention](docs/decisions/0016-naming-convention.md) · [project layout](docs/reference/project-layout.md) |

## License

[MIT](LICENSE). The apps include third-party packages under their own licences: see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) and the full texts in [THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md).
