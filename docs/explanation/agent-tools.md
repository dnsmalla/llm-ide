---
title: Agent tools — design and history
status: stable
---

# Agent tools — design and history

> Why chat tools have the shape they do. For the "how do I add a tool" recipe, see [how-to/add-an-agent-skill.md](../how-to/add-an-agent-skill.md). Engines and entry points: [agent-runtime.md](agent-runtime.md).

## Current state

Tools reach the model through the live engines: the Agent SDK engine (`extension/llm_agent/sdk/`) and the multi-provider adapter (`extension/llm_agent/adapter/tool-bridge.mjs`). Tool definitions, gates and handlers live in `extension/llm_agent/tools/`; skill Markdown lives in `extension/llm_agent/global/` and `internal/`. Events and approvals reach the client over the `agent/v2` SSE stream (`schema/agent-v2/SCHEMA.md`). Contracts: [`spec/agent-runtime.md`](../spec/agent-runtime.md).

## History

The first design ran a text-fence loop: two agents (global and internal) shared one engine, the model emitted `<<<TOOL_CALL>>>` fences, and `POST /code-assist` carried the turn. It was removed (the `runtime/loop.mjs` / `fence.mjs` / `route.mjs` files are gone and `/code-assist` answers 404). [ADR 0011](../decisions/0011-fence-convention-over-cli.md) and [ADR 0012](../decisions/0012-global-internal-agent-split.md) record the original reasoning and are marked superseded.

## Decisions that still hold

- **Skill files, not inline schemas.** Adding a capability is mostly a Markdown drop (frontmatter, when-to-use, examples), and the body doubles as the agent's manual.
- **Write tools need approval.** State-changing tools pause for an explicit user decision before they run.
- **Redaction stays.** Embedded external text has `<<<` / `>>>` markers neutralised (`extension/llm_agent/tools/redaction.mjs`; spec §3).

## See also

- [how-to/add-an-agent-skill.md](../how-to/add-an-agent-skill.md)
- [Engineering invariants — local server](invariants.md#local-server-extensionservermjs)
