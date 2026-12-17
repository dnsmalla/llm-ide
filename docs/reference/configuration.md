---
title: Configuration reference
applies_to: server, extension
---

# Configuration reference

Every configurable server setting in LLM-IDE. The desktop and extension
settings live in their own UIs and are not listed here.

## Server (`extension/core/config.mjs`)

Every value is sourced from `process.env`. Defaults are dev-safe; the
two starred entries are required in production.

| Env var | Default | Notes |
|---|---|---|
| `NODE_ENV` | `development` | `production` requires the two secrets below. |
| `LLMIDE_JWT_SECRET` *required in prod* | dev-persisted in `kb/.dev-secrets.json` | ≥ 32 chars. Rotating invalidates all sessions. |
| `LLMIDE_VAULT_KEY` *required in prod* | dev-persisted in `kb/.dev-secrets.json` | ≥ 32 chars. Rotating strands stored vault secrets. |
| `LLMIDE_HOST` | `127.0.0.1` | Loopback by default. |
| `LLMIDE_PORT` | `3456` | |
| `LLMIDE_BODY_LIMIT_MB` | `2` | Per-request body cap. |
| `LLMIDE_TRUST_PROXY` | `false` | Enable only behind a trusted reverse proxy. |
| `LLMIDE_DATA_DIR` | *(unset)* | Global per-install data dir (`data.db`, `agent.db`, `backups/`, `agent-sdk/`, `server.log`). The desktop app sets it to `~/Library/Application Support/llm-ide-desktop/core` (Windows/Linux: the same `llm-ide-desktop/core` under LOCALAPPDATA / XDG_DATA_HOME). See [data location](../how-to/maintain-and-restore-database.md). |
| `LLMIDE_DB_PATH` | `<repo>/kb/data.db` | SQLite path (wins over `LLMIDE_DATA_DIR`). |
| `LLMIDE_JWT_ISSUER` | `llmide` | `iss` claim. |
| `LLMIDE_ACCESS_TTL_SEC` | `900` (15 m) | |
| `LLMIDE_REFRESH_TTL_SEC` | `2592000` (30 d) | |
| `LLMIDE_BCRYPT_COST` | `12` | Clamped to 10–14. |
| `LLMIDE_LOG_LEVEL` | `info` (prod) / `debug` (dev) | `trace`–`error`. |
| `LLMIDE_LOG_JSON` | `true` (prod) / `false` (dev) | Force JSON log output. |
| `LLMIDE_DISABLE_REGISTRATION` | `false` | Close `/auth/register` after bootstrap. |
| `LLMIDE_CORS_ORIGINS` | `""` | Extra comma-separated allowed origins. |
| `LLMIDE_ALLOWED_HOSTS` | `""` | Extra comma-separated `Host` header names accepted besides loopback (the Host check is off in hub / remote mode). |
| `LLMIDE_MODEL` | `claude-sonnet-5-5` (the catalog default) | Default Claude model id. A retired id runs as its successor. |
| `LLMIDE_SUMMARIZE_MODEL` | unset | Override for meeting summaries (a heavier model is fine here; the calls are rare). |
| `LLMIDE_MEMORY_MODEL` | unset | Model for memory extraction, which runs after every chat turn. Unset: `LLMIDE_SUMMARIZE_MODEL` or `LLMIDE_MODEL` when that is not a premium model (Opus, Fable, Mythos), else the fast model. A per-turn helper never inherits a premium model from a general setting. |
| `LLMIDE_MODE_CLASSIFY_MODEL` | unset | Model for the `auto` mode classifier (every `auto` turn). Unset: `LLMIDE_MODEL` when it is not a premium model, else the fast model. |
| `LLMIDE_CHAT_EFFORT` | unset | Pin the Agent-engine chat's reasoning effort for every turn (`low`/`medium`/`high`/`xhigh`/`max`, or `default` to send none). Unset: `high` for Plan/Assist Plan/Execute, `medium` for Ask/Review/Document and bare greetings. Never sent on a gateway turn. |
| `LLMIDE_LOOP_EFFORT` | unset | Pin the reasoning effort of every Loop / Factory / Auto Task / Self-Heal agent step (`low`/`medium`/`high`/`xhigh`/`max`, or `default` to send none). Unset: `high` for a step that may write files, `medium` for a read-only review. A gateway step sends none. |
| `BIND_HOST` | `127.0.0.1` | Used by `start.sh` only; container deployments set `0.0.0.0`. |

## Agent skills

Skill markdown lives under `extension/llm_agent/global/` (tools) and
`extension/llm_agent/internal/skills/` (internal skills). Each file has a
YAML frontmatter block that the agent dispatcher reads; a skill is not
configured in JS code. See `extension/llm_agent/README.md`.

## Where does this go?

```text
new server setting
├── Deploy-time value
│       → envStr/envInt/envBool in extension/core/config.mjs
│         + a line in extension/.env.example
│
├── Secret (token, password, API key)
│       → per-user vault (server/vault.mjs, ALLOWED_KEYS)
│
└── Agent behavior (prompt, allowed tools, dispatch rules)
        → skill markdown frontmatter under extension/llm_agent/
```

A setting that doesn't fit any branch is usually a mistake — either it
belongs in code (a constant, not config) or it crosses surfaces and
needs its own ADR.
