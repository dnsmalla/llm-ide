<div align="center">

<img src="./desktop/src-tauri/icons/128x128@2x.png" alt="LLM IDE Logo" width="110" height="110" />

# LLM IDE

### **The Provider-Neutral AI Engineering Workspace & Meeting Intelligence Suite**

*Autonomous Git-Worktree Loops • Native Rust + Tauri Desktop • Bot-Free Live Meeting Capture • Self-Hosted Team Hub • iOS Over SSH*

<br />

[![Desktop CI](https://img.shields.io/github/actions/workflow/status/dnsmalla/llm-ide/desktop-ci.yml?style=for-the-badge&logo=rust&label=Desktop%20CI&color=0F172A)](./.github/workflows/desktop-ci.yml)
[![Contract CI](https://img.shields.io/github/actions/workflow/status/dnsmalla/llm-ide/contract-ci.yml?style=for-the-badge&logo=checkmarx&label=Contracts&color=0F172A)](./.github/workflows/contract-ci.yml)
[![CodeQL Security](https://img.shields.io/github/actions/workflow/status/dnsmalla/llm-ide/codeql.yml?style=for-the-badge&logo=github&label=CodeQL&color=0F172A)](./.github/workflows/codeql.yml)
[![Linux glibc 2.28+](https://img.shields.io/badge/Linux-glibc_2.28%2B-1E293B?style=for-the-badge&logo=linux)](./.github/workflows/sqlite-linux-compat.yml)
[![Platforms](https://img.shields.io/badge/macOS_%7C_Linux_%7C_Windows_%7C_iOS-6366F1?style=for-the-badge&logo=apple)](#multi-surface-ecosystem)

<br />

[**Quick Start**](#quick-start) &nbsp;✦&nbsp; [**Visual Showcase**](#visual-theme-parity) &nbsp;✦&nbsp; [**Architecture & Flows**](#system-architecture--execution-flows) &nbsp;✦&nbsp; [**Team Hub & SSH**](#remote-ssh--self-hosted-team-hub) &nbsp;✦&nbsp; [**Security**](#cryptographic-security--privacy) &nbsp;✦&nbsp; [**Docs**](#documentation-atlas)

</div>

---

## Why LLM IDE?

Most AI code editors force a compromise: surrender your codebase and prompts to a single vendor's cloud proxy, or cobble together fragile terminal scripts that pollute your active Git branch.

**LLM IDE** (`dnsmalla/llm-ide`) is built from first principles as a **local-first, cryptographically vaulted engineering cockpit**:

| Pillar | What Makes LLM IDE Different |
| :--- | :--- |
| **Provider-Neutral Core** | Bring the local Claude CLI (the default, via `claude login`) or per-user API keys from the encrypted vault across providers under one unified skill and guardrail runtime (`ADR-0026`). |
| **Zero-Contamination Loops** | Autonomous coding tasks run in isolated **Git worktrees** with cached build environments—never dirtying your active editor state. |
| **Bot-Free Meeting Context** | Captures speaker-attributed live captions from **Google Meet**, **Zoom** and **Microsoft Teams** locally via Accessibility & DOM delta engines—zero awkward bots joining calls. |
| **True Multi-Surface Mesh** | Move seamlessly from your **Rust/Monaco Desktop** to a **Chrome Side Panel**, a **Self-Hosted Linux Team Hub**, or your **iPhone over SSH**. |

---

## Visual Theme Parity

Engineered for zero visual drift across **Dark**, **Midnight**, and **Light** workspaces—synchronizing Monaco syntax tokens, xterm.js ANSI palettes, and native window chrome.

| Editor Workspace (Dark) | Midnight Shell |
| :---: | :---: |
| <img src="./desktop/parity/editor-dark.png" alt="LLM IDE Dark Editor" width="100%" /> | <img src="./desktop/parity/shell-midnight.png" alt="LLM IDE Midnight Theme" width="100%" /> |
| **Dark Shell** | **Light Shell** |
| <img src="./desktop/parity/shell-dark.png" alt="LLM IDE Dark Shell" width="100%" /> | <img src="./desktop/parity/shell-light.png" alt="LLM IDE Light Shell" width="100%" /> |

---

## System Architecture & Execution Flows

### 1. End-to-End System Topology

LLM IDE separates high-throughput native OS workloads (Rust) from provider-neutral agent orchestration (Node.js Core Relay) while maintaining strict localhost boundaries.

```mermaid
flowchart TB
    classDef surface fill:#1e1b4b,stroke:#818cf8,stroke-width:2px,color:#f8fafc
    classDef rust fill:#431407,stroke:#fb923c,stroke-width:2px,color:#fff7ed
    classDef node fill:#064e3b,stroke:#34d399,stroke-width:2px,color:#ecfdf5
    classDef infra fill:#0f172a,stroke:#38bdf8,stroke-width:2px,color:#f0f9ff

    subgraph Clients["Multi-Surface Clients"]
        UI["Desktop Shell<br/>(Monaco + xterm.js + React)"]:::surface
        Ext["Chrome Extension<br/>(Side Panel + DOM Captions)"]:::surface
        iOS["iOS Companion<br/>(Voice / Talk / Repo Reader)"]:::surface
    end

    subgraph RustHost["Native Desktop Host (Tauri / Rust)"]
        IPC["Tauri IPC & Human Approval Gate"]:::rust
        WCore["workspace-core<br/>(SCM, FS, Search, Graph, Loops)"]:::rust
        WHelper["workspace-helper<br/>(Isolated Stdio JSON-RPC Worker)"]:::rust
        Cap["Capture Host<br/>(macOS AX Tree + Delta Engine)"]:::rust
        SSHEngine["SSH Engine & Tunnels<br/>(Multiplex, Keychain, TLS Pin)"]:::rust
    end

    subgraph CoreRelay["Core Relay Runtime (Bundled Node.js)"]
        HTTP["Zero-Framework HTTP & SSE Server<br/>(127.0.0.1 + Strict CORS)"]:::node
        Agent["Provider-Neutral Agent Runtime<br/>(Global / Internal Split + Skills)"]:::node
        Store[("SQLite + FTS5 Search<br/>+ HKDF Per-User Vault")]:::node
    end

    subgraph CloudAndHub["Remote & Team Infrastructure"]
        Hub["Self-Hosted Linux Team Hub<br/>(nginx TLS + systemd + RBAC)"]:::infra
        Box["Zero-Knowledge Sync<br/>(Encrypted Box + GitHub/GitLab)"]:::infra
    end

    UI <==>|"Typed Tauri Commands"| IPC
    Ext <==>|"Localhost REST / SSE"| HTTP
    iOS <==>|"Encrypted SSH / HTTPS"| SSHEngine
    iOS <==>|"Project RBAC"| Hub

    IPC --> WCore
    IPC --> WHelper
    IPC --> Cap
    IPC --> SSHEngine
    IPC <==>|"Supervised Lifecycle"| HTTP

    Cap -->|"Validated Transcript Deltas"| HTTP
    HTTP <--> Agent
    Agent <--> Store
    SSHEngine <==>|"Remote Provision & Sync"| Hub
    HTTP <-->|"Ciphertext Blobs"| Box
```

---

### 2. Autonomous Git-Worktree Loop Lifecycle

Background "auto-tasks" execute safely in parallel without interrupting your active editing session. Every loop progresses through deterministic environment hydration, linting, and human-in-the-loop approval before touching your main branch.

```mermaid
sequenceDiagram
    autonumber
    actor Dev as Developer
    participant UI as Desktop / Approval Gate
    participant Loop as Loop Runner (Rust)
    participant WT as Git Worktree & Env Cache
    participant Agent as LLM Agent Runtime

    Dev->>UI: Dispatch Task (Quick-Fix or Guided Plan)
    UI->>Loop: Validate Loop Spec & Acquire Job Slot
    Loop->>WT: Create Isolated Git Worktree (branch/task-id)
    WT-->>Loop: Hydrate Cached Dependencies (env_cache)

    loop Autonomous Execution Turns
        Loop->>Agent: Stream Context, Graph & Skill Guardrails
        Agent-->>Loop: Propose File Edits & Tool Invocations
        alt Restricted Host / Shell Command
            Loop->>UI: Request Explicit Host Approval
            UI-->>Loop: Cryptographically Scoped Approval
        end
        Loop->>WT: Apply Changes & Run Verification / Lint Checks
    end

    WT-->>UI: Compute Clean SCM Diff & Verification Report
    Dev->>UI: Review Diff -> Approve & Merge (or Discard)
    UI->>WT: Apply to Workspace & Prune Ephemeral Worktree
```

---

### 3. Bot-Free Live Meeting Intelligence Pipeline

Instead of inviting third-party recording bots into confidential meetings, LLM IDE extracts live captions locally, deduplicates streaming growth sequences, and indexes speaker turns directly into your workspace memory.

```mermaid
flowchart LR
    classDef src fill:#1e293b,stroke:#94a3b8,color:#f8fafc
    classDef proc fill:#312e81,stroke:#818cf8,color:#eef2ff
    classDef out fill:#065f46,stroke:#34d399,color:#ecfdf5

    subgraph Sources["Meeting Platforms"]
        Zoom["Zoom Client / Web"]:::src
        Teams["Microsoft Teams"]:::src
    end

    subgraph Capture["Local Capture Layer"]
        AX["macOS Accessibility Scraper<br/>(capture_ax_macos.rs)"]:::proc
        DOM["Chrome Extension Scraper<br/>(Snapshot Diff)"]:::proc
    end

    subgraph Engine["Rust Delta & Validation Pipeline"]
        Val["Caption Validator<br/>(Panel & Schema Check)"]:::proc
        Delta["Growth-Sequence Diffing<br/>(capture_delta.rs)"]:::proc
        Arch["Capture Archivist<br/>(Session-Keyed Store)"]:::proc
    end

    subgraph Action["Workspace Intelligence"]
        FTS[("SQLite FTS5 Index")]:::out
        MAgent["Meeting Agent<br/>(Action Items + Code Links)"]:::out
    end

    Zoom & Teams --> AX & DOM
    AX & DOM --> Val --> Delta --> Arch
    Arch --> FTS & MAgent
```

---

### 4. Remote SSH, Team Hub & iPhone Connectivity Flow

Whether connecting to a single cloud VM over SSH or running a multi-developer **Team Hub**, mobile and desktop clients enjoy full parity without exposing unauthenticated ports.

```mermaid
flowchart LR
    classDef client fill:#172554,stroke:#60a5fa,color:#eff6ff
    classDef sec fill:#4c0519,stroke:#fb7185,color:#fff1f2
    classDef srv fill:#022c22,stroke:#2dd4bf,color:#f0fdfa

    Desktop["Desktop App"]:::client
    Phone["iPhone Client<br/>(ADR-0024 / 0025)"]:::client

    subgraph Auth["Security & Transport Layer"]
        Vault["OS Keychain + Askpass<br/>+ Known-Hosts Pinning"]:::sec
        Tunnel["Multiplexed SSH Tunnel<br/>/ Mutual TLS Proxy"]:::sec
    end

    subgraph Server["Remote Linux Target"]
        SSHWorkspace["Remote SSH Devbox<br/>(Live FS + PTY + Git)"]:::srv
        TeamHub["Self-Hosted Team Hub<br/>(nginx + systemd + Project RBAC)"]:::srv
        Backup["Automated systemd Timer<br/>(SQLite Hot Backups)"]:::srv
    end

    Desktop & Phone --> Vault --> Tunnel
    Tunnel -->|"Direct Devbox Mode"| SSHWorkspace
    Tunnel -->|"Multi-User Hub Mode"| TeamHub
    TeamHub --> Backup
```

---

### 5. Zero-Knowledge Vault & Encrypted Cloud Sync

Secrets never sit in plaintext on disk or in cloud sync folders. Every user's credentials and synced archives are isolated via HKDF key derivation.

```mermaid
flowchart TD
    classDef key fill:#422006,stroke:#facc15,color:#fefce8
    classDef mem fill:#1e1b4b,stroke:#a78bfa,color:#f5f3ff
    classDef storage fill:#0f172a,stroke:#64748b,color:#f1f5f9

    Root["OS Native Keychain / Master Secret"]:::key
    HKDF["HKDF-SHA256 Key Derivation<br/>(Per-User & Per-Purpose Scope)"]:::mem

    VaultKey["Provider Vault Key<br/>(Anthropic / OpenAI / Git Tokens)"]:::mem
    SyncKey["Archive Sync Key<br/>(AEAD Authenticated Encryption)"]:::mem

    LocalDB[("Local SQLite Vault Table<br/>(Ciphertext Only)")]:::storage
    BoxCloud[("Box Cloud Sync Folder<br/>(Zero-Knowledge Encrypted Blobs)")]:::storage

    Root --> HKDF
    HKDF --> VaultKey --> LocalDB
    HKDF --> SyncKey --> BoxCloud
```

---

## Multi-Surface Ecosystem

| Capability | Desktop App | Team Hub (Linux) | Chrome Extension | iOS Companion |
| :--- | :---: | :---: | :---: | :---: |
| **Monaco Editor & Multi-Tab Native PTY** | **Full** | — | — | — |
| **Autonomous Git-Worktree Agent Loops** | **Full** | **Remote Execution** | — | **Trigger & Monitor** |
| **Provider-Neutral Multi-Session Chat** | **Full** | **Full** | **Side Panel & Popup** | **Full** |
| **Live Meet, Zoom & Teams Caption Capture** | **macOS Native** | — | **macOS / Win / Linux** | — |
| **Codebase Dependency & Architecture Graphs** | **Interactive + Mermaid** | **Shared** | — | **Read & Browse** |
| **SSH Remote Workspace & Live Sync** | **Host & Client** | **Daemon** | — | **Direct Over SSH** |
| **Project-Scoped Team Roles (RBAC)** | **Auto-Owner** | **Multi-Tenant** | **Synced** | **Full Mode Parity** |

---

## Quick Start

### Prerequisites

* **Rust:** Stable toolchain via [`rustup`](https://rustup.rs/)
* **Node.js:** 22+ (the desktop app bundles its own pinned runtime, `desktop/scripts/node-pin.json`)
* **Git:** `2.35+` recommended for parallel worktree orchestration
* **Platform Libraries:** See [`FIRST_TIME_SETUP.md`](./FIRST_TIME_SETUP.md) for the macOS toolchain setup (Xcode CLT, Node, Rust, Claude CLI).

### 1. Clone & Install

```bash
git clone --recurse-submodules https://github.com/dnsmalla/llm-ide.git
cd llm-ide
./setup.sh   # checks prerequisites, installs deps, stages the desktop core
```

### 2. Launch Development Workspace

```bash
cd desktop
# Starts the Vite frontend, Rust Tauri host, workspace-helper, and Node Core Relay
npm run tauri dev
```

### 3. Build Signed Production App

```bash
npm run build
npm run tauri build
```

> **macOS Signing & Notarization:** Detailed Apple Silicon / Universal packaging, nested Node entitlements, and `minisign` auto-updater workflows are documented in [`desktop/RUN-ON-MAC.md`](./desktop/RUN-ON-MAC.md) and [`desktop/PACKAGING.md`](./desktop/PACKAGING.md).

---

## Remote SSH & Self-Hosted Team Hub

Deploy a private, multi-user **Team Hub** on any Ubuntu/Debian server in under two minutes—complete with `nginx` reverse proxy templates, `systemd` service supervision, `logrotate`, and scheduled database backup timers:

```bash
# On your target Ubuntu / Debian VPS
sudo bash deploy/hub/install-hub.sh
```

* **Project-Scoped Roles (`ADR-0022`):** Granular owner, maintainer, and reader access controls per repository.
* **SFTP & Sync Verification:** Built-in drift and sync health checks in [`deploy/vps/check-sync.sh`](./deploy/vps/check-sync.sh).
* **Full Server Documentation:** Read [`deploy/vps/README.md`](./deploy/vps/README.md) and [`docs/how-to/install-a-server.md`](./docs/how-to/install-a-server.md).

---

## Cryptographic Security & Privacy

Security is enforced continuously as a **CI-gated engineering contract**, not an afterthought:

* **Strict Loopback Isolation (`ADR-0004`, `ADR-0005`):** The local Node Core Relay binds exclusively to `127.0.0.1` and rejects unlisted origins via a strict CORS allowlist.
* **HKDF Per-User Vault (`ADR-0007`, `ADR-0015`):** API keys, SSH credentials, and Git tokens are encrypted at rest with per-user HKDF-derived keys anchored in the OS Keychain.
* **Automated Security Gates in CI:**
  * `check-capabilities.mjs` — Audits Tauri v2 capability permissions against least-privilege baselines.
  * `check-csp.test.mjs` & `check-dompurify.mjs` — Enforces strict Content Security Policy and XSS sanitization across rendered Markdown/Mermaid outputs.
  * `check-capture-privacy.test.mjs` — Guarantees meeting capture pipelines respect privacy redaction boundaries.
  * `minisign.mjs` — Verifies Ed25519 update signatures (`desktop/release/updater.pubkey`) before binary installation.

---

## Monorepo Blueprint

```text
llm-ide/
├── desktop/
│   ├── src/                 # React + Monaco Editor + xterm.js dock + native bridges
│   ├── src-tauri/           # Tauri v2 Rust host: SSH engine, live capture, vault, tray
│   ├── workspace-core/      # Core Rust crate: Git/SCM, FS watcher, FTS search, loops
│   ├── workspace-helper/    # Standalone JSON-RPC stdio worker binary for isolated ops
│   ├── parity/              # Visual regression baselines (Dark, Light, Midnight)
│   └── scripts/             # Hermetic staging, glibc SQLite checks & minisign tooling
├── deploy/
│   ├── hub/                 # One-command Linux Team Hub installer & integration tests
│   └── vps/                 # systemd units, nginx templates & SFTP sync health checks
├── docs/
│   ├── decisions/           # 26 Architectural Decision Records (ADR-0001 to ADR-0026)
│   ├── explanation/         # Deep technical specs: 179KB invariants, loops, security
│   ├── how-to/              # Step-by-step runbooks for SSH, providers, skills & DBs
│   └── _scripts/            # Python AST/spec validators keeping docs 100% synced to code
├── .github/workflows/       # 16 CI pipelines: CodeQL, contracts, iOS, desktop releases
├── FIRST_TIME_SETUP.md      # Zero-to-running developer environment guide
└── Makefile                 # Unified build, lint, test, and verification entrypoints
```

---

## Documentation Atlas

All documentation follows the **Diátaxis** standard and is CI-verified against live source code schemas, error codes, rate limits, and guardrails (`docs-ci.yml`).

<details open>
<summary><b>Architecture & Deep Explanations</b></summary>

* [**System Architecture**](./docs/explanation/architecture.md) — End-to-end component boundaries and data flow.
* [**System Invariants**](./docs/explanation/invariants.md) — Comprehensive specification of non-negotiable runtime guarantees.
* [**Autonomous Loop Engineering**](./docs/explanation/loop-engineering.md) — Worktree lifecycles, job tables, and environment caching.
* [**Security Model**](./docs/explanation/security-model.md) — Threat model, vault cryptography, and IPC trust boundaries.
* [**Agent Runtime**](./docs/explanation/agent-runtime.md) & [**Agent Tools**](./docs/explanation/agent-tools.md) — Prompt orchestration, skills, and tool sandboxing.
* [**Caption Capture**](./docs/explanation/caption-capture.md) & [**Meeting Agent**](./docs/explanation/meeting-agent.md) — Real-time transcript diffing and synthesis.

</details>

<details>
<summary><b>Operational Runbooks & How-To Guides</b></summary>

* [**Connect Over SSH**](./docs/how-to/connect-over-ssh.md) — Remote workspaces, key installation, and troubleshooting.
* [**Configure Auto-Tasks & Providers**](./docs/how-to/configure-auto-tasks.md) — Setting up models, budgets, and autonomous loops.
* [**Add a Model Provider**](./docs/how-to/add-a-model-provider.md) & [**Add an Agent Skill**](./docs/how-to/add-an-agent-skill.md) — Extending the AI runtime.
* [**Configure GitHub & GitLab**](./docs/how-to/configure-github-gitlab.md) — Repository cloning, tokens, and `.gitlab` export mirrors.
* [**Maintain & Restore Database**](./docs/how-to/maintain-and-restore-database.md) — SQLite WAL maintenance, rollbacks, and migrations.
* [**Desktop Release & Signing**](./docs/how-to/desktop-release.md) — Multi-OS release promotion and signing checklists.

</details>

<details>
<summary><b>Architectural Decision Records (Selected ADRs)</b></summary>

* [`ADR-0002`](./docs/decisions/0002-no-server-framework.md) Zero-Framework HTTP Server • [`ADR-0003`](./docs/decisions/0003-sqlite-fts5-not-elastic.md) SQLite FTS5 Search
* [`ADR-0007`](./docs/decisions/0007-per-user-vault-key-hkdf.md) Per-User HKDF Vault Keys • [`ADR-0012`](./docs/decisions/0012-global-internal-agent-split.md) Global vs. Internal Agent Split
* [`ADR-0018`](./docs/decisions/0018-tauri-desktop-node-core-relay.md) Tauri Desktop + Node Core Relay • [`ADR-0020`](./docs/decisions/0020-box-encrypted-sync.md) Box Encrypted Sync
* [`ADR-0021`](./docs/decisions/0021-team-hub.md) Self-Hosted Team Hub • [`ADR-0022`](./docs/decisions/0022-project-scoped-team-roles.md) Project-Scoped Team Roles
* [`ADR-0024`](./docs/decisions/0024-iphone-talk-over-ssh-server.md) iPhone Talk Over SSH • [`ADR-0026`](./docs/decisions/0026-provider-neutral-system.md) Provider-Neutral System

</details>

---

## Verification & Contributing

Every contribution is verified against hermetic Rust tests, Node staging assertions, and Python documentation-to-code contract extractors. Read [`docs/how-to/contribute.md`](./docs/how-to/contribute.md) to get started.

```bash
# 1. Run core Rust workspace & stdio helper test suites
cargo test --manifest-path desktop/workspace-core/Cargo.toml
cargo test --manifest-path desktop/workspace-helper/Cargo.toml

# 2. Run desktop hermetic staging, CSP, DOMPurify & capability tests
cd desktop && npm test

# 3. Verify documentation spec citations & schema parity
pytest docs/_scripts/
```

---

<div align="center">

**Licensed under [`LICENSE`](./LICENSE)** • Third-party attributions in [`THIRD-PARTY-NOTICES.md`](./THIRD-PARTY-NOTICES.md)

<sub>Built with Rust, Tauri, Monaco, xterm.js, and SQLite FTS5.</sub>

</div>