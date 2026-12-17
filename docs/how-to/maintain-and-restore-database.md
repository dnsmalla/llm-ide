---
title: Data location, maintenance and restore
applies_to: desktop, server
---

# Data location, maintenance and restore

The server's data location, its backups, and two explicit, bounded operations:

- **maintenance** — FTS5 segment merging (and a full optimize only on a small
  index) plus incremental vacuum for `data.db`;
- **restore** — putting a verified `data.db` + `agent.db` backup pair back,
  with a pre-restore snapshot and a rollback if anything fails.

Neither runs on a request path or at boot. The server's own backups now always
include `agent.db`.

## Backups are a pair

| What | Where |
|---|---|
| Main database | `<data dir>/data.db` |
| Agent history | `<data dir>/agent.db` |
| Automatic backup | `<data dir>/backups/data-<unix>.db` + `data-<unix>.agent.db` |
| `POST /admin/backup` | same pair (JSON reports `path`, `agentPath`, bytes) |
| `npm run backup` | `<out>` + `<out>.agent.db` when the sibling `agent.db` exists |

`LLMIDE_BACKUP_KEEP` (default 2) counts **pairs**. Retention matches
`data-<unix>(.agent)?.db`, groups the two files by the unix stamp, keeps the
newest N groups and deletes both files of an older group together. It still
refuses to prune a directory that holds any other file.

The desktop app's data dir is
`~/Library/Application Support/llm-ide-desktop/core`; the repository layout is
`<repo>/kb/`. Old backups made before this change have only `data-<unix>.db`;
restore them with `--backup` and no `--agent` (agent history stays as it is).

## Maintenance (bounded, explicit)

`extension/kb/maintenance.mjs` owns both operations:

- **FTS5**: the `search` index is merged with FTS5's `'merge'` command in
  batches (`--merge-pages`, default 500), up to `--pages` (default 4000) and
  `--ms` (default 5000). FTS5's merge leaves at most two segments; when the
  database is small (`optimizeMaxPages`, default 8000 pages) a full
  `'optimize'` runs to reach one segment. A large index keeps the bounded merge
  result — a full optimize of a huge index is not run behind the user's back.
- **Incremental vacuum**: `PRAGMA incremental_vacuum(N)` in slices, only when
  the database is already in `auto_vacuum = INCREMENTAL` mode. The pass never
  runs a full `VACUUM`.
- Every batch is its own short write transaction, and the pass yields to the
  event loop between batches. A chat/Loop/meeting run in flight stops the pass
  between batches (`409`-style `busy` in the report, not a failed request).
- Running it twice is safe: one segment and an empty freelist make it a no-op.

**While the desktop app/server runs** (admin only, same process, no second
writer):

```sh
curl -sS -X POST -H "Authorization: Bearer $TOKEN" \
  'http://127.0.0.1:3456/admin/maintenance?pages=4000&ms=5000'
```

The response is the report (`ok`, `fts.segmentsBefore/After`, `fts.pagesMerged`,
`vacuum.pagesFreed`, `bounded`, `notes`). `pages`, `mergePages`,
`vacuumPages` and `ms` can only lower the built-in caps.

**With the core stopped** (a second Node process must not write a live DB):

```sh
cd extension
LLMIDE_DATA_DIR="$HOME/Library/Application Support/llm-ide-desktop/core" \
  npm run maintain -- --pages 8000 --ms 15000
```

The CLI refuses while any other process has a write lock on the file. It prints
a human report, or one JSON object with `--json`. The desktop core's data dir is
the path above; from a checkout with no data dir, the repo `kb/` is used.

### Enabling incremental vacuum on an older database

New databases are created with `PRAGMA auto_vacuum = INCREMENTAL`. A database
created before that (including a database imported from the old Mac app) keeps
`auto_vacuum = 0`; the maintenance report says `vacuum.skipped:
"not-incremental"`. Switching needs a one-time full `VACUUM`, which is
deliberately not run automatically — it takes a long exclusive lock:

```sh
# Server/desktop core stopped, and after a fresh backup:
sqlite3 "$HOME/Library/Application Support/llm-ide-desktop/core/data.db" \
  "PRAGMA auto_vacuum = INCREMENTAL; VACUUM;"
```

Then `npm run maintain` can reclaim free pages incrementally.

