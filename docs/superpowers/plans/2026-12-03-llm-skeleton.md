# Plan: a strong LLM skeleton that heals itself and keeps up with better models

Written 2026-12-03 at `4c933d3c6`, from four read-only surveys of that day (the Loop's boundaries, the LLM layer,
existing plans and decisions, and the self-improvement loop). Status: **accepted 2026-12-03** (decisions in section 7).
Nothing here is built yet. When a phase lands, its lines move to
[MASTER-PLAN.md](../MASTER-PLAN.md) and this file is deleted, as with earlier plans.

## 1. The goal in one paragraph

LLM-IDE should be the **skeleton** that any kind of LLM work runs on: chat, code changes, reviews, planning,
extraction and classification, meeting help, scheduled automation. It owns only what must stay ours: permissions,
budgets, project knowledge, workflows, contracts and measurement. Everything a model or SDK can do, the model or SDK
does. Three loops keep it improving: **the code heals** (Self-Heal), **workflows learn** (Loop lessons and regression
checks), and **the system adopts LLM progress**. A better model, a new SDK feature or a cheaper tier becomes a measured
configuration change, never a rewrite. This is the master plan's existing rule ("a new model or vendor is
configuration"), made true and checked.

## 2. Where we stand (facts, 2026-12-03)

| Area | Today | The gap |
|---|---|---|
| New Claude model | Picked up live from the SDK's model list; no code change | Prices and families are hardcoded (`kb/usage.mjs:578-591`); the id parsing assumes `claude-<family>-<n>` |
| SDK | One pinned SDK (0.3.331), one-click updater with rollback, a ledger of 205 SDK features (55 adopted, 97 waiting for a human) | Adopting a feature is manual and unmeasured |
| Budgets | Character caps: 150k input, 120k prompt, 12k tool output; fixed `maxTokens` (1k-3k) per helper; `maxTurns` 40/60 | Written for one model generation; a 1M-token model gets the same 150k characters |
| Answers the app reads | Regex over free text (Self-Heal `## Results`, step-review notes), `tryParseJSON` at 26 sites | The SDK's structured output (`outputFormat`) exists and is never used |
| Prompts | Inline strings across many files; one generated registry for task prompts | No prompt ids or versions, so the usage ledger cannot tell which prompt cost what |
| Measuring quality | Token bench (cost only), retrieval golden set, Loop pass rate | **No fixed task set to replay against a new model or prompt.** Nothing says "better" or "worse" |
| Routing | Tiers (strong, standard, cheap, decision) per feature, set in Settings | Chat is one model per turn; the tiers are chosen by hand, not by measured results |
| Other vendors | Vercel AI SDK adapter with tools (off by default) | A second tool stack beside the Claude SDK |
| Self-Heal | Capture, triage, sandboxed verify (macOS), human Apply, recurrence cap, fix results in Settings | Debug builds only; Linux unsandboxed; a fix adds no regression check by itself |
| Loop | About 35k lines in 4 languages, about 1,700 tests; a reusable Rust core (`workspace-core/src/loops`, about 3.5k lines) | The Loop and Factory UI import each other; 29 Loop files import app shell code; `loop.json` has no schema of its own |

## 3. Should the Loop be its own repository?

**Recommendation: not yet. First draw the boundary inside this repo, then split when a second user of it exists.**

- Splitting now costs a lot and gains little. The Loop spans TypeScript, Rust, Node and SQL. It calls about 35 desktop
  host commands and about 15 core routes, and the Loop and Factory screens import each other in both directions. A
  repo split today would freeze those tangles into a cross-repo contract. Every Loop change would then need two
  commits and a pin bump, as `graph-kit` does.
- `graph-kit` shows the cost: only its Swift and Rust parts are really consumed from the submodule. Its TypeScript is
  copied into this repo (`extension/graphkit/`). A split that does not remove a copy is overhead, not reuse.
- A clean boundary gives every benefit a split would (testable alone, reusable, clear contract) without the cost. It
  also makes the split cheap later: copy the folder, add a submodule.

**The split gate.** Move the Loop to its own repo (`loop-kit`, the same workflow as graph-kit) when all three hold:

1. A second consumer exists, for example a command-line runner for CI, or another project of yours.
2. The boundary checks below have passed for a month: no imports from app code into the Loop core.
3. `loop.json` and the job protocol have versioned schemas with fixtures.

