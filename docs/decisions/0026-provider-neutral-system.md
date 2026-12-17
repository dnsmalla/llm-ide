---
title: "0026. One system layer for every model provider"
status: accepted
date: 2026-12-13
amends: "the agent-kit decision of 2026-10-30 (non-Anthropic providers get a small separate adapter)"
---

# ADR 0026: One system layer for every model provider

**Status:** Accepted (user direction 2026-12-13). Phases 1–5 are built (2026-12-13).

## Context

The user wants the product to work the same whatever model provider runs it, and to work when two or more providers
are in use at once. "We do not think about the provider: when we add a provider, it works by default from our
system settings."

What happens today (surveyed 2026-12-13 at 9b9bc6268):

| | Claude, or a Claude-compatible endpoint (Z.AI GLM `/api/anthropic`, DeepSeek `/anthropic`, Ollama, LiteLLM) | Any other provider (OpenAI and its Codex models, Gemini, DeepSeek or GLM over their OpenAI-style API, Mistral, Groq, OpenRouter, xAI, Ollama `/v1`) |
|---|---|---|
| Chat path | Claude engine (Agent SDK) | Provider adapter, **only with `LLMIDE_ROUTER=on`** (default off). Otherwise the chat is refused: "not Anthropic-compatible" |
| Skills (invoked, mode, plugin) | yes | no |
| Plugin `/` commands | yes | yes (expanded in the route) |
| Plugin subagents | yes | no |
| Plugin hooks | yes (trusted plugins) | skipped without a word |
| MCP servers | yes | yes, when provider tools are on |
| Memory, project facts, session memory, recent work, git state, attachments, images, language | yes | no |
| Approvals (saved rules, permission mode, authority re-check) | yes | partly |
| Loop / Factory / Controller agent steps | yes | no: a role routed there silently runs on Claude |
| Per-model caps, price, project spend | yes | metered at Claude's price, no caps, no project tag |

The reason is structural. The system features are assembled inside the Claude engine (`buildEngineOptions` in
`llm_agent/sdk/engine.mjs`, a module that imports the SDK), so the adapter cannot reuse them and has grown its own
partial copy. And providers are described in 4 registries plus about 12 hard-coded lists (`PROVIDERS`, the catalog,
two runtime stores, the UI's built-ins; `API_ADAPTERS`, `MODELS_ENDPOINT`, `PROVIDER_RE`, `DEFAULT_CHAINS`, vault key
names, CLI facts in 5 places, the `custom:cat-` test copied 7 times): adding a built-in provider touches about 12 files.

## Decision

Three layers. Only the bottom one knows about a vendor.

1. **System layer (provider-neutral, SDK-free).** One module builds a turn's *kit* from our settings: the system
   text (persona, language, system context, guidance, user persona, mode skill), the turn context (invoked skills,
   memory, project facts, session memory, recent work, git state, attachments, images), the extensions (MCP servers,
   plugin skills, subagents, trusted hooks), the tool policy for the mode, the approval gate and the budget. Both
   drivers consume the same kit, so a feature added to the system layer reaches every provider.
2. **Provider registry (one entry per provider).** `extension/providers/providers.mjs` (`PROVIDERS`, with model data in `provider-models.mjs`) describes each provider once:
   its doors (an Anthropic Messages URL, an OpenAI-compatible URL, a CLI), key name, models endpoint, model patterns,
   tool support, cache lifetime, price source. Every list in the code is derived from it. A new provider is one
   entry, plus a key in Settings.
3. **Drivers ("links").** The *Claude engine* driver serves any provider with an Anthropic door; the *adapter* driver
   serves any provider with an OpenAI-compatible door. `driverFor(provider)` picks from the registry, never from an
   id prefix. A CLI door (Codex, Gemini) stays disabled for agent work until an OS sandbox exists (`routes/bus/engines.mjs`).

**Several providers at once.** A chat keeps its own provider; a change of provider in a chat always starts a fresh
session with a handoff (also with the router off, so a Claude transcript is never replayed to a gateway); Model
routing roles (loop, plan, review, internal…) may each name a different provider, and a role routed to a provider
without an Anthropic door runs on the adapter driver instead of silently falling back to Claude.

