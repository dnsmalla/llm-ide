---
title: Knowledge base — spec
status: stable
---

# Knowledge base — spec

Rebuild-grade contract for the KB subsystem. Every claim here is verified against source with a `file:line` citation. Structured table/index facts link to the generated reference page rather than being copied.

---

## 1. Scope

This spec governs the following files:

### Storage layer

| File | Role |
|---|---|
| `extension/kb/db.mjs` | `getDb()`, `requireUser()`, `buildMatchExpr()`, `search()`, `findContext()`, `genId()`, plus email-dedup and `deleteUserCascade()` |
| `extension/kb/meetings.mjs` | Meeting + entity CRUD, `statsAdmin()` |
| `extension/kb/sources.mjs` | External-source ingestion (`code`, `ticket`, `qa`, `doc`) |
| `extension/kb/plans.mjs` | Plan + task CRUD |
| `extension/kb/personas.mjs` | Agent personas + ask-history |
| `extension/kb/feedback.mjs` | Agent-question feedback verdicts |
| `extension/kb/reviews.mjs` | Review-queue helpers |
| `extension/kb/outcomes.mjs` | Outcome-polling helpers |
| `extension/kb/user.mjs` | Per-user repos, prefs, JWT revocation |
| `extension/kb/project-export.mjs` | `exportProject()` |
| `extension/kb/usage.mjs` | Model usage metering + same-provider auto-fallback: `DEFAULT_CHAINS`, window math, `recordUsage()`, `getLimits()`/`setLimits()`, `flagQuota()`, `resolveModel()` (with `preferModel`), `usageSummary()`, and the in-memory `recordRateLimits()`/`getRateLimits()` API rate-limit snapshot |

### Migrations