What moves out first when that happens: `workspace-core/src/loops` (Rust), `schema/tasks` and the factory template
schema (contracts), and the pure TypeScript core (model, runner, stage execution, loopback, lessons, test map).

## 4. The skeleton: five parts the app owns

```text
            any LLM work (chat, code, review, plan, extract, classify, meeting, automation)
                                        │
                     ┌──────────────────▼──────────────────┐
                     │  1. Task contract (what the job is) │  schema/tasks + new task fields
                     └──────────────────┬──────────────────┘
        ┌───────────────────┬───────────┼────────────┬──────────────────────┐
        ▼                   ▼           ▼            ▼                      ▼
 2. Model registry   3. Prompt registry  4. Router   5. Evals              Loop (workflow engine)
 (facts as data)     (id + version)      (tier →     (golden tasks,        Self-Heal (operations)
                                          model)      scores, budgets)
        └───────────────────┴───────────┬────────────┴──────────────────────┘
                     ┌──────────────────▼──────────────────┐
                     │ Engines: Claude Agent SDK, Vercel AI │  delegated, never re-implemented
                     └─────────────────────────────────────┘
```

1. **Task contract.** Every LLM call is a declared task: `id`, `tier`, `prompt` (id and version), `output` (a JSON
   schema, or free text), `budget` (share of the context window, output tokens, turns, money), and `eval` (its golden
   set). The task registry (`schema/tasks/registry.json`) already does this for Loop and Auto Tasks; it grows to cover
   the core's one-shot helpers (summarize, classify, extract, plan, questions) and chat modes.
2. **Model registry.** Model facts become data, not code: context window, maximum output, structured-output support,
   effort levels, prices, family and tier hints. The SDK's live list fills in what it knows; a data file
   (`schema/models/`) fills in the rest. No code compares model names with `includes('opus')`.
3. **Prompt registry.** Prompts live as files with an id and a version. The version is recorded on every usage row,
   so the ledger shows what each prompt costs and how well it scores.
4. **Router.** It picks a model per task from the task's tier and, once evals exist, from measured results (the
   cheapest model that passes the task's golden set within budget). You can still pin any choice in Settings.
5. **Evals.** A fixed golden set per task family, replayable against any model, prompt or SDK version. Deterministic
   checks first (tests pass, schema valid, expected facts present); an LLM judge only where nothing deterministic fits.
   Results are stored with model, prompt version, tokens, time and cost.

## 5. Three improvement loops

| Loop | Signal | Proposal | Check | Who accepts |
|---|---|---|---|---|
| **A. The code heals** (Self-Heal, exists) | Crashes, failed turns, failing Loop checks on the app's checkout | A fix in a worktree | `make regression` in a sandbox, plus a test for the incident | You (Apply) |
| **B. Workflows learn** (Loop, exists) | Run results, edits you make, send-backs | Lessons, step changes | The Loop's own pass rate before and after; regression checks | You (Adopt) |
| **C. Keep up with LLMs** (new) | A new model in the live list, a new SDK version, a new SDK feature in the ledger, a price change | "Use model X for tier Y", "adopt SDK feature Z", "raise this budget" | The eval suite: quality the same or better, cost and time within limits | You (one click), never automatic |

Loop C is the new piece, and it runs on the machinery that exists: the SDK updater (with rollback), the SDK feature
ledger and its `sdk-adoption` Loop, the token bench, and the Loop runner. It adds the eval suite and the step that turns
a passing comparison into a proposal. **Nothing is applied without you**, the same rule as Self-Heal Apply and Loop
Adopt.

## 6. Phases

Sizes: S is up to a day, M a few days, L about a week of agent work. Every phase ends green on `make regression` and
the core suite. Token-affecting changes ship switched off until the token bench passes (existing rule).

### P0. Boundaries and contracts (M), no behaviour change

- An ESLint rule like the extension's layer table: Loop core files (`ui/screens/loop/native/` minus `*-host.ts` and
  `*.tsx`) may import only `ui/kit` and each other. Ratchet the current violations to zero by moving app glue into
  `*-host.ts` files.
- Break the Loop ↔ Factory cycle: Factory imports the Loop, never the reverse (`factory/columns`, `board-model` move or
  get injected).
- A JSON Schema for `system/loop.json` beside the existing fixtures; TypeScript `model.ts` and Rust `spec.rs` are both
  checked against it.
