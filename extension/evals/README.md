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

## Running

`adapters.mjs` builds the adapters for `email-classify`, `connector-classify`, `summarize` and `risk` (the real features, each with the model forced). The `risk` case input is `{ tasks }`, and its output is the plan with each task's `risk` and `riskReason`. `scripts/eval.mjs` is the CLI.

- `make eval-check`: validates every case and runs the CLI and adapter tests. No model call. Part of `make regression`.
- `make eval MODEL=<id> [SET=small|full]`: runs the cases against a real model. It costs money. `SET` defaults to `small`. For one family, run `node scripts/eval.mjs --model <id> --family summarize`.
- `node scripts/eval.mjs --compare A.json B.json`: prints the cases that changed between two runs, the summary of each, and a verdict (`better`, `worse` or `same`).

A real run spends money. It calls the model through `ANTHROPIC_API_KEY` when that variable is set, else through your logged-in `claude` CLI (your subscription). The run uses a throwaway user, so the Anthropic keys stored in Settings are not used. A failed API call may fall back to the CLI within the same run. `estimatedUsd` is an estimate from the model price table in `kb/usage.mjs`, not a bill.

Exit codes: `0` when the run completes (failed cases still exit 0; read the pass rate), `1` for an infrastructure error (a missing case, a write failure, a thrown adapter setup), `2` for bad usage. There is no `--fail-under` threshold.

Each real run uses a temp data dir that is deleted afterwards. The result file is written to the OS temp dir as `eval-<model>-<timestamp>.json` (override with `--out FILE`) and holds `meta` (model, set, family, git HEAD), one entry per case with its checks, and `totals`. Each case records the `prompt` ref it ran (`id@version`, from the adapter's feature, or null), its `usage` (input, output, cache read and cache creation tokens from the usage ledger) and `estimatedUsd`; the totals sum both. The printed summary gives the pass rate, mean score, median time, tokens and estimated USD, and one line per failed case.

A case that times out may keep running in the feature after the runner moves on, so its usage can fold into the next case's numbers. Use `--timeout` generously when measuring cost.