| File | Role |
|---|---|
| `extension/kb/migrations.mjs` | `applyMigrations()`, `migrationStatus()`, checksum logic |
| `extension/kb/migrations/0001_initial.sql` through `0085_agent_sessions_provider.sql` | DDL deltas (85 files as of this writing). Recent: `0085_agent_sessions_provider.sql` adds `agent_sessions.provider` (which provider owns the chat session; a provider change starts a new session instead of replaying the old transcript); `0084_host_api_talk_sessions.sql` adds `host_api_talk_sessions` (which `chat_sessions` rows are the phone's Talk speaking-practice chats, so the Talk list splits from the Chat list in SQL; rows go with their chat); `0083_usage_prompt.sql` adds `usage_ledger.prompt` (nullable: the `id@version` of the prompt a call ran, so cost can be grouped by prompt version; `extension/kb/usage.mjs` `usageByPrompt`); `0082_model_facts.sql` adds `model_facts` (install-wide, no `user_id`: each model's `context_window` and `max_output_tokens` as the Agent SDK reports them after every turn, written only when they change; `extension/kb/model-facts.mjs`); `0081_llm_updates.sql` adds `llm_updates` (per-user LLM progress, one row per new Claude model or newer Agent SDK release that the user accepts or dismisses) and `llm_known_models` (the model ids already seen, so a user's first scan creates no update); `0080_repair_review_payload_json_subtype.sql` re-types the `$.config` and `$.pr` sections of `review_items` payloads that 0043 double-encoded as JSON strings on SQLite >= 3.54, and is also a JavaScript data step (`scrubReviewPayloadRows`, registered for version 80 in `JS_MIGRATIONS`) that re-runs the review payload scrub on the re-typed objects; `0079_self_heal_history.sql` adds `self_heal_incidents.history` (JSON, the newest four fix attempts: a failed run's verdict with the redacted tail of the failing `make regression`, an applied fix, a recurrence); `0078_loop_improve.sql` adds `loop_signals`, `loop_improvements`, `loop_improve_cursor` and `loop_improve_dismissals` (Loop self-improvement); `0077_issue_source_links.sql` adds `issue_source_links`, the durable record of each meeting action filed as an issue (Sources -> Issue, keyed per user, provider, repo, action and text hash, so a re-run or a restart files nothing twice); `0076_bus_desktop_claim.sql` adds `jobs.runner` (`core` or `desktop`) and the desktop claim lease on `bus_commands` (`claimed_by`, `claim_token_hash`, `claimed_at`, `lease_expires_at`), so an approved desktop-runner command is claimed and finished by the desktop app instead of the core job runner (see [command-bus](command-bus.md) section 10); `0075_plan_task_assignments.sql` stores the current project-member assignment of a plan task plus its append-only assignment log (API 130); `0074_chat_project_scope.sql` scopes Host API chat sessions to a project; `0073_sync_password_changed.sql` records the post-revoke password change; `0072_search_user_column.sql` partitions full-text search by user (C4); `0071_project_root_unique.sql` makes a project's canonical folder unique (ADR 0022 follow-up); `0070_projects.sql` adds `projects`, `project_members` (project-scoped team roles, ADR 0022) and `usage_ledger.project_id` (a project's monthly USD cap sums only that project's spend); `0069_usage_cost_usd.sql` adds `usage_ledger.cost_usd` (nullable: the turn's USD cost when the engine reports it, so the member's monthly cap sums a real month; a CLI-dispatched turn stores null and under-counts). `0068_team_members.sql` adds `members` (one authority row per user: `team_role` owner/admin/member/viewer, `max_mode` none/read_only/execute, `usd_cap_month` where 0 = no cap, `granted_by`, `updated_at`; enforced by `requireRole`, the turn clamp and the Host API pairing filter, see [api-server](api-server.md) section 7n and [ADR 0021](../decisions/0021-team-hub.md)) and `invites` (single-use invite tokens: only the SHA-256 hash, optional bound email, the grants it carries, created_by, expiry and used_at; `members` and the invites a user minted are deleted with the account) — the migration also bootstraps the earliest active non-legacy user to owner with execute and every other existing user to member with execute, so a solo install is unchanged; `0067_self_heal_incidents.sql` adds `self_heal_incidents` (Self-Heal incidents per user and signature, debug desktop builds only, at most 200 per user; the plan B status and proposal fields stay null in plan A; see [api-server](api-server.md) section 7m); `0066_host_api_push.sql` adds `host_api_push` (push targets of paired Host API devices, one per device, removed with the device; migration 0066); `0065_chat_continuations.sql` adds `chat_continuations` (one row per user and chat: the ended-chat continuation summary, its content hash, covered turn count, source server or client, model and tokens; derived and rebuildable, deleted with the chat's messages, client-made rows also at the quit purge; see [session-router](session-router.md) section 6a); `0064_sync.sql` adds `sync_state`, `sync_devices`, `sync_published` and `sync_requests` for encrypted sync (per-user store config, device wraps, manifest records and replay-safe queued requests; keys stay in the vault, see [sync](../decisions/0020-box-encrypted-sync.md)); `0060_ical_sources.sql` adds `ical_sources` (one row per user and iCal feed: label, calendar id prefix, host; the feed URL is a bearer secret and lives only in the vault) and rebuilds `connector_sync_state` with its connector check widened to admit `ical` (see [calendar-ical](calendar-ical.md)); `0059_google_connectors.sql` adds `google_accounts` (one row per user and connected Google account: email, granted scopes, enabled products, status connected or reconnect_needed; no token) and `connector_sync_state` (one row per user, connector and account: the incremental cursor, a pending cursor promoted only after the client confirms it wrote the notes, the options, status and last error; see [google-connectors](google-connectors.md)); `0058_command_bus.sql` adds the command bus tables (`bus_commands`, `job_events`, `bus_kind_flags`, see [command-bus](command-bus.md) section 4); `0057_ext_source_allowlist.sql` adds `ext_source_allowlist` (one row per user: that user's additions to the extension install allowlist, see [extensions-catalog](extensions-catalog.md) section 9c); `0056_workspace_trust.sql` adds `workspace_trust` (per user and real folder path: trusted or not, see section 9d there); `0055_jobs.sql` adds the core job runner queue (see [job-runner](job-runner.md)); `0054_route_review_fixes.sql` drops the never-written `chat_session_route.handoff_note` and adds `last_engine` (which engine answered the chat's last turn); `0053_chat_session_route.sql` adds the session router's two tables (K1 Phase 6b, `docs/spec/session-router.md`): `chat_session_route` (one row per user and chat: the provider/model pin, the billable-token cap and counters, the warm map, `switch_seq`, a pending change; deleted at quit-archive, on delete-everywhere and on account delete) and `provider_learned_limits` (per-key rpm/rpd/tpm/tpd seen in rate-limit headers and 429s, expiring after 24 h unless the user set them); `0051_live_capture_meta.sql` adds `caption_hash` and `language` to `live_crash_rows` and `caption_hash`, `language`, `started_at` to `live_acks` (what the extension verifies before it releases its copy); `0050_live_then_archive.sql` is additive: `note_index` (the derived, rebuildable note index with rowid-mapped FTS triggers, `note_index_search`), the `chat_sessions` lifecycle columns (`meeting_id`, `owner_user_id`, `origin`, `lifecycle`, `fence`, `archive_since`), `pending_session_purges` (delete-everywhere tombstones) and `live_acks` (the Mac's ack of a finalized extension capture); `0049_pending_agent_purges.sql` adds `pending_agent_purges`; `0049_pending_agent_purges.sql` adds `pending_agent_purges` (durable retry markers for the agent.db user purge); `0048_doc_project_roots.sql` adds `doc_project_roots` — the per-user project id → folder map the docs-kit routes resolve through (`POST /kb/projects/register`, `extension/kb/project-roots.mjs`); `0047_usage_ledger_user_ts.sql` indexes `usage_ledger` by user and time; `0047_usage_ledger_user_ts.sql` indexes `usage_ledger(user_id, ts)` so the System view's time-window usage query (`GET /kb/os/state`, `extension/kb/os-state.mjs`) seeks instead of scanning a user's whole ledger; `0046_retired_model_ids.sql` is a JavaScript data step (`migrateRetiredModelIds` in `extension/kb/model-ids.mjs`, registered for version 46 in `JS_MIGRATIONS`) that re-keys saved Anthropic `model_limits` rows to live ids via the catalog's `retired` map and clears `quota_state` flags under retired ids; `usage_ledger` keeps the id that ran, and counting treats a retired id as its successor; `0045_scrub_review_payload_secrets.sql` is a JavaScript data step (`scrubReviewPayloadRows` in `extension/kb/review-payload.mjs`, registered for version 45 in `JS_MIGRATIONS` in `extension/kb/migrations.mjs`) that removes credential-looking keys (`REVIEW_SECRET_KEY_RE`) at every depth of `review_items` payload and result; `0044_turn_composition_split.sql` adds the measured split to `turn_composition` (approximate tokens for LLM-IDE text, the SDK end-of-turn context categories, tool-result size; see `extension/kb/turn-composition.mjs`); `0043_scrub_review_secret_leaves.sql` removes every other secret-looking leaf (password, secret, api_key, token variants) under `$.config` and `$.pr` of `review_items` payloads, matching `SECRET_KEY_RE` in `server/review-secrets.mjs`; `0042_scrub_review_secrets.sql` strips tracker/GitHub credentials from existing `review_items` payloads (new submits never store them; approval resolves them from the vault); `0041_refresh_token_successor.sql` records the successor of a rotated refresh token; `0040_turn_composition.sql` adds `turn_composition` — one row per v2 chat turn recording what the prompt was built from and the real size of its first API call; `0039_usage_turns.sql` adds `turns` and `stop_reason` to `usage_ledger` (round trips per run and why it stopped); `0038_project_memory_ledger.sql` adds `project_memory_ledger` — a typed record about each project-memory fact whose content stays in the project memory file (`system/self-improvement/memory.md` since 2026-11-19) (`extension/kb/memory-ledger.mjs`); `0037_search_source_rowid.sql` adds `search_source_rowid` so the `sources` triggers delete their FTS row by rowid; `0036_code_graph_meta.sql` adds `code_graph_meta` — the commit each repo's structure graph was generated from, written by the replacing batch of `POST /kb/ingest-code-graph` and read by find-code to flag a stale graph (`extension/kb/code-graph.mjs`); `0035_turn_tool_events.sql` adds `turn_tool_events` — per-turn tool names and result sizes (never text), joined to `usage_ledger.request_id` by `turn_id` (`extension/kb/tool-events.mjs`); `0034_tool_permission_rules.sql` adds `tool_permission_rules` — Claude-style "always allow" rules per (user, project, tool, command prefix) that replace the global `tool_approvals` grants (`extension/kb/tool-permissions.mjs`); `0033_search_trigram.sql` rebuilds the `search` FTS5 index with the trigram tokenizer so Japanese/CJK words inside a sentence are searchable (existing rows are copied; 2-character terms fall back to LIKE in `buildSearchFilter`); `0032_usage_cache_tokens.sql` adds cache-read / cache-creation token columns to the usage ledger, so Agent-engine turns (whose uncached input is only a small remainder) are metered for what they actually cost; `0031_mcp_connector_state.sql` adds the `mcp_connector_seen` table — the per-(user, connector, item) dedup ledger for MCP-backed ingestion connectors (`connectors/mcp-client.mjs`), the twin of `slack_seen` without a high-water table because MCP tool results carry no orderable cursor; `0030_tool_approvals.sql` adds the `tool_approvals` table — per-(user, tool) "always allow" rows for the act-tool safety gate shared by both chat engines (`llm_agent/tools/gates.mjs`); `0029_agent_sessions.sql` adds the `agent_sessions` table — the chat→SDK-session mapping for the Agent v2 engine (`/agent/v2/*`); `0028_session_memory.sql` adds the `session_memory` table — facts extracted per chat session, deleted wholesale when that session is cleared or removed (distinct from the durable, edit-only `chat-memory.md` project memory); `0026_plan_tasks_symbols.sql` links plan tasks to graph symbols, and `0027_code_graph_source.sql` records which scanner produced each graph row. Earlier: `0025_scip_code_graph.sql` adds the `code_graph` tables behind SCIP ingestion (`POST /kb/ingest-scip`); `0019_usage_limits.sql` adds `usage_ledger`, `model_limits`, and `quota_state` (model usage metering + auto-fallback — see below); `0020_issue_schedule.sql` adds the `issue_schedule` table (per-user gantt scheduling overlay for repo issues — see below); `0021_user_settings.sql` added then `0024_drop_user_settings.sql` removed the vestigial `user_settings` table (cross-machine settings sync was reverted); `0022_sources_user_unique.sql` recreates `sources` to widen its UNIQUE key to `(user_id, kind, ref, chunk_idx)` so two tenants indexing the same ref (e.g. a shared Box folder) no longer collide. |