**Safety stays in the system layer.** Provider tools stay opt-in (`toolsEnabled`, default off: user decision
2026-12-13), with a one-click hint in a provider chat. Approvals, read confinement, workspace trust, hook trust,
MCP consent and the USD caps are the same code for every driver.

## Phases

Each phase ships on its own, keeps every existing test green and adds the tests named.

1. **System layer.** Move the context assembly out of `engine.mjs` into `llm_agent/turn/turn-kit.mjs` (SDK-free);
   the engine builds its SDK options from the kit. No behaviour change (the engine's prompt tests pin it), and
   bench-neutral for Claude turns. One shared `driverFor(provider)` replaces the 7 copies of the `custom:cat-` test.
2. **The adapter consumes the kit.** System text and turn context; all request fields forwarded (language, skills,
   attachments, plan flags, permission mode, authority check, project id, USD cap); a `skill` tool (list and load
   SKILL.md, plugin skills included); a `subagent` tool (a nested read-only adapter turn); a hook runner for trusted
   command hooks (UserPromptSubmit, PreToolUse, PostToolUse, the Claude Code protocol); the shared approval gate;
   session memory written after the turn; project-tagged ledger. Adapter chats no longer need `LLMIDE_ROUTER`, and
   a provider chat with tools off shows a one-click hint. Test: a **parity contract** runs one request through both
   drivers with fakes and asserts the same skills, MCP servers, subagents, hooks, memory and approvals reach the model.
3. **One provider registry.** The provider catalog (`extension/server/provider-catalog.json`) is that registry: an
   OpenAI-compatible provider is one entry, and chat, tools, skills, plugins, hooks, MCP, approvals and metering follow
   from the shared layer ([how-to](../how-to/add-a-model-provider.md)). Z.AI (GLM) is added. A **registry contract**
   test runs a tool-using chat on every hosted entry from its entry alone. The older built-in lists (`PROVIDERS`,
   `API_ADAPTERS`, `MODELS_ENDPOINT`, `DEFAULT_CHAINS`, the vault key names, the UI's built-ins) serve the one-shot
   and CLI paths; they move onto the catalog with the per-model caps and prices of phase 4.
4. **Several providers at once.** Every provider change in a chat starts a fresh session with the handoff, router
   or not (`agent_sessions.provider`, migration 0085), so a transcript is never replayed to another provider; streaming
   notes honour Model routing. **Prices stay an estimate** (user decision 2026-12-13): a non-Claude model's cost is
   estimated at the Claude fallback family's rates, which is what the monthly and project caps read; no per-provider
   price table is kept. Per-model limit chains for catalog providers and folding the older built-in lists onto the
   catalog are left for when a provider needs them.
5. **Loop, Factory and Controller on any provider.** A Loop or Factory agent step on a catalog provider runs on the
   provider adapter (`llm_agent/adapter/loop-turn.mjs`): the same arguments and result as the Claude step, the same
   file tools by name (Read, Glob, Grep, Edit, Write, `find-code`, `run-checks`, StructuredOutput) behind the same
   confinement (`loopToolRefusal`, moved with the other SDK-free Loop helpers to `llm_agent/turn/loop-tools.mjs`), the
   same no-progress stop, changed-path tracking and USD budget (`turn/turn-budget.mjs`, as a token ceiling at the
   estimated rate). Model routing may give the loop, plan, review and autoTasks roles a catalog provider. It needs
   provider tools on (Settings, Providers). The Controller's agent step (a chat turn) takes the Loop role's provider
   and model from Tiers & Roles (`roleRoute`, read when the step's chat is made); its planner already takes Plan.

## Consequences

- One place to add a provider and one place to add a system feature; the parity contract test keeps the drivers equal.
- A provider without tool calling still chats, but its notices say plainly what it cannot do.
- Codex and Gemini as CLI agents stay off (no sandbox); their models are reachable through their APIs.
- Cost: phases 3 and 5 are the large ones. Phase 1 must not change a Claude turn's prompt.
