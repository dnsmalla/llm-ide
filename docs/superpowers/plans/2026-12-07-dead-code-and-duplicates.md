# Dead code and duplicate removal (2026-12-07)

Goal: less code, same behaviour. Every deletion is proven unused or proven a
copy; nothing is removed because it "looks" unused.

Roles: Opus 5.5 (this session) plans, verifies findings, runs the gates, commits
on `main`. Haiku 5.5 agents make mechanical edits; Sonnet 5.5 agents make edits
that need judgment and review every diff. Subagents never commit, push, or spawn
agents. No push until the user says so.

## Baseline @ 73b95b5d0

519k lines tracked code (ts/tsx/mjs/rs/swift). Source vs tests: extension
117k/102k, ui 104k/65k, desktop Rust 82k, web 8k/5k, ios_app 19k, scripts 8k.

Tool results (knip 6, jscpd 4, cargo check, name-reference scan):

| Finding | Count | ~Lines |
|---|---|---|
| Symbols referenced nowhere | 15 | 50 |
| Production exports only tests call | 257 (ext 139, ui 118) | 1,430 + their tests |
| Unused files (hand-checked) | 0: `routes/bus/sequence.mjs` is used by the bus conformance gate; `connectors/structure-graph.mjs` moved to `graphkit/` and is live since 6930cc829 (keep it, `ingestStructureGraph`, `MAX_NODES_PER_REQUEST`, `getCodeGraphMeta`, `graphkit/paths.mjs codeChildNames`) | 0 |
| Copy-paste blocks >= 12 lines, source only | 76 | 1,366 |
| Copy-paste blocks in tests | 157 | ~2,900 |
| Rust private dead code | 0 (compiler); 13 `allow(dead_code/unused)` to recheck | ? |
| Rust/Swift names referenced once | 0 | 0 |
| `export` keyword on file-local symbols | ~850 | 0 (skipped: churn, no saving) |

Mechanical reduction is under 1%. The larger lever is semantic duplication
(Phase 3), which only reading finds.

## Rules for every batch

1. Before deleting, prove it: `git grep -w <name>` across the repo (incl.
   desktop, web, ui, ios_app, schema, scripts, .github) and `git log -S<name>`
   to see who last called it.
2. Keep: test hooks (`_reset*ForTests`, `set*ForTests`), anything named in
   `schema/`, wire/API names, migrations, public `ui/kit` exports, and
   half-wired features (a live chain missing its last wire). Half-wired goes to
   the "user decision" list, not the bin.
3. Delete the tests that only exercised deleted code; never weaken a test that
   covers live code.
4. A merged duplicate lives in the existing shared home (`ui/kit`,
   `desktop/workspace-core`, `fsutil.rs`, `extension/core`), never a new one.
   Merged code keeps both copies' validation and error handling.
5. Generated files (`api-types.ts`, `INVENTORY.md`, openapi) are never edited by
   hand.
6. One concern per commit, Conventional Commits.

## Phase 0: baseline gates

`make test`, `make test-desktop`, `make lint-ui`, `make regression`,
`cd desktop/workspace-core && cargo test` must be green before any edit.

## Phase 1: proven dead code

- 1a. The 15 never-referenced symbols. (Haiku)
- 1b. The 257 test-only exports: Sonnet classifies each as hook / orphaned /
  half-wired with `git log -S` evidence; Haiku deletes the orphaned ones plus
  their tests. One commit per area (extension, ui, web).
- 1c. The 2 unused files (confirm no dynamic import or script use first).
- 1d. Remove each Rust `allow(dead_code|unused)` and delete what the compiler
  then flags.

Gates: area tests + lint + typecheck, then Sonnet review of the diff.

## Phase 2: copy-paste clones

- 2a. The 76 source clones (biggest first). Sonnet merges into the shared home;
  skip clones that are two separate wire contracts that happen to match.
- 2b. Test clones: extract only into a test-helper file that already exists for
  that folder (e.g. `extension/tests/helpers`), Haiku.

## Phase 3: semantic duplicates (the full read)

Read-only Sonnet reviewers, one per area (~30-50k lines each, ~12 areas):
find functions doing the same job as another function anywhere in the repo,
oversized modules, and dead branches (flags always on/off, feature paths with
no UI). Output: a findings file per area with file:line pairs. This session
verifies each finding; accepted ones go through the Phase 2 flow.
Rough cost: ~400k source lines read once by Sonnet, ~5-6M input tokens.

## Out of scope

`graph-kit/` and `.skills/` (separate repos), generated files, `marketing/`,
`docs/`, behaviour changes.

## Progress

- [x] Phase 0 — green except 2 load-flaky tests that pass alone
  (`note-index-shadow.test.mjs` slice back-off, `project::tests::opening_an_empty_folder_scaffolds_it_like_the_mac_app`)
- [x] Phase 3 review done (12 areas); 1d done (all 13 Rust allows justified)
- [ ] Phase 1a-1d
- [ ] Phase 2a-2b
- [ ] Phase 3
