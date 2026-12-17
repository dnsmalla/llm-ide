---
title: Agent runtime
status: stable
---

# Agent runtime

!!! info "Rebuild-grade detail"
    Exact contracts (skills, sub-model cascade, `runClaude`, dispatch) are in [`../spec/agent-runtime.md`](../spec/agent-runtime.md). The chat wire format is `schema/agent-v2/SCHEMA.md`; the provider adapter turn is in [`../spec/provider-catalog.md`](../spec/provider-catalog.md).

**Related reference:** [`reference/agent-skills.md`](../reference/agent-skills.md)

## What it is

The agent runtime is the machinery behind interactive chat: one turn engine, the tool and skill system, and the HTTP surface that streams events to the clients. It lives under `extension/llm_agent/` and `extension/agents/`.

The earlier two-agent text-fence loop (`runtime/loop.mjs`, `<<<TOOL_CALL>>>` fences, depth 0/1/2) and `POST /code-assist` are gone; `/code-assist` answers 404. Their history is in [agent-tools.md](agent-tools.md) and ADRs 0011 and 0012.

## Engines and entry point

- **HTTP surface** — `extension/routes/agent-v2.mjs` (`POST /agent/v2/stream`, an SSE stream of one chat turn; `POST /agent/v2/decision` answers a parked question) and `extension/routes/agent-v2-router.mjs` (per-session provider/model route).
- **Agent SDK engine** — `extension/llm_agent/sdk/engine.mjs`, the default; lazy-loaded, never on the boot path. All Claude SDK/CLI knowledge stays in `sdk/` and `extension/providers/` ([claude-linker.md](claude-linker.md)).
- **Multi-provider adapter** — `extension/llm_agent/adapter/` (`provider-turn.mjs`, `loop-turn.mjs`, `tool-bridge.mjs`) runs a turn on non-Claude providers.

Shared mechanism sits beside the engines: `tools/` (registry, gates, handlers, redaction), `modes/` (mode classification, personas, tier-to-model), `memory/`, `plan/`, `tasks/` and `skills/`. Prompt content (`global/`, `internal/`) is Markdown; code never lives there.

## Tools and approvals

Skills are Markdown files declaring name, kind (`read` or `write`) and arguments; the same file is the human description and the agent's manual. Tools that change state go through the approval flow (`approval_request` / `approval_resolved` events) before running. The catalog is in [`reference/agent-skills.md`](../reference/agent-skills.md); adding one is in [how-to/add-an-agent-skill.md](../how-to/add-an-agent-skill.md).

## Pipeline agents and the meeting agent

Server pipeline modules in `extension/agents/` (planner, risk, codegen, dispatcher, outcome-watcher, meeting-agent, ...) are not chat engines. Every LLM call still goes through `extension/providers/runtime.mjs` (`runClaude`).

The meeting agent is a co-pilot: it never types into the meeting. Drafted questions are appended to the `/kb/live/:sessionId` stream as `[agent ?]` rows for the user to read and ask. See [meeting-agent.md](meeting-agent.md).

## See also

- [`spec/agent-runtime.md`](../spec/agent-runtime.md)
- [agent-tools.md](agent-tools.md) — design history
- [ADR 0001 — Claude CLI, not API key](../decisions/0001-claude-cli-not-api-key.md)
