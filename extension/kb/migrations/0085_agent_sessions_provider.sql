-- 0085: which provider last ran a chat (ADR 0026). A chat whose provider changes must not resume the previous
-- provider's Agent SDK session (that would replay the whole transcript to another company): the route starts a fresh
-- session with a handoff instead. NULL = a row from before this column, read as the first-party Claude engine.
ALTER TABLE agent_sessions ADD COLUMN provider TEXT;
