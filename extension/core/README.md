# extension/core

Framework-free primitives shared by every higher layer. Anything in
`core/` is allowed to be imported from *anywhere else* in the
extension; nothing in `core/` is allowed to import from a higher
layer.

## What lives here

Env-driven config, HTTP and error helpers, the logger, crypto and sync
envelope primitives, and other framework-free modules; list the folder for the
current set. The import allow-table in `extension/eslint.config.mjs` is the
source of truth for who may import whom.

## Layering rule

```
core  ←  kb  ←  server  ←  providers  ←  agents / llm_agent / connectors / graphkit / guardrails / plugins
                                         routes/  (may import any layer; nothing imports routes)
```

Arrows are "imports". A module on the left **must not** import from
anything on the right. Concretely:

- `core/` imports only Node built-ins and 3rd-party libs.
- `kb/` may import from `core/`.
- `server/` may import from `core/` and `kb/`.
- `providers/` may import from `core/`, `kb/` and `server/`.
- The higher layers (`agents/`, `llm_agent/`, `connectors/`, `graphkit/`,
  `guardrails/`, `plugins/`) each have their own allow-list in the ESLint
  table; they generally should not reach into `server/` internals,
  since request-pipeline concerns are server-only.

When a piece of `server/` looks like it wants to be shared, promote
it down into `core/` rather than letting a lower layer reach up.

## Adding a module

A new file belongs in `core/` if **all** of these hold:

1. It depends only on Node built-ins, npm packages, or other
   `core/` files.
2. It's reasonable for `kb/` (or anywhere else) to call into it.
3. It has no opinion about HTTP routing, auth, or DB schema.

If any of those fail, put it in the layer that owns its concern.
