# llm_agent

All agent runtime for the LLM-IDE Code Assistant lives here. Two
agents share one engine:

- `global/` — the front-line agent. Lean prompt, one tool
  (`ask-internal`). Handles general engineering questions directly,
  delegates anything app-specific to internal.
- `internal/` — the system-aware specialist. Receives the full
  `agentContext` snapshot plus skills (`search-kb`,
  `create-gitlab-issue`). Returns prose or a `pendingTool` to global.

The engine is the Claude Agent SDK (`sdk/`), or the multi-provider
adapter (`adapter/`). Both agents use the same engine, configured with
different prompts and handler sets. Shared mechanism lives beside it:

- `tools/` — tool registry, gates, handlers (`tools/handlers/`), redaction, Jev `decide`.
- `modes/` — mode classification, personas, tier-to-model resolution.
- `memory/` — per-turn memory extraction, persistence and selection.
- `plan/` — the plan pipeline and execute guidance.
- `tasks/` — session-task prompt injection and skill routing.
- `skills/` — skill loader, registry and library.
- `turn/` — per-turn kit: approval policy, tool roots, turn budget.
- `extensions/` — installed extension (plugin) model: install, scan, gate, update.

Mechanism is the folders above. Prompt and tool-description Markdown lives in
`global/` and `internal/` (the latter also holds the context-rendering code in
`internal/context/`); the mechanism folders hold code, not prompts.

Architecture explanation: [`docs/explanation/agent-tools.md`](../../docs/explanation/agent-tools.md)
How to add a skill: [`docs/how-to/add-an-agent-skill.md`](../../docs/how-to/add-an-agent-skill.md)
