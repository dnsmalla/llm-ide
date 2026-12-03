-- 0081: LLM progress, per user (Loop C, P5). `llm_updates` is one row per detected change the user accepts or
-- dismisses: a new Claude model in the live list (`model:<id>`) or a newer Agent SDK release (`sdk:<version>`).
-- `llm_known_models` is the set of model ids already seen for the user, so a first scan seeds it and creates nothing.
CREATE TABLE IF NOT EXISTS llm_updates (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('model','sdk')),
  subject TEXT NOT NULL,
  detail TEXT,
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','evaluating','proposed','failed','accepted','dismissed')),
  eval TEXT,
  detected_at INTEGER NOT NULL,
  decided_at INTEGER,
  PRIMARY KEY (user_id, id)
);
CREATE TABLE IF NOT EXISTS llm_known_models (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, model)
);