Notable tables added in recent migrations:

- **`activity`** / **`activity_seen`** (migration `0018_activity.sql`): per-user
  durable feed of auto-generated events. `activity` holds
  `{ kind, title, detail (redacted JSON), link, created_at }`, pruned to the
  newest 500 rows per user; `activity_seen` is a single per-user last-seen cursor
  for the unread badge. Both cascade-delete with the user. The store module is
  `extension/kb/activity.mjs`; the HTTP routes are `GET /kb/activity`,
  `POST /kb/activity`, and `POST /kb/activity/seen`, all handled in
  `extension/routes/router.mjs`. Allowed event kinds are the `ACTIVITY_KINDS` set in
  `extension/kb/activity.mjs`; `model_fallback` is
  emitted when an auto-switch fires (see below).

- **`usage_ledger`** / **`model_limits`** / **`quota_state`** (migration
  `0019_usage_limits.sql`): per-user model usage metering + same-provider
  auto-fallback. `usage_ledger` is an append-only event log
  (`{ provider, model, source, endpoint, input_tokens, output_tokens, runs, ts }`;
  CLI/subscription rows carry null tokens and count as one run) that self-prunes
  to a 90-day window. `model_limits` holds the user-set caps — one row per
  `(provider, model)` the user customised: `{ priority, enabled, limit_value,
  unit ('runs'|'tokens'), window_kind ('daily'|'monthly'), threshold_pct }`;
  built-in chains live in `DEFAULT_CHAINS` so an untouched provider needs no
  rows (`limit_value 0` = uncapped, so the feature is inert until configured).
  `quota_state` records reactive 429/quota exhaustion flags keyed by window so
  they self-expire. All three cascade-delete with the user (`deleteUserCascade`).
  The store + resolver is `extension/kb/usage.mjs`; routes are below.

