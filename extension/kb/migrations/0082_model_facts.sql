-- 0082: model facts (P2-T1). The context window and max output tokens each model reports through the Agent SDK's
-- per-model usage, so budgets follow the model instead of a hand-written table. Install-wide on purpose: these are
-- public facts about a model, not a user's data, so there is no user_id.
CREATE TABLE IF NOT EXISTS model_facts (
  model TEXT PRIMARY KEY,
  context_window INTEGER NOT NULL,
  max_output_tokens INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
