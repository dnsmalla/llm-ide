---
title: Project folder layout
source: desktop/workspace-core/src/project/scaffold.rs and docs/reference/project-structure.md
---

# Project folder layout

> The canonical tree LLM-IDE creates inside every project, with a focus on
> `llm-doc/` — where generated notes land.

When a folder is opened as a project, `scaffold` / `ensure_scaffold`
(`desktop/workspace-core/src/project/scaffold.rs`) create the tree below
**idempotently on every open** — re-opening an existing project only fills in
whatever is newly missing. `desktop/workspace-core/src/project/layout.rs` lists
the canonical folders (`LAYOUT`). A folder is scaffolded only when it has no
`system/project.json` and is completely empty; a folder with `system/project.json`
is a project already.

## Placement rule

Two homes, decided 2026-10-28 (D4/D5):

- **`llm-doc/`** holds **human-readable generated content**: notes, plans,
  Loop outputs, and Doc Gen exports. A person reads these, so they are
  tracked in git and browsable from the Library.
- **`system/`** holds **machine-consumed artifacts**: code notes, agent memory,
  fault reports, Q&A, search indexes, and databases. Agents and the app read
  these; a person rarely opens them, and most are git-ignored.

The folder lists in `desktop/workspace-core/src/project/scaffold.rs` and `layout.rs` are the single source of
truth for these paths.

## Canonical tree

```text
<project>/
├── code/            code files / cloned repos (code/<repo> child git repos)
├── data/            user-added documents, data files, images (not Doc Gen output)
├── source/          created only by Settings → Paths → Export project:
│                    source/meetings/YYYY/MM/ copies of the server's meetings + source/_index.json
├── llm-doc/         the Library root: everything a person reads — detailed below
│   ├── source/      raw inputs (your Sources), written by capture and ingest
│   │   ├── meetings/    YYYY/MM/YYYY-MM-DD-<slug>-<id>.md (live capture)
│   │   ├── emails/      YYYY/MM/YYYY-MM-DD-<hhmmss>-<slug>-<hash>.md
│   │   ├── documents/   YYYY/MM/…
│   │   └── <noteType>/  YYYY/MM/…   (connectors, e.g. slack/)
│   ├── meetings/ emails/ documents/ <noteType>/   YYYY/MM/…  (generated notes)
│   ├── plans/       KB plans exported as Markdown
│   ├── loop/<key>/  Loop outputs (plan/, refactor/, test/, … per loop key)
│   └── generated/   Doc Gen exports (default output folder)
├── templates/       Doc Gen templates, one subfolder each (<slug>/template.md)
├── commands/        Doc Gen commands, one subfolder each (<slug>/command.md)
├── .self-heal/      Self-Heal proposal batch (BATCH.md), relative to the repo root;
│                    created on demand
├── system/          machine-consumed state (mostly git-ignored)
│   ├── project.json     project marker + settings (written by the scaffold)
│   ├── loop.json        Loop contract — committed, so a fresh clone reloads it
│   ├── loop/<key>/      Loop machine data: test/ledger.json, test/TEST-MAP.json,
│   │                    test/TEST-STRUCTURE.json, refactor/graph/{before,after}.json
│   ├── loop-runs/       Loop run journal (git-ignored)
│   ├── loop-worktrees/  Loop git worktrees (git-ignored)
│   ├── memory/          graph memory artifacts: graph-notes.md, doc-notes.md,
│   │                    environment.md (a pre-2026-11-19 chat-memory.md is moved
│   │                    out and kept here as chat-memory.md.bak)
│   ├── self-improvement/ everything the system learned, shareable as one folder:
│   │                    memory.md (project memory, rewritten in place); lessons,
│   │                    accepted Loop changes and Self-Heal notes follow;
│   │                    regressions/ holds the regression checks the Loop's
│   │                    Regression step runs every time (Settings → Self-improvement).
│   │                    Agents cannot edit it.
│   │                    manifest.json names the project it belongs to; a folder
│   │                    copied from another project is moved to inbox/<name>/
│   │                    and each item waits for Adopt or Dismiss.
│   ├── q&a/             Q&A store
│   ├── faults/          fault log entries
│   ├── repo.md          no longer written; the code summary is graph/index.md
│   ├── graph/           knowledge graph + code notes (git-ignored)
│   ├── cache/           runtime cache (git-ignored); notes-index.json = the note index
│   ├── index.sqlite     full-text index (git-ignored)
│   └── sync.json        last export info (git-ignored)
└── .claude/         project-level agent config (project.md, settings.json, skills/...)
```

