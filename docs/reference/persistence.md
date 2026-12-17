---
title: Persistence reference
applies_to: server, extension
---

# Persistence reference

Every persistent store in LLM-IDE, with location, schema shape,
version mechanism, and migration policy.

## SQLite KB (server)

| | |
|---|---|
| Location | `LLMIDE_DB_PATH`; else `LLMIDE_DATA_DIR/data.db` (the desktop app sets it to `~/Library/Application Support/llm-ide-desktop/core`); else `<repo>/kb/data.db` |
| Engine | SQLite, WAL mode, FTS5, foreign keys on |
| Schema version | Tracked in the `schema_migrations` table |
| Migrations | `extension/kb/migrations/NNNN_*.sql`, applied at server start by `extension/kb/db.mjs` |
| Policy | **Append-only.** Adding tables / columns is fine; renaming or dropping columns requires a numbered migration and a deprecation window. See ADR-0008. |

Tables: see `docs/explanation/architecture.md` § Storage.

## Team assignments (server)

| | |
|---|---|
| Location | `<LLMIDE_DATA_DIR>/team.yaml` (desktop: `~/Library/Application Support/llm-ide-desktop/core/team.yaml`); with no data dir, beside `data.db` (`<repo>/kb/team.yaml`) |
| Shape | Strict YAML subset: `members:` → `<email>:` → `role`, `max_mode`, `usd_cap_month` (2-space indent, `#` comments) |
| Written by | The core on first boot only, from the current `members` rows; the user edits it by hand thereafter |
| Read by | `extension/kb/team-yaml.mjs` exactly once per boot, after migrations; invalid files refuse the boot |
| Default | An account not listed is `viewer`, `read_only`, 20 USD/month |
| Audit | Every actual change is an `audit_log` row with actor `team.yaml` (from/to only) |

See [ADR 0021](../decisions/0021-team-hub.md) and `extension/CLAUDE.md` "Team Hub YAML assignments".

## Keychain and server vault

| | |
|---|---|
| Server vault | `user_secrets(user_id, key, ciphertext)` table; ciphertext = `version ‖ iv(12) ‖ aes-256-gcm ‖ tag(16)` |
| Server allowed keys | 11 keys: `github.token`, `backlog.apiKey`, `linear.apiKey`, `slack.webhookUrl`, `slack.botToken`, `email.imapPassword`, `claude.apiKey`, `openai.apiKey`, `google.apiKey`, `custom.apiKey`, `custom.baseUrl` (authoritative list in `server/vault.mjs`) |
| Migration policy | The leading byte of every ciphertext is a version tag — bump it (and add a parallel decrypt branch) when rotating crypto. See ADR-0007. |

## Schema-change checklist (server)

Before renaming or removing a column, a JSON field in a team or vault file,
or any other persisted shape, work through this list:

1. **Did you add a migration under `extension/kb/migrations/`?**
   ADR-0008 (append-only migrations) is the reason for the rule; the
   `schema_migrations` table is the enforcement.
2. **Is the rename load-bearing?** A SQLite column can sometimes be
   shadowed by a view to keep the old name working. For a JSON key, it is
   almost always cheaper to add a new field and leave the old one alone.
3. **Did you keep the old read path for one release cycle?** New writes use
   the new shape; reads must tolerate the old shape until then.
4. **Is there a corrupt-file backup?** Match the pattern of undecodable
   files being renamed aside rather than overwritten.
