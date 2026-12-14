-- 0086: issue generation reconciles the issue it already filed. The source link keeps the content hash it was filed
-- with; a rerun with changed title/body updates that issue rather than leaving a stale checklist. Meeting-action
-- links and task rows leave this null.
ALTER TABLE issue_source_links ADD COLUMN content_hash TEXT;