> **Generated data lives in the project's `system/`, always.** Graph, memory,
> faults and Q&A output is never written into a cloned repo's own `system/`
> under `code/<repo>/`. The cloned repo is only the input being graphed.
>
> - **Graph:** `system/graph/` when the project graphs one repo (the project root,
>   or its single `code/<repo>`). With two or more `code/<repo>` repos each gets
>   `system/graph/<repo>/`.
> - **Memory, faults, Q&A, repo.md:** `system/memory/`, `system/faults/`,
>   `system/q&a/`, `system/repo.md`, always at the project level.
> - **Migration:** at project open, the app's own generated files under a legacy
>   `code/<repo>/system/` move into the project's `system/`: the graph (only a
>   recognised generator output, with its self-ignore marker), the known memory
>   artifacts, and the fault and Q&A files named by the writers. Anything else
>   stays. `repo.md` is hand-authored and never moves. A repo is skipped and
>   logged when git reports tracked files under `system/`, when git cannot answer,
>   or when `system/` sits in a nested checkout. Nothing already at the new root is
>   overwritten. Until a file is moved, readers fall back to the legacy location (N-1).

## Folders at a glance

| Path | Holds | Tracked in git? | Written by |
|---|---|---|---|
| `source/` | raw inputs — per-type: `meetings/`, `emails/`, `documents/`, `<connector>/` | yes | capture / import |
| `code/` | code files, cloned repos (`code/<repo>` child git repos) | yes | user / import |
| `data/` | user-added documents, data, images | yes | import |
| `llm-doc/` | generated notes (AI output) | yes (`.gitkeep`) | meeting/email/connector note writers |
| `llm-doc/plans/` | KB plans as Markdown | yes | project export |
| `llm-doc/loop/<key>/` | Loop outputs, human-readable (`.md`: plan, refactor, test map, …) | yes | Loop stages |
| `system/loop/<key>/` | Loop machine data (test ledger, test map/structure JSON, refactor graph snapshots) | yes | Loop stages |

`system/loop/` sits beside `llm-doc/loop/` under the **same root**: the Loop writes both at
its main checkout root (`gitRoot`, the same root `llm-doc/loop` used), not necessarily at the
LLM-IDE project folder. When the repo is cloned under `code/`, both are under that repo.
| `system/cache/notes-index.json` | unified note index (rebuildable) | **no** | note service |
| `llm-doc/generated/` | Doc Gen markdown exports (default folder) | yes | Doc Gen export |
| `templates/` | Doc Gen templates (`<slug>/template.md`) | yes | scaffold seed, Doc Gen |
| `commands/` | Doc Gen commands (`<slug>/command.md`) | yes | scaffold seed, Doc Gen |
| `.self-heal/` | Self-Heal proposal batch (`BATCH.md`) | yes | Self-Heal |
| `system/project.json` | project marker + metadata | yes | scaffold |
| `system/loop.json` | Loop contract | yes | Loop engine config store |
| `system/loop-runs/` | Loop run journal | **no** | Loop engine |
| `system/loop-worktrees/` | Loop git worktrees | **no** | Loop engine |
| `system/memory/` | agent memory artifacts | **no** | graph memory writer |
| `system/q&a/`, `system/faults/` | Q&A store, fault log entries | yes | memory writers |
| `system/self-improvement/` | project memory, lessons, accepted changes, Self-Heal notes and `regressions/`; `manifest.json` names the project; `regressions/index.json` maps the input and `llm-doc/regression` output to each check file | yes | project scaffold, Loop and Settings |
| `system/graph/` (`system/graph/<repo>/` with 2+ code repos) | knowledge graph + code notes | **no** | graph build |
| `system/cache/` | runtime cache | **no** | various services |
| `system/index.sqlite` | full-text search index | **no** | indexer |
| `system/sync.json` | last export info | **no** | export pipeline |
| `.claude/` | agent config + symlinked skills kit (`skills/`, `rules/` git-ignored) | partial | scaffold, skills installer |

