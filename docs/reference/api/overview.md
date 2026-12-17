---
title: API overview
---

# API overview

> Hand-written narrative tour of the API. For per-endpoint detail with schemas, see the [generated reference](index.md) (rendered from `openapi.yaml`).

Human-readable summary of the LLM-IDE server API. For the machine-readable spec see [`openapi.yaml`](openapi.yaml).

- **Base URL** — `http://127.0.0.1:3456`
- **Auth** — `Authorization: Bearer <access_token>` for everything except the public routes below
- **Versioning** — `SERVER_API_VERSION` reported by `GET /health`; the client compares against its `REQUIRED_ENDPOINTS` allowlist and surfaces a "restart server" banner on mismatch. The bump rule is in `schema/http/SCHEMA.md`.
- **Error envelope** — `{ "error": { "code": "...", "message": "...", "details": {} } }`
- **Feature set** — `LLMIDE_FEATURES` (comma-separated enabled feature keys, set by the desktop host from the user's enabled features; unset/empty = all) prunes feature-owned route groups. See [Feature-pruned routes](#feature-pruned-routes)

## Error codes

| Code | Meaning |
|---|---|
| `AUTH_REQUIRED` | Missing or invalid bearer token |
| `FORBIDDEN` | Authenticated but the resource isn't yours |
| `NOT_FOUND` | No such resource |
| `VALIDATION_FAILED` | Request body failed schema or range checks |
| `GUARDRAIL_FAILED` | Reserved — not currently emitted by the server |
| `RATE_LIMITED` | Token bucket exhausted — see `Retry-After` header |
| `UPSTREAM_ERROR` | Claude CLI, GitHub, or another upstream failed (emitted via raw `sendJSON` — not an AppError) |
| `INTERNAL_ERROR` | Unhandled — check server logs with `LLMIDE_LOG_LEVEL=debug` |

## Public routes

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/health` | Status, schema version, uptime, endpoint list, enabled `features`. When the server was started with `LLMIDE_CORE_NONCE` (the desktop host does this) it also echoes it as the `x-llmide-nonce` response header, so the host can tell its own server from another process on the port. Header only; the body is unchanged |
| `GET` | `/launch-app` | Deep link (`llmide://`) into the desktop app |
| `POST` | `/auth/register` | Create an account |
| `POST` | `/auth/login` | Exchange password for access + refresh tokens |
| `POST` | `/auth/refresh` | Rotate refresh token, mint new access token |
| `POST` | `/auth/host-session` | Local/SSH core only: the app proves itself (header `x-llmide-host-nonce`, or `x-llmide-redeem-key` on an SSH server core) and gets the owner's session; 404 on a hub, remote bind or non-loopback peer |
| `POST` | `/auth/pair` | Trade a one-time pairing code (from `POST /auth/pair-code`, owner JWT) for a session; 401 `PAIR_CODE_INVALID` |
| `POST` | `/auth/logout` | Revoke refresh token |
| `POST` | `/kb/agent/bot-relay` | Caption relay from a self-hosted bot (signed) |

## Authenticated routes

### Account

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/auth/me` | Current user profile |
| `POST` | `/auth/me/password` | Change password |
| `POST` | `/auth/me/secrets` | Set/delete a vault entry (allow-listed keys only) |
| `POST` | `/auth/me/audit` | Read your own audit log |
| `POST` | `/auth/me/repos` | Manage local-repo allowlist for code-sync / PR generation |

### AI

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/generate-notes` | Structured meeting notes (language-aware) |
| `POST` | `/generate-docx` | DOCX export with the bundled template |
| `POST` | `/generate-questions` | Localised follow-up questions |
| `POST` | `/extract-entities` | Action / decision / blocker extraction |

### Knowledge base

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/kb/ingest` | Add a meeting and its entities |
| `POST` | `/kb/ingest-code-graph` | Load the project's generated code graph (`system/graph/graph-code.json`) into the code index (feature `code_graph_3d`) |
| `GET` | `/kb/search?q=…` | Unified search across all KB types |
| `GET` | `/kb/stats` | Counts by table |

### Connectors

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/kb/connect-git` | Index a local repo into `sources` |
| `POST` | `/kb/connect-github-issues` | Pull issues from GitHub into `sources` (up to 20 pages of 100 per run; a run that stops early deletes nothing and may answer `retryAfter`) |
| `GET` | `/kb/issues?repo=…&state=…&offset=…&limit=…` | One page of indexed issues: `issues`, `total`, `hasMore`, `nextOffset` (API 105, `docs/spec/api-server.md` 7j) |
| `POST` | `/kb/connect-qa` | Index QA pairs |

### Planning

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/kb/generate-plan` | KB-grounded plan from a meeting or query |
| `POST` | `/kb/analyze-risks` | Annotate plan tasks with risk scores |
| `POST` | `/kb/code-sync` | FTS5 lookup of touched files per task |
| `GET` | `/kb/plan-task/assignments` | The caller's plan-task assignments across projects (API 130) |
| `POST` | `/kb/plan-task/assign` | Assign/reassign a task to a project member (omitted `userId` = me) |
| `POST` | `/kb/plan-task/unassign` | Clear a task's assignment |
| `GET` | `/projects/:id/plan-tasks` | One project's plan tasks with assignees (project member) |

### Action

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/kb/dispatch` | Send a task to GitHub / Backlog / Linear / Slack |
| `POST` | `/kb/generate-code` | Generate a code change for a task (queued for review) |

### Review

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/kb/review/submit` | Add an item to the review queue |
| `POST` | `/kb/review/list` | List queue, optionally filtered |
| `POST` | `/kb/review/approve` | Approve and dispatch |

Notes (API v75+):

- `POST /kb/review/approve` accepts optional `config` (target credentials: `token` / `apiKey`) and `pr` (`ghToken`) objects. Precedence: approve body, then credentials held in memory from submit, then the per-user vault (`github.token`, `backlog.apiKey`, `linear.apiKey`). Credentials are never persisted and all `/kb/review/*` responses redact `token` / `apiKey` / `secret` / `password` leaves from `payload`.
- `422 CREDENTIAL_REQUIRED` — the only failing guardrail is the missing credential. The item stays `pending`; retry with `config` / `pr` or save the credential to the vault. Any other guardrail failure is `422 GUARDRAILS_FAILED` and auto-rejects the item.
- `409 REVIEW_CONFIG_MISMATCH` (also on `POST /kb/dispatch`) — the request `config` names a destination different from the approved review's.

### Outcomes

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/kb/outcomes/refresh` | Trigger an outcome poll |

### Live session

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/kb/live/<id>/append` | Append a finalised utterance |
| `POST` | `/kb/live/<id>/finalize` | Close the live session |
| `GET` | `/kb/live/<id>` | Read current state |

### Meeting agent

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/kb/agent/dispatch` | Start the agent against a session |
| `POST` | `/kb/agent/stop` | Stop a running agent |
| `GET` | `/kb/agent/runs` | List agent runs |
| `GET` | `/kb/agent/diagnose` | Layered status check for the side panel |
| `POST` | `/kb/agent/feedback` | 👍 / 👎 / 💤 verdict on an agent question |
| `GET` | `/kb/agent/feedback/stats` | Aggregate feedback |
| `GET` | `/kb/agent/persona` | Read persona prompt |
| `PUT` | `/kb/agent/persona` | Update persona prompt |

## Feature-pruned routes

The desktop app can run without some features and starts its core with the same list in `LLMIDE_FEATURES` (for example `agent_chat,file_explorer,terminal`). The server then never imports a disabled feature's route module, and that module's paths answer:

```json
{ "error": "feature_disabled", "feature": "auto_tasks" }
```

with status `404`. The body is deliberately not the usual error envelope, so a client can tell a disabled feature from an unknown route.

| Feature key | Paths |
|---|---|
| `auto_tasks` | `/kb/loop/*` (`/kb/loop/agent-run`) |
| `gantt_issues` | `/kb/issue-schedule` |

`GET /health` reports the applied set as `features` (`null` = every feature, otherwise the sorted enabled keys) and leaves the disabled paths out of `endpoints`. The Chrome extension's `REQUIRED_ENDPOINTS` are all always-on, so any feature set satisfies it. `doc_gen` prunes `/generate-doc` only (its module is `routes/doc-gen.mjs`); `/generate-docx` is always on because the Chrome extension's ExportMenu calls it. Unknown keys are ignored with one warning line. `code_graph_3d`, `gantt_issues` and `doc_gen` are dropped when `file_explorer` is not enabled, the same rule the desktop build applies.

## Project roles (API 126)

Per-project team roles ([ADR 0022](../../decisions/0022-project-scoped-team-roles.md)). A team member with no
project row is a viewer on that project (read/Ask only); a global team owner/admin overrides every project.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/projects` | The caller's projects with their effective role, mode and permissions |
| `GET` | `/projects/:id/members` | A project's explicit members (project admin) |
| `POST` | `/projects/:id/members` | Add an existing team member by email (project admin) |
| `PATCH` | `/projects/:id/members/:userId` | Change role / max mode / monthly USD cap |
| `DELETE` | `/projects/:id/members/:userId` | Remove the row; the member falls back to viewer |

`GET /auth/me` also returns `projects`. `POST /kb/projects/register` creates/updates the canonical project row
and makes a new project's creator its owner. Membership writes are audited and written through to `team.yaml`.

## Rate limits

Profiles are tuned per workload. Defaults:

| Profile | Routes | Limit |
|---|---|---|
| `llmHeavy` | `/generate-*` | 3 burst / 30 s |
| `dispatch` | `/kb/dispatch`, `/kb/review/approve` | 4 burst / 10 s |
| `outcomePoll` | `/kb/outcomes/refresh` | 1 / 30 s |
| `kbWrite` | `/kb/ingest`, `/kb/live/*` | 20 / 10 s |
| `authPublic` | `/auth/register`, `/auth/login` | 5 / 60 s per IP |

`429` responses include `Retry-After` in seconds.

## Example: end-to-end ingest + notes

```bash
# 1. Login
TOKEN=$(curl -sX POST http://127.0.0.1:3456/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"me@example.com","password":"…"}' | jq -r .accessToken)

# 2. Ingest a meeting
curl -sX POST http://127.0.0.1:3456/kb/ingest \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"title":"Sync","segments":[{"speaker":"Alice","text":"Ship by Friday"}]}'

# 3. Generate notes
curl -sX POST http://127.0.0.1:3456/generate-notes \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"transcript":"…","language":"en-US"}'
```