- Split `schema/http/live-loop-misc.schema.json` so Loop routes have their own contract file.
- Done when: the boundary lint passes with zero exemptions; schema tests run in `make regression`.

### P1. Model facts as data (M)

- Extend `schema/models/` with context window, maximum output, structured output, effort levels and prices per model,
  and per-family defaults for models the file does not name yet. The SDK's live data wins where it exists.
- Replace the hardcoded points: `kb/usage.mjs:578-591` (prices, family matching), `kb/usage.mjs:86`, the id parsing in
  `providers/runtime.mjs:99-107` and `llm_agent/sdk/models.mjs:61`.
- A test that fails if any non-catalog file names a model family (the existing model-id lint, widened).
- Done when: a new model or price is a data edit only, shown by a test that adds a fake model.

### P2. Budgets follow the model (M, token-affecting, ships off)

- Express the character caps as shares of the model's context window, and output caps as task budgets:
  `engine.mjs:510` and `:548`, `tool-output-cap.mjs:22-23`, the helpers' `maxTokens` (`planner.mjs:167`,
  `summarize.mjs:68`, `ai-routes.mjs`), and `maxTurns` in `engine.mjs:1183` and `loop-agent.mjs:86`.
- Same numbers as today for today's models, so nothing changes until the bench says so.
- Done when: switching on a larger-context model raises the limits with no code change, and the bench shows today's
  models unchanged.

### P3. Structured outputs and a prompt registry (M)

- Use the SDK's `outputFormat`, or the API's `output_config`, wherever the app parses an answer: Self-Heal results,
  Factory and step-review verdicts, the regression judge, and the 26 `tryParseJSON` sites, starting with the ones that
  decide something.
- Move prompts into `schema/prompts/<id>.md` with a version in the front matter; record `prompt_id@version` on usage
  rows (one migration).
- Done when: no decision in the app comes from a regex over model text; the ledger can group cost by prompt version.

### P4. Evals: the golden task suite (L), the heart of loop C

- `evals/` with one folder per task family: chat answers about a fixture repo, code changes in fixture repos checked by
  their own tests, extraction and classification with expected fields, summaries with must-mention facts, planning with
  required steps, and Self-Heal fixes on seeded bugs.
- `make eval MODEL=... PROMPT=...` runs the suite through the real engines, records results in a local table, and
  compares two runs: quality, tokens, time, cost. It reuses the token bench's comparison code.
- A small set (about 20 tasks) for every proposal, and a full set before a release or when you start it.
- Done when: "is Sonnet 5.5 as good as Opus 5.5 for code review here, and what does it cost?" is one command with a
  stored answer.

### P5. Loop C: adopt LLM progress (M)

- Watchers: a new model in the live list, a new SDK version (the updater already sees it), new rows in the SDK feature
  ledger, a price change in the model file.
- Each watcher starts a Loop run: it applies the change in a worktree, runs the small eval set and the regression gate,
  and writes a proposal with the comparison ("Haiku 5.5 passes 19 of 20 classification tasks at a third of the cost").
- Settings gets one "LLM updates" list: Accept (a config change, or the SDK bump with its rollback) or Dismiss.
- The router (part 4 of the skeleton) reads accepted results: per tier, the cheapest model that passed.
- Done when: a new SDK release reaches you as a measured proposal without anyone starting it.

### P6. Self-Heal and Loop B, next steps (M)

- When a fix is applied, propose a regression check file for it (`system/self-improvement/regressions/`), so the
  incident's test runs on every Regression sweep.
- After Apply, rerun the gate on the checkout and mark the incident fixed only when it passes.
- A Linux sandbox for verify (bubblewrap), tested in CI on Linux.
- Release builds: Self-Heal capture stays local and opt-in; the fix loop stays with source checkouts.
- Done when: every applied fix leaves a regression check behind, and a fix that breaks the gate is caught before it
  counts.

### P7. Only when the split gate opens: `loop-kit` (L)

- New repo with the Rust core, the contracts and the pure TypeScript core; this repo consumes it as a submodule with
  `make loopkit-bump` and a pin check, as graph-kit does.

Suggested order: P0 and P1 first (cheap, no risk), then P3 and P4 together (evals need structured answers), then P2
and P5, with P6 alongside. P7 waits for its gate.