- **`issue_schedule`** (migration `0020_issue_schedule.sql`): per-user scheduling
  overlay for repository issues, giving GitHub gantt parity with GitLab. GitHub
  issues carry no start/due/estimate/dependency fields, so this table supplies
  them — one row per `(provider, repo, issue_number)` holding
  `{ start_date, due_date, estimate_days, depends_on (JSON issue numbers) }`. The
  backend never calls GitHub; the Mac app reads issues from the provider API and
  merges this overlay client-side. Cascade-deletes with the user. Store module
  `extension/kb/issue-schedule.mjs`; routes `GET`/`PUT`/`DELETE /kb/issue-schedule`
  in `extension/routes/issue-schedule.mjs`.

### Model usage limits — resolution

`resolveModel(db, userId, provider, now, { preferModel })` walks the provider's
enabled chain in priority order: it returns the first model under its
`threshold_pct` (proactive switch), else the first still under 100% (degraded),
else `status: 'paused'` with the earliest window reset (the
"pause-until-reset-when-all-exhausted" rule). When `preferModel` is supplied the
walk starts at that model, so a caller's chosen model is kept when healthy and
only stepped **down** when constrained — never upgraded past what was asked.
`resolveModel` also reports `engaged` (a cap is set or a quota flag fired); the
dispatch layer only overrides the caller's model when engaged, so configuring no
caps changes nothing. Source: `extension/kb/usage.mjs`.

