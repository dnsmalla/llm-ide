---
title: "Add a model provider"
applies_to: server
---

# Add a model provider

A provider is one entry in the provider catalog. Everything else (chat, tools, skills, plugin skills and subagents,
trusted plugin hooks, MCP servers, approvals, project memory and context, metering and project spend) comes from the
shared system layer and works for it by default ([ADR 0026](../decisions/0026-provider-neutral-system.md)).

## Which door does the provider have?

| The provider speaks | Add it as | Runs on |
|---|---|---|
| The OpenAI chat-completions API (most providers: OpenAI, Gemini, DeepSeek, Z.AI GLM, Mistral, Groq, xAI, OpenRouter, Ollama) | an entry in `extension/server/provider-catalog.json` | the provider adapter (`llm_agent/adapter/`) |
| The Anthropic Messages API (Z.AI `…/api/anthropic`, DeepSeek `…/anthropic`, a LiteLLM proxy) | nothing: the user connects it as a **Claude-compatible endpoint** in Settings, Providers | the Claude engine (Agent SDK) |
| Only a CLI (Codex, Gemini CLI) | not supported for agent work until an OS sandbox exists (`routes/bus/engines.mjs`); use the provider's API instead | — |

A user can always reach a provider that has no entry yet through **OpenAI-compatible endpoint** in Settings,
Providers. Add an entry when the provider deserves a one-click connection with known models and tool support.

## Add a catalog entry

1. Add one object to `providers` in `extension/server/provider-catalog.json`, next to a similar provider:
   - `id` (lowercase, stable: it becomes the connection id `custom:cat-<id>`), `name`, `baseURL` (the OpenAI-compatible
     base, without `/chat/completions`), `keyRequired`, `local`, `listKind` (`openai` for a `GET /models` list).
   - `chatPatterns` / `excludePatterns`: which listed model ids are chat models.
   - `toolPatterns`: model ids the provider's own documentation says support tool calling (`toolsSource: inferred`);
     `unverifiedToolPatterns` for ids only third parties vouch for (shown as "tools (assumed)"). Unknown ids get no tools.
   - `models`: a small static table (`id`, `contextWindow`, `toolsSupported`), used when the live list cannot be read.
   - `docsUrl`, and `notes` for anything a user must know (for example another endpoint for a subscription plan).
2. A hosted entry keeps its own `baseURL`: a key is never sent to a host the catalog did not name. A provider with
   several endpoints (a plan or a region) gets the general one; the others are added as OpenAI-compatible endpoints.
3. Update the two pinned lists: `WANT` in `extension/tests/provider-catalog.test.mjs` and the provider count in
   `extension/tests/provider-catalog-route.test.mjs`, and add a capability test for the entry's patterns.
4. Run `cd extension && node --test tests/provider-catalog*.test.mjs tests/provider-turn.test.mjs`. The **registry
   contract** test in `provider-turn.test.mjs` runs a tool-using chat on every hosted entry that has a static
   tool-capable model, so a new entry is checked end to end without any other code.

Optional: a measured prompt-cache lifetime in `CACHE_TTL` (`extension/providers/route-policy.mjs`); without one the
router assumes 10 minutes, which only affects how it prices a switch.

## What you do not touch

No route, engine or UI code. The Settings list, the model picker, Model routing tiers (`custom:cat-<id>`), fallback,
approvals and the extension features all read the catalog and the shared layer.