## Restore a backup (verify, then replace)

Restoring replaces the live files, so **stop the desktop core first** (Settings
→ Server & Backend → Stop backend, or quit the app). The command refuses while
the database is held by another process.

```sh
cd extension
export LLMIDE_DATA_DIR="$HOME/Library/Application Support/llm-ide-desktop/core"
# 1. Verified dry run: prints the rows, schema versions and live paths; changes nothing.
npm run restore -- --backup "$LLMIDE_DATA_DIR/backups/data-<unix>.db" \
                  --agent  "$LLMIDE_DATA_DIR/backups/data-<unix>.agent.db"
# 2. The same with --yes actually restores.
npm run restore -- --backup "$LLMIDE_DATA_DIR/backups/data-<unix>.db" \
                  --agent  "$LLMIDE_DATA_DIR/backups/data-<unix>.agent.db" --yes
```

`--db` and `--agent-db` override the live paths (defaults: `config.dbPath` and
`config.agentDbPath`). `--json` prints one report.

What happens:

1. **Both** backups are verified before anything live moves: `integrity_check`
   and `quick_check`, at least one table, an applied `schema_migrations` version
   for `data.db`, and an `agent_runs` table for `agent.db`. An invalid backup is
   a refusal; the live files are untouched (including when only one half of the
   pair is bad).
2. The live files must be quiescent (`BEGIN IMMEDIATE`); a running core refuses
   with `live-in-use`.
3. Each live file is snapshotted to `<name>.pre-restore-<stamp>.db` and that copy
   is verified. Both backups are copied to staging files and verified again.
4. Only then do the live files move aside (`<name>.restore-replaced-<stamp>`,
   not deleted) and the staged copies are renamed in. Both are verified again.
5. Any failure removes the new files and moves the old ones back **for both
   halves**. The `pre-restore` snapshots stay as the safety net.

If only `--backup` is given, `agent.db` is not touched. To restore an older
backup that predates paired backups, restore `data.db` alone (agent history
from the newer install remains), or restore a separate `agent.db` snapshot.

## Where the data lives and rolling back

The server's per-install data (shared by every user and project on the machine)
lives in one directory. Set it with `LLMIDE_DATA_DIR`:

| File | Default (no `LLMIDE_DATA_DIR`) | With `LLMIDE_DATA_DIR=<dir>` |
|---|---|---|
| `data.db` (+ `-wal`, `-shm`) | `<repo>/kb/data.db` | `<dir>/data.db` |
| `agent.db` (agent history) | beside `data.db` | `<dir>/agent.db` |
| `.dev-secrets.json` (JWT and vault keys) | `<repo>/kb/` | `<dir>/` |
| `backups/data-<unix>.db` (newest 2 kept) | beside `data.db` | `<dir>/backups/` |
| `agent-sdk/<userId>/` | beside `data.db` | `<dir>/agent-sdk/` |
| `server.log` (+ `.old`) | `extension/kb/server.log` | `<dir>/server.log` |

Individual variables still win: `LLMIDE_DB_PATH`, `LLMIDE_AGENT_DB_PATH`,
`LLMIDE_BACKUP_DIR`, `LLMIDE_LOG_FILE`. Under the Node test runner
`LLMIDE_DATA_DIR` is ignored, and tests keep their temp database.

**An explicit `LLMIDE_DB_PATH` puts the companions beside that DB.** `agent.db`,
`backups/` and `agent-sdk/` are then derived from its directory, not from
`LLMIDE_DATA_DIR`. The location reports `custom`.

### The desktop app

A core the desktop app spawns gets `LLMIDE_DATA_DIR=<app data>/core` and
`LLMIDE_DB_PATH=<app data>/core/data.db` (`desktop/src-tauri/src/core_host.rs`). The inherited `LLMIDE_DATA_DIR`, `LLMIDE_DB_PATH` and
`LLMIDE_AGENT_DB_PATH` are dropped. A server the app *adopts* (one already
listening on the port) keeps its own environment.

