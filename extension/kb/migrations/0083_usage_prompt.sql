-- 0083: the prompt a usage row ran, as `id@version` (schema/prompts). Nullable, no backfill: older rows stay NULL.
ALTER TABLE usage_ledger ADD COLUMN prompt TEXT;