## 6a. Progress (2026-12-03, Opus 5.5 plans, Haiku 5.5 codes, Sonnet 5.5 reviews)

- [x] **P0** `loop.json` schema (`schema/loop/loop.v2.schema.json`), the Loop core boundary guard, and its baseline
  emptied: the Loop core imports no app code (`41cd7e8a6`, `784a28531`, `dcfcf82ed`).
- [x] **P1** model family prices and the premium flag live in the catalog (`23aa5633b`).
- [x] **P2** each model's context window and output limit are learned from real turns (`b05fd23ff`); the chat budgets
  can follow them (`0520b9e61`), switched off (`LLMIDE_BUDGETS_FROM_MODEL=1`) until the token bench and the evals pass.
  One-shot CLI calls run in an empty folder (`2ad7167ec`): the repo's CLAUDE.md files no longer ride along, and the
  small eval set fell from about 100k tokens to 22k (still 10/10).
- [x] **P3** structured output on the Loop agent (`1a083ac5e`, API 171); Self-Heal verdicts from it (`88081bdb7`, API
  174); the step reviewer's verdict (`1e2f57b5e`); the plan risk review (`796cb46e9`). Every other one-shot that decides
  something already passed a schema. The prompt registry (`schema/prompts/`, `usage_ledger.prompt`, migration 0083)
  holds the three eval-covered one-shots. Not done on purpose: (1) a schema on the mode classifier, which on the CLI
  adds about 500 tokens to the call that runs before every `auto` turn, while a parse failure already falls back to
  `execute`; (2) the Factory's Intake/Review gate, a loop.json artifact check on an exact last line that must be the
  only `Verdict:` line in the report: a strict contract already, and the reports are what Ship and the issue comment
  use.
- [x] **P4** the golden eval harness (`0a414c5a2`, `4a03daf75`): 12 cases, `make eval`, `make eval-check` in
  `make regression`. First real run: Haiku 5.5 passed 10/10 of the small set for about $0.014.
- [x] **P5** LLM updates: detection (`84ffc82b1`, API 172), evaluation against the standard model (`9154651cd`, API
  173), Settings list and the daily background job (`5ebd58f70`).
- [x] **P6** a regression check is offered after a Self-Heal fix that changed a test (`383cee86e`); a returning
  incident goes to a person after three attempts (`84e85785e`); the verify run is sandboxed with bubblewrap on Linux
  (`16aab6557`); Apply says when the checkout changed since the fix was checked, so the user runs `make regression`
  before committing (`a9998d3ec`). Nothing runs by itself on the user's checkout.
- [ ] **P7** waits for its gate (section 3).

## 7. Decisions (owner, 2026-12-03)

1. **Loop repository:** keep it in this repo behind an enforced boundary now (P0); split into `loop-kit` only at the
   gate in section 3.
2. **Eval runs start by themselves** when a watcher fires (new model, SDK release, SDK feature, price change), with
   **no spending cap**. Each run's cost is recorded and shown with its proposal afterwards. A manual `make eval` stays
   available for any comparison.
3. **Accepting an LLM update is always your click.** Nothing a watcher or an eval run finds is applied by itself.
4. **Other vendors stay:** non-Claude models keep the Vercel AI adapter and run through the same task contract and
   evals, so they can be compared with Claude.

Consequence of decision 2 for P4 and P5: with no cap, the run's size is the guard. A watcher runs only the small set
(about 20 tasks); the full set runs only when you start it or before a release. A watcher that fires again for the same
change does not start a second run, and every run's tokens and cost go to the usage ledger like any other turn.

## 8. Rules this plan keeps

- The Node core holds the logic; Tauri is the shell (ADR 0018). No behaviour change inside a boundary move.
- Token-affecting changes ship off until the token bench passes; quality changes are judged by P4's evals.
- Nothing learned or proposed is applied without a human: Self-Heal Apply, Loop Adopt, and LLM updates all wait for
  you.
- One stored copy of each kind of data; per-user tenancy; append-only migrations.
- `graph-kit` stays its own repo; `loop-kit` follows its workflow only after the gate.

## 9. Not in this plan

- Automatic code changes without review, in any loop.
- A homegrown agent loop: the Claude Agent SDK stays the engine (decision of 2026-10-30).
- Release signing, store listings and Windows/Linux packaging: they wait on you and are tracked in
  [ROADMAP.md](../ROADMAP.md).
