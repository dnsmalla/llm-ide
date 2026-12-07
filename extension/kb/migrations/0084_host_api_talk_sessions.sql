-- 0084: the phone's "Talk" speaking-practice transcripts (Host API v1 surface `talk`).
--
-- A talk session is an ordinary chat_sessions row (so it is user-scoped, listed, read and deleted
-- like any chat); this table only marks which rows are talk, so chat.sessions can split the phone's
-- Talk list from its normal Chat list in SQL. Rows go with their chat (ON DELETE CASCADE on the
-- chat_sessions primary key `id`); the user FK cascades from users like the other per-user tables.
CREATE TABLE IF NOT EXISTS host_api_talk_sessions (
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chat_session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  created_at      REAL NOT NULL DEFAULT (strftime('%s','now')),
  PRIMARY KEY (user_id, chat_session_id)
);