Data from the retired Mac app is a separate, explicit import: see [Import the old Mac app's data](import-old-mac-data.md).

### The one-time MOVE

On boot, before the server listens, the server **moves** the repo's `kb/` data
into the data dir. It runs only when `LLMIDE_DATA_DIR` is set, `LLMIDE_DB_PATH`
is not, `<dir>/data.db` does not exist yet, and `<repo>/kb/data.db` does.

1. **Lock.** The run takes `<dir>/.migrating-lock` (a directory created
   atomically, holding the owner's pid). A lock held by a live process makes this
   run wait, for up to 200 s, then re-check. A lock whose pid is dead is stale and
   is taken over. The "data.db exists?" check is repeated under the lock. Nothing
   is wiped while another live process holds the lock. If the wait runs out, this
   run uses the legacy location and changes nothing (`lock-timeout`).
2. **Free space.** The data dir's volume needs at least twice the bytes of the
   legacy `data.db` and `agent.db`. Otherwise nothing is written (`no-space`).
3. **Lock the legacy DB.** The move takes an EXCLUSIVE lock on `kb/data.db` and
   keeps it for the whole move. That fails while *any* other connection has the
   file open, idle server connections included. If it fails, nothing moves
   (`legacy-in-use`).
4. `data.db` and `agent.db` are snapshotted with `VACUUM INTO`, which includes
   rows still in the WAL. The new copy must pass `PRAGMA integrity_check`, and
   match the per-table row counts and `sqlite_sequence` of the locked source.
5. The dev secrets (the vault key) are staged byte-for-byte with mode `0600`.
   Without them every vault-encrypted secret (API keys, connector tokens) is lost.
   If the legacy vault holds secrets but the key file is missing and
   `LLMIDE_VAULT_KEY` is not set, the move refuses.
6. `agent-sdk/` is moved only up to **200 MB**. It is copied with verbatim
   symlinks, and its file list, sizes and link targets are checked before the
   original is touched. Above the cap it stays in `<repo>/kb/agent-sdk/`, with a
   log line and a `storage.notes` entry.
7. The staged files are committed by rename, `data.db` last. The committed files
   are fsynced and checked again: a full `integrity_check`, the same counts and
   `sqlite_sequence`, the secrets bytes, and the agent-sdk manifest. Any failure
   up to here rolls the commit back and keeps every legacy file.
8. **Grace step.** The legacy WAL is checkpointed, then the legacy files are
   renamed, not deleted: `data.db.pre-move`, `agent.db.pre-move`,
   `.dev-secrets.json.pre-move` and `agent-sdk.pre-move`, all in `<repo>/kb/`.
   `<repo>/kb/MOVED-TO-APP-SUPPORT.txt` is written last.
9. **Next boot.** The first server boot after the move that opens the new DB
   healthily deletes the `.pre-move` files and logs `data_move_grace_completed`.
   The boot that did the move never deletes them. If anything is off, the files
   are kept and the boot logs `data_move_grace_kept`.

**So the originals exist for exactly one boot.** After that boot there is one copy
(the new one) plus the backups. If that next boot looks wrong, do not start it
again: restore from the `.pre-move` files (see [Rolling back](#rolling-back)).

**Power loss.** Node has no `F_FULLFSYNC`, so the fsync here is a plain `fsync`.
On macOS a plain fsync does not force the drive's cache out. A power cut right
after the move can therefore lose the new copy. The `.pre-move` files are the
protection: they exist until the next healthy boot.

**`backups/` is never moved and never deleted.** Old backups stay in
`<repo>/kb/backups/`. Delete them by hand once you have checked the new location.
`/health` lists this in `storage.notes`.

A failure during the grace step keeps the verified new copy and says what is left
in `storage.notes`.

The outcome is logged as `data_location` at boot. `GET /health` reports
`storage: {location, migration, legacyDiverged, notes}`, with no paths.

### The tripwire: the repo kb after a move

After a move, `<repo>/kb/MOVED-TO-APP-SUPPORT.txt` exists and `<repo>/kb/data.db`
does not. Starting the server on the repo kb then (`npm run server`, an older
build, an adopted dev server) would create an empty DB and fresh secrets there.
So the server **refuses to start** in the repo-kb layout, with a message on what to
do: run with `LLMIDE_DATA_DIR=<dir>` (the desktop app does this), or restore
`kb/data.db`. `LLMIDE_ALLOW_EMPTY_LEGACY=1` overrides it. The desktop app's
adopted-server path is unchanged.

The refusal happens before any file is written: `core/config.mjs` also applies
the tripwire before it resolves dev secrets, so any process that imports config
(not only `server.mjs`) fails without creating `kb/.dev-secrets.json`. Test runs
(`NODE_TEST_CONTEXT`) use in-memory throwaway secrets and never read or write a
secrets file. `tests/moved-repo-kb-boot.test.mjs` asserts the kb listing is
unchanged after a refused boot. A spawned server with a custom `LLMIDE_DB_PATH` and
both secrets in its environment writes nothing to the repo kb, so the tripwire
lets it through.

### Forks

After the move, a legacy `data.db` that exists again, together with the MOVED
notice, means something recreated it: an older server, or a dev server on the
legacy kb that was adopted by the app. Its writes never reach the data dir, and the
data dir's writes never reach it. Each boot checks for this: `/health` reports
`storage.legacyDiverged: true` and the boot logs `legacy_kb_diverged` once.

### Backups and retention

The server backs up the live DB every 24 hours (`LLMIDE_BACKUP_INTERVAL_HOURS`),
and on `POST /admin/backup`. A backup is a **pair**: `data-<unix>.db` and
`data-<unix>.agent.db` (the agent-run history). It keeps the **newest 2 pairs**
(`LLMIDE_BACKUP_KEEP`, default 2, minimum 1) and deletes older pairs together.
`npm run backup` also writes the sibling `.agent.db` when it exists.

Retention runs only where the server owns the directory:

- **system layout** (`LLMIDE_DATA_DIR`): the data dir's `backups/`.
- **custom layout** (an explicit `LLMIDE_DB_PATH`): only with both an explicit
  `LLMIDE_BACKUP_DIR` and an explicit `LLMIDE_BACKUP_KEEP`.
- **repo-kb layout** (no `LLMIDE_DATA_DIR`, e.g. `npm run server`):
  **never**. The repo's `kb/backups/` holds the old copies and anything else.

Even then, a directory holding any other regular file is not pruned, and
subdirectories are never touched. Only `data-<unix>.db` files are ever deleted.

`npm run backup` (in `extension/`) makes a one-off copy of the live DB. Its output
names the location: `source=<path> (location: system|repo-kb|custom)`. Those
copies are not subject to the keep-2 rule.

### Rolling back

The move keeps the originals for one boot only (`.pre-move`). After the next
healthy boot they are deleted. So:

- **If the first boot after the move went wrong** (before the next healthy boot):
  stop every server, then restore the `.pre-move` files:

  ```sh
  cd "<repo>/kb"
  mv data.db.pre-move data.db
  mv agent.db.pre-move agent.db 2>/dev/null
  mv .dev-secrets.json.pre-move .dev-secrets.json 2>/dev/null
  rm -rf agent-sdk && mv agent-sdk.pre-move agent-sdk 2>/dev/null
  rm -f MOVED-TO-APP-SUPPORT.txt
  ```

  Then start the server without `LLMIDE_DATA_DIR` (the repo-kb layout). Anything written to the data dir during
  that boot is not in these files; copy `<dir>/data.db` out first if you need it.
- **After the `.pre-move` files are gone**, there is no automatic way back. Restore
  a backup with the verified command
  [`npm run restore`](maintain-and-restore-database.md#restore-a-backup-verify-then-replace)
  (it verifies the pair, snapshots the live files and rolls back on failure), or
  by hand: stop every server, then

  ```sh
  cd "<dir>"
  mv data.db data.db.before-restore
  rm -f data.db-wal data.db-shm            # they belong to the old file
  cp "backups/data-<unix>.db" data.db
  sqlite3 data.db "PRAGMA integrity_check"   # must print: ok
  ```

  Pick the newest backup, or one from `<repo>/kb/backups/`. Anything written after
  it is lost. Copying raw `-wal` or `-shm` files from another location is not safe:
  a stale WAL is replayed onto the new file. Always remove them first.

### Add-on state

`plugins/`, `extensions/`, `llm-sources/` and their JSON state live under
`<desktop data dir>/core/addons/` on every OS. The desktop sets `LLMIDE_PLUGIN_DIR` to
`<core>/addons/plugins` for its core. On first start after this change, the host copies the named
entries from the retired Mac app folder (`~/Library/Application Support/llm-ide`) once, without
following symlinks and without changing the old folder.