The git-ignored entries are written as a managed block in the project-root
`.gitignore` (between the `llmide:auto` markers); user rules above the block are
never touched.

## llm-doc/ — generated notes

`llm-doc/` is the single home for **AI-generated notes** derived from raw
sources. Raw data stays in `source/`; generated output goes here.
The Library UI labels the section "LLM Doc".

### Structure

```text
<project>/llm-doc/
├── meetings/      <YYYY>/<MM>/<filename>.docx + .md
├── emails/        <YYYY>/<MM>/<filename>.md
├── documents/     <YYYY>/<MM>/<filename>.md
├── <noteType>/    new Source Connectors use their raw type name (e.g. slack/)
├── plans/         KB plans as Markdown (written on export)
├── loop/<key>/    Loop outputs (Markdown only), one folder per loop key (plan/, refactor/, test/, …)
├── generated/     Doc Gen exports (default output folder; see "Not here" below)
```

The unified note index is **not** here: it lives at `<project>/system/cache/notes-index.json`
(D6, machine state). Before D6 it was `llm-doc/index.json`; readers fall back to it
until it is moved.

- One subdirectory per `NoteType`. The legacy three keep their **plural** names
  (`meetings/`, `emails/`, `documents/`) so already-written notes never move; any
  new Source Connector uses its `noteType` raw value as the directory name
  (e.g. `slack/`).
- Notes are bucketed by month: `<type>/<YYYY>/<MM>/`.
- `system/cache/notes-index.json` is the unified index maintained by the note service
  (`version`, `updated`, `notes[]`). It is rebuildable from the note files.

### NoteType → directory

| `NoteType` | Directory | Filename pattern |
|---|---|---|
| `meeting` | `meetings/` | `<YYYY-MM-DD-HHmmss>-<slug>-meeting-notes.md` |
| `email` | `emails/` | `<YYYY-MM-DD-HHmmss>-<slug>.md` |
| `document` | `documents/` | `<YYYY-MM-DD-HHmmss>-<slug>.md` |
| any other (`slack/`, …) | `<rawValue>/` | writer-defined |

### What writes here

Meeting capture, email and connector ingest write the notes (templates come from `templates/meeting-note/template.md` and `templates/email-note/template.md`). Non-meeting sources go through `extension/kb/sources.mjs`; the note index is updated on every save.

### Not here

- Doc Gen markdown exports (`POST /generate-doc`) default to
  `<project>/llm-doc/generated/` . This moved
  from `data/` on 2026-10-28. A folder saved before then keeps working, since a
  stored path always wins (no migration). The folder is configurable per project
  in Doc Gen's Setup section.
- Code notes live under `system/graph/`, not `llm-doc/`.
- Raw transcripts live under `source/`.

### History

The folder was renamed `notes/` → `llm-doc/` (a one-time, idempotent migration). Do not reintroduce a `notes/` literal for
generated notes.

## source/ — raw inputs

`source/` is the single home for **raw** inputs, one child folder per source type
(mirroring `llm-doc/` for processed output). The Library scanner and the meeting, email and connector writers resolve here.

### Structure

```text
<project>/source/
├── meetings/    YYYY/MM/<file>.md     raw transcripts (MeetingFileStore)
├── emails/      YYYY/MM/<file>        raw emails (EmailSource via InboxStore)
├── documents/   YYYY/MM/…             raw ingested docs
└── <noteType>/  YYYY/MM/…             connectors, e.g. slack/ (on-demand)
```

A one-time migration moves legacy raw locations
(`source/EmailInbox/`, `<inboxFolder>/`, flat `source/<year>/`) into this layout.
`data/` remains for user-added misc files and images.

## See also

- [Database schema](database-schema.md) — server-side storage
- [Agent skills](agent-skills.md) — the symlinked skills kit under `.claude/`