### HTTP routing

| File | Role |
|---|---|
| `extension/routes/router.mjs` | `handleKB()` — top-level `/kb/*` dispatcher |
| `extension/routes/agent.mjs` | Agent-persona and ask-history routes |
| `extension/routes/live.mjs` | SSE live-session routes |
| `extension/routes/planning.mjs` | Planning-agent routes |
| `extension/routes/review.mjs` | Codegen-apply and review-queue routes |

Model usage-limit routes are handled inline in `extension/routes/router.mjs`:
`GET`/`PUT /kb/usage/limits` (read/write the per-model caps),
`GET /kb/usage/summary` (live per-model usage + resolved active model, for the
dashboard), `GET /kb/usage/resolve?provider=&prefer=` (which model to run next —
used by the Auto Tasks path), `POST /kb/usage/record` (record a run from the Mac
CLI path), and `GET /kb/usage/ratelimits?provider=` (latest provider
API-rate-limit snapshot; API-key mode only).

### Vault

| File | Role |
|---|---|
| `extension/server/vault.mjs` | AES-256-GCM encrypt/decrypt, HKDF key derivation, `setSecret`/`getSecret`, `ALLOWED_KEYS` |

---

## 2. Storage contract

### Full DDL

The complete DDL — column types, constraints, indexes, the `search` FTS5 virtual table, and all triggers — is in the generated reference page:

**[`../reference/database-schema.md`](../reference/database-schema.md)**

That page is generated from `extension/kb/migrations/*.sql` and must not be edited by hand. Summary of what is there:

