# GraphKit

The graph + memory module. Nine files, all in production use:

| File | Role |
|------|------|
| `paths.mjs` | The one definition of where a repo's generated knowledge lives on disk. **Read this first.** |
| `graph.mjs` | Code-graph queries — `findRelatedCode` (FTS-backed) and `findRelatedSymbols` (symbol graph) |
| `memory.mjs` | Renders a repo's memory into the agent's system prompt (READ half) |
| `memory-writer.mjs` | Persists LLM-curated facts to `system/self-improvement/memory.md` (WRITE half) |
| `memory-check.mjs` | Checks facts against the code, no model call: a fact whose cited files are ALL gone is ranked last and labelled in the prompt, and flagged (`stale`) for the memory viewer. Never removes a fact. |
| `structure-graph.mjs` | Ingests the desktop-generated structure graph (`system/graph/graph-code.json`) into the `code_graph_*` tables that find-code, the planner and code-sync read |
| `self-improvement-folder.mjs` | Folder identity: a `system/self-improvement/` copied from another project is moved to its inbox before anything reads it |
| `self-improvement-inbox.mjs` | Lists and adopts or dismisses learned memory facts and Self-Heal notes waiting in that inbox |
| `index.mjs` | Public surface — agents and context renderers import from here |

## On-disk layout (canonical)

Everything the app generates for a repo lives under a single container,
`<repo>/system/`, one file per artifact, rewritten in place:

```
system/graph/index.md          repo overview (impact-ranked)
system/graph/graph.json        adjacency list
system/memory/graph-notes.md   cross-links + dependency hubs
system/memory/doc-notes.md     doc sections + module affinity
system/self-improvement/memory.md  LLM-curated durable facts (moved from system/memory/chat-memory.md on first read)
system/memory/environment.md   this machine's venv / PATH / project files
system/repo.md                 hand-authored project facts
system/faults/  system/q&a/    archived fault reports + saved Q&A
```

The graph half is written by the desktop host (graph-kit, see
`extension/graph_generation/README.md`); project memory (`self-improvement/memory.md`) is written here. The reader and the writer
find it through one ordered list, `chatMemoryReadPaths`. Both read through
`paths.mjs` — do not re-derive these paths anywhere else.

`graphify-out/` is **not** ours: it belongs to the separate `/graphify` skill.
Memory used to be written into it, so `paths.mjs` still reads that location as a
fallback.

## Running tests

```bash
cd extension && npm test
```

Memory and graph coverage lives in `extension/tests/` — `project-memory`,
`memory-relevance`, `graphify-memory-*`, `graphkit-rollup`,
`structure-graph-ingest`, `code-sync-expand`.
