# Golden evals

Purpose: tell whether a model, prompt or SDK change makes a feature better or worse (P4 of `docs/superpowers/plans/2026-12-03-llm-skeleton.md`). Cases are replayed through a feature with a chosen model, scored by deterministic checks, and two runs are compared.

Files: `checks.mjs` (scoring), `cases.mjs` (loading and validation), `run.mjs` (`runEval`, `compareEvalRuns`).

## Case format

One JSON file per case at `<cases dir>/<family>/<id>.json`:

```json
{ "id": "email-invoice-1", "family": "email-classify", "sets": ["small", "full"],
  "input": { "subject": "Invoice 42", "body": "..." },
  "checks": [ { "type": "equals", "path": "category", "value": "receipt" } ],
  "note": "optional why" }
```

## Check types

`equals`, `oneOf`, `includes`, `notIncludes`, `matches`, `minItems`, `maxItems`, `minLength`, `maxLength`, `type`. Each takes a dotted `path` (`""` = whole output). A check may set `"required": false`: it counts toward the score but not toward pass.

## Sets

- `small`: run automatically for every proposed change.
- `full`: run by hand or before a release.

## Adapters

`runEval` takes `adapters: { [family]: async (input, { model }) => output }`. An adapter calls the real feature (for example `classifyEmail`) with an injected `_runClaude` that forces the given model, and returns the parsed output. A missing adapter or a throw is recorded as an error for that case.

## Rules

Cases must be deterministic to score. There is no LLM judge yet: every check is a plain comparison, so a case must have an answer that a string or shape check can decide.

- `notIncludes` passes when the path is absent (there is nothing to include). If presence matters, pair it with a `type` check.
- Patterns must stay simple. Cases are trusted, repo-authored files and nothing guards against a slow regex, so avoid catastrophic constructs such as nested quantifiers (`(a+)+`).
- Each case needs at least one required check. A case file over 1 MiB is rejected at load time.
- `runEval` aborts a case after `timeoutMs` (default 120 s): the adapter gets `signal` and the case is recorded with `error: "timeout after N s"`.