- 24 tables: `activity`, `activity_seen`, `agent_ask_messages`, `agent_feedback`, `audit_log`, `email_seen`, `email_state`, `entities`, `meetings`, `outcomes`, `password_reset_tokens`, `plan_tasks`, `plans`, `rate_limit_buckets`, `refresh_tokens`, `review_items`, `revoked_jti`, `slack_seen`, `slack_state`, `sources`, `user_flags`, `user_repos`, `user_secrets`, `users`.
- 1 FTS5 virtual table: `search` (columns: `meeting_id UNINDEXED`, `entity_id UNINDEXED`, `kind UNINDEXED`, `title`, `body`; tokenizer: `trigram remove_diacritics 1` since `0033` — substring match for 3+ characters in any script; `extension/kb/db.mjs` `buildSearchFilter` sends shorter terms through `LIKE`).
- Triggers maintaining the FTS index automatically on INSERT/UPDATE/DELETE of `meetings`, `entities`, `sources`, `plans`, `plan_tasks`, and `outcomes`.
- 38 explicit indexes (see the reference page's Indexes table).

### SQLite PRAGMAs

Set once per connection inside `getDb()` (`extension/kb/db.mjs:54–62`):

```sql
PRAGMA journal_mode = WAL
PRAGMA synchronous = NORMAL
PRAGMA foreign_keys = ON
PRAGMA busy_timeout = 5000
PRAGMA wal_autocheckpoint = 1000
PRAGMA temp_store = MEMORY
PRAGMA mmap_size = 67108864
```

`mmap_size` is 67,108,864 bytes (64 MiB). `busy_timeout` is 5,000 ms. `wal_autocheckpoint` fires every 1,000 WAL pages. PRAGMAs are applied by iterating the array and calling `db.pragma(p.replace(/^PRAGMA\s+/i, ''))` — they are NOT run inside migrations because PRAGMAs do not survive a transaction context (`extension/kb/migrations/0001_initial.sql:1–3`).

On graceful shutdown (`closeDb()`), the server calls `PRAGMA wal_checkpoint(TRUNCATE)` before closing the handle (`extension/kb/db.mjs:86`).

### ID generation

Non-integer primary keys are minted by `genId(prefix)` (`extension/kb/db.mjs:427–435`):

```javascript
`${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(12).toString('base64url')}`
```

12 bytes of CSPRNG entropy encoded as base64url (16 characters). The timestamp prefix preserves rough sort order.

---

## 3. Migration protocol

Source: `extension/kb/migrations.mjs`.

### `schema_migrations` table shape

Defined at `migrations.mjs:42–49`:

| Column | Type / constraint |
|---|---|
| `version` | `INTEGER PRIMARY KEY` |
| `name` | `TEXT NOT NULL` |
| `applied_at` | `TEXT NOT NULL DEFAULT (datetime('now'))` |
| `checksum` | `TEXT` (nullable — older rows may be NULL) |

### Ordering and application rules

1. Migration files must match `FILE_RE = /^(\d{3,4})_([\w.-]+)\.sql$/` (`migrations.mjs:21`). Files that do not match are silently skipped.
2. Files are sorted numerically by the leading digit prefix (`migrations.mjs:61`), not lexically.
3. Each migration runs inside a `db.transaction()` so it is atomic — either the SQL and the `schema_migrations` INSERT both succeed, or neither does (`migrations.mjs:108–113`).
4. There are no down-migrations. Rollback = restore from backup (`migrations.mjs:10–12`).
5. There is no single schema-version constant. The effective schema version is the `version` of the last row in `schema_migrations` (i.e. the highest-numbered applied migration).

### Checksum algorithm

FNV-1a 32-bit over the full UTF-8 file text (`migrations.mjs:64–75`):

```text
let h = 0x811c9dc5;
for each char: h ^= charCode; h = Math.imul(h, 0x01000193);
return (h >>> 0).toString(16).padStart(8, '0');
```

### Checksum-mismatch behavior

`migrations.mjs:90–106`:

- **In `NODE_ENV=production`**: throws — the server refuses to start.
- **Outside production**: logs a `migration_checksum_mismatch` warning and continues (does not fail).

### Special case: duplicate-column ALTER TABLE

If a migration consists of exactly one `ALTER TABLE … ADD COLUMN` statement and `db.exec()` throws `"duplicate column name"`, the error is swallowed, the migration is recorded as applied, and startup continues (`migrations.mjs:119–136`). This special case is bounded to single-`ADD COLUMN` migrations only; multi-statement migrations re-throw.

---

## 4. Tenancy contract

Every piece of state is scoped to a `user_id`. The following MUST hold:

### (a) `requireUser` guard

Every state-mutating helper MUST call `requireUser(userId)` as its first action. The function is exported from `extension/kb/db.mjs:40–45`:

```js
export function requireUser(userId) {
  if (!userId || typeof userId !== 'string') {
    throw new Error('userId is required for tenanted operations');
  }
  return userId;
}
```

It throws `Error('userId is required for tenanted operations')` on any falsy or non-string value. There is no "legacy fallback" silent path.

### (b) FTS index is shared; hydration is `user_id`-scoped

The `search` FTS5 virtual table is NOT partitioned by `user_id`. An FTS MATCH query returns rows from all tenants. Tenancy is enforced in the hydration step: after fetching FTS hits, `search()` and `findContext()` join each result back to its owning table (e.g. `meetings WHERE user_id = ?`, `plan_tasks WHERE user_id = ?`) and drop any hit whose hydration returns empty (`extension/kb/db.mjs:252–393`, especially lines 277–319 and 324–393).

In `findContext()`, an overshoot strategy is used to handle multi-tenant databases where other users' rows dominate the top of the global BM25 ranking: the first pass fetches `cap * 4` hits; if owned hits come up short and the pass hit its LIMIT, a second pass fetches up to `OVERSHOOT_DEEP_LIMIT = 400` hits (`extension/kb/db.mjs:542`).

### (c) Router reads `req.user.id`; returns 401 if absent

`extension/routes/router.mjs:63–67`:

```js
const userId = req.user?.id;
if (!userId) {
  sendJSON(res, 401, { error: { code: 'AUTH_REQUIRED', message: 'Authenticated user required' } });
  return true;
}
```

The router depends on upstream JWT middleware having already verified the token and attached `req.user` before `handleKB()` is called.

### (d) Legacy rows back-filled to `user_id = 'legacy'`

Migration `0002_multitenancy.sql:74–80` adds `user_id TEXT NOT NULL DEFAULT 'legacy'` to `meetings`, `entities`, `sources`, `plans`, `plan_tasks`, `review_items`, and `outcomes`. Any rows that pre-date multi-tenancy get `user_id = 'legacy'` automatically. A corresponding `users` row with `id='legacy'` is provisioned by the same migration (lines 92–94) with `status='disabled'` so it cannot be used to log in.

---

## 5. Search / FTS algorithm

### `buildMatchExpr(raw, mode)` — `extension/kb/db.mjs:112–122`

This is an unexported module-private function. Its exact behavior:

**Tokenization** (`db.mjs:115–118`):

```js
const tokens = raw
  .toLowerCase()
  .split(/[^\p{L}\p{N}_]+/u)        // split on any non-letter, non-digit, non-underscore
  .filter((t) => t.length >= 2 && t.length <= 64)
  .slice(0, 12);                     // cap at 12 terms
```

- Input is lowercased.
- Split character class: `[^\p{L}\p{N}_]` with the Unicode flag — any character that is not a Unicode letter, Unicode decimal digit, or underscore is a separator.
- Terms shorter than 2 characters or longer than 64 characters are dropped.
- At most 12 terms are kept (hard cap).

**Joining** (`db.mjs:120`):

```js
const joiner = mode === 'or' ? ' OR ' : ' ';
```

- `mode='and'` (default): terms are joined by a space — FTS5 AND semantics (every term must appear).
- `mode='or'`: terms are joined by ` OR ` — any term may appear (used for ranked retrieval).

**Term quoting** (`db.mjs:121`):

```js
return tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(joiner);
```

Each token is wrapped in double-quotes (FTS5 phrase syntax) with internal double-quotes escaped by doubling.

**Empty-query fallback** (`db.mjs:155–235`):

When `buildMatchExpr(q)` returns `null` (empty string, non-string, or all tokens filtered out), the FTS path is skipped entirely. Instead, `search()` returns rows directly from the backing tables ordered by date DESC:

| `kind` filter | Table queried | Order |
|---|---|---|
| `'meeting'` or no filter | `meetings WHERE user_id = ?` | `date DESC LIMIT cap` |
| `'action'`, `'decision'`, `'blocker'` | `entities JOIN meetings WHERE e.kind = ? AND e.user_id = ?` | `m.date DESC LIMIT cap` |
| `'outcome'` | `outcomes WHERE user_id = ?` | `observed_at DESC LIMIT cap` |
| any other kind | `sources WHERE kind = ? AND user_id = ?` | `indexed_at DESC LIMIT cap` |

**`kind` filter values** (`db.mjs:175`, `db.mjs:262–263`):

The `search()` function accepts the following `kind` values:

- Entity kinds: `'meeting'`, `'action'`, `'decision'`, `'blocker'`
- Plan kinds: `'plan'`, `'task'`
- Outcome kind: `'outcome'`
- Source kinds: `'code'`, `'ticket'`, `'qa'`, `'doc'`

The `findContext()` function always queries with explicit kind arguments: `'meeting'`, `'task'`, `'code'`, `'ticket'`, `'blocker'` (`db.mjs:561–621`).

**`limit` cap**: maximum 100 results (`db.mjs:151`):

```js
const cap = Math.max(1, Math.min(100, Number(limit) || 20));
```

Default limit is 20.

---

## 6. Vault crypto

Source: `extension/server/vault.mjs`.

### Key derivation

`vault.mjs:49–52` (function `deriveDataKey`):

```text
data_key = HKDF-SHA256(
  ikm    = config.vaultKey (the LLMIDE_VAULT_KEY env var, interpreted as a Buffer),
  salt   = Buffer.from(String(userId)),
  info   = Buffer.from('llmide-vault-v1'),
  length = 32 bytes
)
```

Hash: SHA-256. Output: 32 bytes (256 bits) — the AES-256 key. A distinct key is derived per user, so compromising one user's derived key does not compromise others.

### Ciphertext byte layout

`vault.mjs:21–24` (constants), `vault.mjs:58–67` (encrypt), `vault.mjs:70–79` (decrypt):

| Offset | Length | Content |
|---|---|---|
| 0 | 1 byte | Key version (`KEY_VERSION = 0x01`) |
| 1 | 12 bytes | IV (random, `crypto.randomBytes(12)`) |
| 13 | variable | AES-256-GCM ciphertext |
| last 16 | 16 bytes | GCM authentication tag |

Total overhead: 1 + 12 + 16 = 29 bytes. Blobs shorter than 29 bytes are rejected at decrypt time (`vault.mjs:72`).

The key-version byte is bound as GCM Additional Authenticated Data (AAD) in the current format (`vault.mjs:63–64`). Blobs written before AAD was introduced are transparently decrypted without AAD on first access and re-encrypted with AAD on the next `setSecret` write (`vault.mjs:82–104`).

### Algorithm

AES-256-GCM (`vault.mjs:58`): `crypto.createCipheriv('aes-256-gcm', key, iv)`.

### Allow-listed vault keys

`vault.mjs:110–137`. Any `setSecret` / `getSecret` call with a key not in this set throws `Error('Unknown vault key: <key>')`:

```text
'github.token'
'backlog.apiKey'
'linear.apiKey'
'slack.webhookUrl'
'slack.botToken'
'email.imapPassword'
'claude.apiKey'
'openai.apiKey'
'google.apiKey'
'custom.apiKey'
'custom.baseUrl'
```

The full array is also exported as `VAULT_KEYS` (`vault.mjs:197`).

### DB storage

Ciphertext is stored as `BLOB` in `user_secrets(user_id, secret_key, ciphertext)`. Setting a secret to `null` or `''` DELETEs the row rather than storing an empty blob (`vault.mjs:149–153`).

---

## 7. See also

- [`../explanation/server-internals.md`](../explanation/server-internals.md) — HTTP server request lifecycle, auth middleware, how `req.user` is attached before `handleKB()` is called.
- [`../explanation/architecture.md`](../explanation/architecture.md) — overall system architecture, where the KB subsystem sits relative to agents, the Mac client, and the extension server.

---

## Regeneration checklist

- [x] Every governed symbol/endpoint/table/prompt is present with its exact shape (no "etc.", no "see code").
- [x] Every magic number, timeout, cap, regex, and crypto parameter is stated.
- [x] Spot-check: the `meetings`/`search` schema, `buildMatchExpr`, the migration protocol, and the vault byte-layout were rebuilt from this page and match source.
- [x] Structured facts link to their extractor-generated reference page (no hand-copied drift).
