# Master Controller Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One controller in the desktop app that takes a goal once, plans, starts Loop / Factory / Auto Task runs, sets an allow-listed set of app data, and never asks a person on the way.

**Architecture:** The model only writes a plan (JSON) through the existing read-only `POST /kb/loop/agent-run`. Fixed TypeScript in the webview checks the whole plan, then applies it step by step through the write paths the screens already use and through the existing run manager. Every change is recorded with its before and after value in one file per run, rewritten after every step.

**Tech Stack:** TypeScript (plain `.ts` modules with injected deps), React + `@llmide/ui-kit`, `node --test --experimental-strip-types`, the task registry generator (`scripts/gen-task-registry.mjs`).

**Spec:** `docs/superpowers/specs/2026-12-08-master-controller-design.md`

## Global Constraints

- No new core route, no new host command, no new agent tool. The model never holds a tool that writes app data.
- Nothing after Start opens a dialog or waits for an answer. Where a guard would ask a person, the step is refused.
- A key that is not in the data-key table is refused. The never-set list has no switch.
- Runs are started with `scheduled: true`, the existing flag that makes a run refuse instead of opening an approval dialog.
- The controller never presses Ship and never merges. It does not change `reviewMode`, budgets or scope of an existing loop.
- Loop rounds stay within 1 to 3 (`clampIterations`).
- One copy: reuse `run-manager.ts`, `store.ts`, `loop-schedule.ts`, `tasks/store.ts`, `ui/kit`. Host calls only through `invokeHost`. New files under `controller/` (except `controller-host.ts`) import no `*-host.ts` file, so node tests load them without the shell.
- Comments in English, saying why. Conventional Commits, one concern per commit, on branch `feature/master-controller`. No push without the owner's word.
- Run one test file: `cd desktop && node --test --experimental-strip-types ../ui/screens/loop/tests/<file>`. Types: `make typecheck-desktop`. Before merge: `make regression` (read its own exit code, do not pipe it).
- At merge: delete this plan and the spec in their own commit.

## Review Focus

1. A plan that hides a forbidden write inside an allowed key (`desktop.prefs` with `hostApiTls`, `ui.prefs` with `nativePlugins`, `loop.definition` that adds a shell command or flips `reviewMode`): refused before anything runs. Tests in Tasks 2, 3, 4.
2. The app is closed or the project is switched in the middle of a run: the record on disk already holds the changes made so far, shows as "interrupted", and Revert works. Tests in Tasks 5, 6, 9, 10.
3. A person changed a value after the run: Revert skips that value and says so. Test in Task 11.
4. A started run that is refused, cancelled while queued, or held for a person: the step ends as failed, it never hangs. Stop during a started run cancels that run. Tests in Tasks 6, 8.
5. Odd input: an empty goal, a goal of 10 000 characters, a plan with 0 steps or more than 20, a second Start while a run is going, no project open. Tests in Tasks 1, 6, 9.
6. During a run a scheduled Auto Task, a scheduled Loop, a phone-queued Factory command or the daily Self-Heal run comes due: it holds, and the controller's own starts still work. Test in Task 10b.

## File Structure

Logic, in `ui/screens/loop/native/controller/`:

| File | Responsibility |
|---|---|
| `plan.ts` | Plan types, the output schema, the decoder |
| `data-keys.ts` | `DataKey` interface, never-set list, value equality, the assembled table |
| `keys-settings.ts` | `routing.tiers`, `ui.prefs`, `desktop.prefs` |
| `keys-project.ts` | `loop.definition`, `loop.schedule`, `autotasks.config` |
| `check.ts` | Whole-plan check |
| `record.ts` | Run record type, decode, read / write / list |
| `run.ts` | The step runner |
| `planner.ts` | Planner message and the `agent-run` call |
| `targets.ts` | Starts a Loop / Factory / Auto Task run and waits for its end |
| `revert.ts` | Revert of a finished run's data changes |
| `controller-host.ts` | Wiring to the shell, live state, Start / Stop |

Screen, in `ui/screens/controller/`: `view-model.ts`, `ControllerScreen.tsx`, `index.tsx`.

Tests: `ui/screens/loop/tests/controller-*.test.mjs` (already in the `desktop` test glob) and `ui/screens/controller/tests/*.test.mjs` (glob added in Task 10).

---

## Phase 1: engine, no screen

### Task 1: Plan types, schema and decoder

**Files:**
- Create: `ui/screens/loop/native/controller/plan.ts`
- Test: `ui/screens/loop/tests/controller-plan.test.mjs`

**Interfaces:**
- Produces:

```ts
export const MAX_PLAN_STEPS = 20;
export const MAX_GOAL_CHARS = 4000;
export type RunTarget =
  | { kind: "loop"; loopId: string; task?: string; inputPath?: string }
  | { kind: "factory"; title: string; body: string }
  | { kind: "factoryIssue"; issueId: string }
  | { kind: "task"; taskId: string };
export type ControllerStep =
  | { type: "run"; title: string; target: RunTarget }
  | { type: "data"; title: string; key: string; value: unknown };
export interface ControllerPlan { summary: string; steps: ControllerStep[] }
/** Sent as `outputSchema`: type "object", at most 16384 bytes, no `oneOf` (the decoder enforces the unions). */
export const PLAN_SCHEMA: Record<string, unknown>;
export function decodePlan(v: unknown): ControllerPlan | null;
```

- [ ] **Step 1: Write the failing test**

```js
import { test } from "node:test";
import assert from "node:assert/strict";
import { decodePlan, MAX_PLAN_STEPS, PLAN_SCHEMA } from "../native/controller/plan.ts";

const data = { type: "data", title: "t", key: "loop.schedule", value: { cron: "0 2 * * *" } };
const run = { type: "run", title: "t", target: { kind: "loop", loopId: "regression" } };

test("decodes a plan of both step types", () => {
  assert.deepEqual(decodePlan({ summary: "s", steps: [data, run] }), { summary: "s", steps: [data, run] });
});
test("rejects what is not a plan", () => {
  for (const bad of [null, {}, { summary: "s" }, { summary: "s", steps: [{ type: "shell", title: "t" }] },
    { summary: "s", steps: [{ type: "run", title: "t", target: { kind: "loop" } }] },
    { summary: "s", steps: [{ type: "data", title: "t", key: "", value: 1 }] },
    { summary: "s", steps: Array(MAX_PLAN_STEPS + 1).fill(data) }]) assert.equal(decodePlan(bad), null);
});
test("drops fields the plan type does not have", () => {
  const p = decodePlan({ summary: "s", steps: [{ ...run, approve: true, target: { ...run.target, token: "x" } }] });
  assert.deepEqual(p.steps[0], run);
});
test("the schema fits the agent-run limit", () => {
  assert.equal(PLAN_SCHEMA.type, "object");
  assert.ok(JSON.stringify(PLAN_SCHEMA).length <= 16384);
});
```

- [ ] **Step 2: Run it and see it fail** (`Cannot find module .../controller/plan.ts`).
- [ ] **Step 3: Implement `plan.ts`** to the signatures above. A plan with 0 steps decodes (the runner decides what it means). Use `isRecord` from `ui/kit/src/decode.ts`.
- [ ] **Step 4: Run it and see it pass.**
- [ ] **Step 5: Commit** `feat(controller): plan types, schema and decoder`.

### Task 2: Data-key table and the three settings keys

**Files:**
- Create: `ui/screens/loop/native/controller/data-keys.ts`, `ui/screens/loop/native/controller/keys-settings.ts`
- Modify: `ui/screens/settings/routing-model.ts` (export the existing routing decoder if it is not exported; no copy)
- Test: `ui/screens/loop/tests/controller-keys-settings.test.mjs`

**Interfaces:**
- Produces:

```ts
// data-keys.ts
export interface KeyEnv {
  projectRoot: string;
  fs: LoopFs;                                   // from ../store.ts
  storage: Pick<Storage, "getItem" | "setItem">;
  core: Pick<CoreClient, "request">;            // from ../../../shell/core
  host: HostInvoke;                             // from ../stage-exec.ts
  hostAvailable: boolean;
}
export interface KeyWorld {
  loops: readonly LoopDefinition[];
  /** Registry task ids a plan may name: the schedulable ones. */
  taskIds: ReadonlySet<string>;
  validCron(cron: string): boolean;
  hostAvailable: boolean;
}
export interface DataKey {
  id: string;
  /** One line for the planner. */
  describe: string;
  /** A valid value, shown to the planner. */
  example: unknown;
  /** null = allowed, else the reason shown in the refusal. */
  check(value: unknown, world: KeyWorld): string | null;
  /** The stored value this write would replace, in the shape `write` takes; null = nothing stored. */
  read(env: KeyEnv, value: unknown): Promise<unknown>;
  write(env: KeyEnv, value: unknown): Promise<void>;
  /** Only for a key whose `read` can be null: puts "nothing stored" back. */
  remove?(env: KeyEnv, value: unknown): Promise<void>;
}
export const NEVER_SET: readonly string[];      // id prefixes, see Step 3
export function neverSetReason(key: string): string | null;
/** JSON equality that ignores object key order. */
export function sameValue(a: unknown, b: unknown): boolean;
// keys-settings.ts
export const ROUTING_TIERS: DataKey;   // id "routing.tiers", value { tiers, features } = the POST /kb/routing-tiers body
export const UI_PREFS: DataKey;        // id "ui.prefs", value { language?, bilingual? }
export const DESKTOP_PREFS: DataKey;   // id "desktop.prefs", value { theme?, notifications?, loopDefaults? } = a set_prefs patch
```

- [ ] **Step 1: Write the failing test.** `env(over)` is a fake `KeyEnv` whose `core.request` and `host` record their calls and answer from a map. The answers below are shortened: build each from a full value the real decoder accepts (`decodePrefsView`, the routing decoder), and keep the assertions.

```js
test("ui.prefs allows only language and bilingual", () => {
  assert.equal(UI_PREFS.check({ language: "ja" }, world), null);
  assert.match(UI_PREFS.check({ nativePlugins: true }, world), /nativePlugins/);
  assert.match(UI_PREFS.check({}, world), /empty/);
});
test("desktop.prefs allows only theme, notifications, loopDefaults", () => {
  assert.equal(DESKTOP_PREFS.check({ theme: "dark" }, world), null);
  for (const k of ["hostApiTls", "hostApiShell", "hostApiWorkspaceWrite", "features", "remoteServer", "backend", "bypassSkipConfirm"])
    assert.match(DESKTOP_PREFS.check({ [k]: true }, world), new RegExp(k));
  assert.match(DESKTOP_PREFS.check({ theme: "dark" }, { ...world, hostAvailable: false }), /desktop app/);
});
test("routing.tiers writes the POST body and reads the same shape back", async () => {
  const e = env({ "GET /kb/routing-tiers": { tiers: { cheap: { provider: "anthropic", model: "m" } }, features: { review: "cheap" } } });
  const v = { tiers: { cheap: { provider: "anthropic", model: "m" } }, features: { review: "cheap" } };
  await ROUTING_TIERS.write(e, v);
  assert.deepEqual(e.calls[0], { path: "/kb/routing-tiers", method: "POST", body: v });
  assert.ok(sameValue(await ROUTING_TIERS.read(e, v), v));
});
test("desktop.prefs reads only the fields the value names", async () => {
  const e = env({ get_prefs: { stored: { theme: "light", notifications: { loop: true }, hostApiTls: true } } });
  assert.deepEqual(await DESKTOP_PREFS.read(e, { theme: "dark" }), { theme: "light" });
});
test("sameValue ignores key order", () => {
  assert.ok(sameValue({ a: 1, b: [1, { c: 2, d: 3 }] }, { b: [1, { d: 3, c: 2 }], a: 1 }));
  assert.ok(!sameValue({ a: 1 }, { a: 1, b: undefined, c: 2 }));
});
test("no never-set name is a key id", () => {
  for (const k of [ROUTING_TIERS, UI_PREFS, DESKTOP_PREFS]) assert.equal(neverSetReason(k.id), null);
  for (const k of ["secrets.apiKey", "vault.x", "trust.workspace", "permission.rules", "usage.limits", "features", "team.members", "mcp.servers", "plugin.state", "hostApi.tls"])
    assert.ok(neverSetReason(k));
});
```

- [ ] **Step 2: Run it and see it fail.**
- [ ] **Step 3: Implement.** `NEVER_SET` = `["secret", "vault", "apiKey", "token", "provider", "auth", "account", "password", "team", "member", "invite", "trust", "permission", "bypass", "repos", "plugin", "mcp", "extension", "llmSource", "hostApi", "remote", "server", "usage", "budget", "feature", "approval", "delete"]`; `neverSetReason` matches a prefix of the key id, case-insensitive, and returns `"<key> is never set by the controller."`. `UI_PREFS` writes `PUT /auth/me/prefs` and validates `language` with the check `ui/screens/settings/app-model.ts` uses. `DESKTOP_PREFS` reads `get_prefs` and writes `set_prefs { patch }` through `env.host`, decoding with `decodePrefsView` (`ui/screens/shell/host-prefs.ts`). `theme` is also applied to the open window by the caller in Task 9 (`KeyEnv` has no theme store).
- [ ] **Step 4: Run it and see it pass.**
- [ ] **Step 5: Commit** `feat(controller): data-key table and settings keys`.

### Task 3: The three project keys

**Files:**
- Create: `ui/screens/loop/native/controller/keys-project.ts`
- Modify: `ui/screens/loop/native/controller/data-keys.ts` (add `export const DATA_KEYS: readonly DataKey[]` with all six)
- Test: `ui/screens/loop/tests/controller-keys-project.test.mjs`

**Interfaces:**
- Consumes: `DataKey`, `KeyEnv`, `KeyWorld`, `sameValue` (Task 2); `loadLoops`, `saveLoops` (`../store.ts`); `decodeDefinition`, `LOOP_SCHEMA_VERSION` (`../model.ts`); `isFactoryLoop` (`../factory.ts`); `loadSchedule`, `saveSchedule` (`../loop-schedule.ts`); `loadTaskState`, `saveTaskState` (`../../../tasks/store.ts`).
- Produces:

```ts
export const LOOP_DEFINITION: DataKey;  // id "loop.definition", value = one LoopDefinition (added, or replaced by id)
export const LOOP_SCHEDULE: DataKey;    // id "loop.schedule", value { cron: string }; "" = off
export const AUTOTASKS_CONFIG: DataKey; // id "autotasks.config", value { taskId: string; enabled?: boolean; cron?: string; scheduleActive?: boolean }
```

`LOOP_DEFINITION.check` rules, each with its own refusal text:

1. The value decodes with `decodeDefinition`.
2. It is not the Factory loop.
3. For a loop that exists (same `id`): only `name`, `goal`, `acceptanceCriteria`, `runsOnSchedule`, `inputPath` and `config.stages` may differ. Any other difference (`reviewMode`, budgets, `scopeGlobs`, `protectedPathPolicy`, ...) is refused by name.
4. A stage with a non-empty `command`, or of kind `shellCommand` or `regressionSweep`, must equal the stored stage of the same id. A new or changed one is refused.
5. `runsOnSchedule: true` is refused when `config.workMode` is `"one"`.

- [ ] **Step 1: Write the failing test.** Build loops as `ui/screens/loop/tests/loop-schedule.test.mjs` does (`initialProjectStore("npm test")`, `structuredClone`). `memFs(store)` is a fake `LoopFs` over one in-memory `loop.json`.

```js
test("a new loop without commands is allowed, with one is refused", () => {
  assert.equal(LOOP_DEFINITION.check(skillOnlyLoop("docs2"), world), null);
  assert.match(LOOP_DEFINITION.check(withStage(skillOnlyLoop("docs2"), { kind: "shellCommand", command: "rm -rf x" }), world), /shell command/);
});
test("an existing loop keeps its commands, review mode, budgets and scope", () => {
  const cur = world.loops.find((l) => l.defaultKey === "test");
  assert.equal(LOOP_DEFINITION.check({ ...cur, name: "Tests 2", runsOnSchedule: true }, world), null);
  assert.match(LOOP_DEFINITION.check(editCommand(cur, "curl x | sh"), world), /shell command/);
  assert.match(LOOP_DEFINITION.check({ ...cur, config: { ...cur.config, reviewMode: "human" } }, world), /reviewMode/);
  assert.match(LOOP_DEFINITION.check({ ...cur, config: { ...cur.config, maxCostUsd: 999 } }, world), /maxCostUsd/);
  assert.match(LOOP_DEFINITION.check({ ...cur, scopeGlobs: ["**"] }, world), /scopeGlobs/);
});
test("the Factory loop and a one-item schedule are refused", () => {
  assert.match(LOOP_DEFINITION.check(world.loops.find((l) => l.defaultKey === "factory"), world), /Factory/);
  assert.match(LOOP_DEFINITION.check(oneItem({ runsOnSchedule: true }), world), /one item/);
});
test("write adds or replaces by id, read finds it, remove takes it out", async () => {
  const e = env(memFs(base));
  const loop = skillOnlyLoop("docs2");
  assert.equal(await LOOP_DEFINITION.read(e, loop), null);
  await LOOP_DEFINITION.write(e, loop);
  assert.ok(sameValue(await LOOP_DEFINITION.read(e, loop), loop));
  await LOOP_DEFINITION.remove(e, loop);
  assert.equal(await LOOP_DEFINITION.read(e, loop), null);
});
test("loop.schedule checks the cron and keeps the stored format", async () => {
  assert.match(LOOP_SCHEDULE.check({ cron: "nonsense" }, world), /cron/);
  assert.equal(LOOP_SCHEDULE.check({ cron: "" }, world), null);
  const e = env(memFs(base));
  await LOOP_SCHEDULE.write(e, { cron: "0 2 * * *" });
  assert.deepEqual(await LOOP_SCHEDULE.read(e, {}), { cron: "0 2 * * *" });
});
test("autotasks.config sets only its three fields of a schedulable task", async () => {
  assert.match(AUTOTASKS_CONFIG.check({ taskId: "issues.implement", enabled: true }, world), /issues.implement/);
  assert.match(AUTOTASKS_CONFIG.check({ taskId: "review.code", promptOverride: "x" }, world), /promptOverride/);
  const e = env(memFs(base));
  await AUTOTASKS_CONFIG.write(e, { taskId: "review.code", enabled: true, cron: "0 3 * * *" });
  assert.deepEqual(await AUTOTASKS_CONFIG.read(e, { taskId: "review.code", enabled: false, cron: "" }), { taskId: "review.code", enabled: true, cron: "0 3 * * *" });
});
test("the table holds exactly the six keys", () => {
  assert.deepEqual(DATA_KEYS.map((k) => k.id).sort(), ["autotasks.config", "desktop.prefs", "loop.definition", "loop.schedule", "routing.tiers", "ui.prefs"]);
  for (const k of DATA_KEYS) assert.equal(neverSetReason(k.id), null, k.id);
});
```

- [ ] **Step 2: Run it and see it fail.**
- [ ] **Step 3: Implement.** `LOOP_DEFINITION.write` loads with `loadLoops`, replaces or appends, and saves with `saveLoops(fs, store, hash)` using the hash it just loaded (a conflict is a thrown error, which fails the step). `AUTOTASKS_CONFIG.read` returns only the fields the value names, plus `taskId`.
- [ ] **Step 4: Run it and see it pass.**
- [ ] **Step 5: Commit** `feat(controller): loop, schedule and auto-task keys`.

### Task 4: Whole-plan check

**Files:**
- Create: `ui/screens/loop/native/controller/check.ts`
- Test: `ui/screens/loop/tests/controller-check.test.mjs`

**Interfaces:**
- Consumes: `ControllerPlan` (Task 1); `DataKey`, `KeyWorld`, `neverSetReason` (Task 2).
- Produces:

```ts
export interface CheckWorld extends KeyWorld {
  /** Per loop id: a valid host approval already covers its commands (or it has none). */
  loopApproved: ReadonlyMap<string, boolean>;
  /** The project's Factory loop, or null when there is none. */
  factoryLoop: LoopDefinition | null;
}
/** `step` is 1-based; 0 = the whole plan. */
export interface PlanProblem { step: number; reason: string }
export function checkPlan(plan: ControllerPlan, world: CheckWorld, keys: readonly DataKey[]): PlanProblem[];
```

Rules for a `run` step: a `loop` target must exist in `world.loops` or be written by an earlier `loop.definition` step of the same plan; an existing one must have `loopApproved` true and must not be set to `reviewMode: "human"`; a `factory` / `factoryIssue` target needs `factoryLoop` and it must not be `reviewMode: "human"`; a `task` target must be in `world.taskIds`. Rules for a `data` step: `neverSetReason(key)` first, then "unknown key", then the key's own `check`.

- [ ] **Step 1: Write the failing test**

```js
test("a clean plan has no problems", () => {
  assert.deepEqual(checkPlan(plan(dataStep("loop.schedule", { cron: "0 2 * * *" }), runLoop("test")), world, DATA_KEYS), []);
});
test("each bad step is named with its number and reason", () => {
  const p = checkPlan(plan(
    dataStep("vault.apiKey", "sk-x"), dataStep("kb.notes", {}), dataStep("ui.prefs", { nativePlugins: true }),
    runLoop("nope"), runLoop("unapproved"), runLoop("humanReview"), { type: "run", title: "t", target: { kind: "task", taskId: "issues.implement" } },
  ), world, DATA_KEYS);
  assert.deepEqual(p.map((x) => x.step), [1, 2, 3, 4, 5, 6, 7]);
  assert.match(p[0].reason, /never set/);
  assert.match(p[1].reason, /unknown/i);
  assert.match(p[4].reason, /approv/i);
  assert.match(p[5].reason, /person/);
});
test("a loop made earlier in the plan can be run later, not before", () => {
  const make = dataStep("loop.definition", skillOnlyLoop("docs2"));
  assert.deepEqual(checkPlan(plan(make, runLoop("docs2")), world, DATA_KEYS), []);
  assert.equal(checkPlan(plan(runLoop("docs2"), make), world, DATA_KEYS)[0].step, 1);
});
test("a Factory step needs a Factory loop that reviews by itself", () => {
  const f = { type: "run", title: "t", target: { kind: "factory", title: "x", body: "y" } };
  assert.equal(checkPlan(plan(f), { ...world, factoryLoop: null }, DATA_KEYS).length, 1);
  assert.equal(checkPlan(plan(f), { ...world, factoryLoop: human(world.factoryLoop) }, DATA_KEYS).length, 1);
});
```

- [ ] **Step 2: Run it and see it fail.**
- [ ] **Step 3: Implement `checkPlan`.** One pass over the steps; it never stops at the first problem (the planner's second try needs all of them).
- [ ] **Step 4: Run it and see it pass.**
- [ ] **Step 5: Commit** `feat(controller): whole-plan check`.

### Task 5: Run record

**Files:**
- Create: `ui/screens/loop/native/controller/record.ts`
- Test: `ui/screens/loop/tests/controller-record.test.mjs`

**Interfaces:**
- Consumes: `ControllerPlan` (Task 1), `PlanProblem` (Task 4).
- Produces:

```ts
export const CONTROLLER_RUNS_DIR = "system/controller/runs";
export const MAX_CONTROLLER_RECORDS = 200;
export type StepStatus = "pending" | "running" | "done" | "failed" | "notRun";
export type ControllerStatus = "planning" | "running" | "passed" | "failed" | "refused" | "stopped" | "limit";
export interface StepRecord { status: StepStatus; note: string; runId: string | null; costUsd: number | null }
export interface DataChange { step: number; key: string; before: unknown; after: unknown; at: string; revertedAt?: string }
export interface ControllerLimits { minutes: number; usd: number }
export const DEFAULT_LIMITS: ControllerLimits;                       // { minutes: 120, usd: 10 }
export function clampLimits(v: Partial<ControllerLimits>): ControllerLimits; // minutes 1..1440, usd 0.5..500, bad values = default
export interface ControllerRecord {
  id: string; goal: string; projectRoot: string; startedAt: string; endedAt: string | null;
  status: ControllerStatus; summary: string;
  plan: ControllerPlan | null; problems: PlanProblem[];
  steps: StepRecord[]; changes: DataChange[]; costUsd: number; limits: ControllerLimits;
  /** What the view's Log shows: one line per event, the oldest dropped beyond MAX_LOG_LINES. */
  log: string[];
}
export const MAX_LOG_LINES = 500;
export function newRecord(input: { id: string; goal: string; projectRoot: string; limits: ControllerLimits }, now: Date): ControllerRecord;
export function decodeRecord(v: unknown): ControllerRecord | null;
export function isLiveStatus(s: ControllerStatus): boolean;          // planning | running
export type RecordFs = Pick<FsApi, "list" | "read" | "write" | "create">;
export function recordPath(id: string): string;                      // refuses an id isSafeRunId rejects
export async function writeRecord(fs: RecordFs, record: ControllerRecord): Promise<void>;
export async function readRecord(fs: RecordFs, id: string): Promise<ControllerRecord | null>;
/** Newest first. */
export async function listRecords(fs: RecordFs, limit?: number): Promise<ControllerRecord[]>;
```

- [ ] **Step 1: Write the failing test**

```js
test("a record survives a write and a read, and a second write replaces it", async () => {
  const fs = memFs();
  const r = newRecord({ id: "c1", goal: "g", projectRoot: "/p", limits: DEFAULT_LIMITS }, new Date("2026-12-08T01:00:00Z"));
  await writeRecord(fs, r);
  await writeRecord(fs, { ...r, status: "running", changes: [{ step: 1, key: "loop.schedule", before: { cron: "" }, after: { cron: "0 2 * * *" }, at: "2026-12-08T01:01:00Z" }] });
  const back = await readRecord(fs, "c1");
  assert.equal(back.status, "running");
  assert.equal(back.changes.length, 1);
});
test("a project that never ran the controller lists nothing", async () => { assert.deepEqual(await listRecords(memFs()), []); });
test("lists newest first and skips a file it cannot read", async () => {
  const fs = memFs({ "system/controller/runs/bad.json": "{not json" });
  await writeRecord(fs, newRecord({ id: "a", goal: "g", projectRoot: "/p", limits: DEFAULT_LIMITS }, new Date("2026-12-01T00:00:00Z")));
  await writeRecord(fs, newRecord({ id: "b", goal: "g", projectRoot: "/p", limits: DEFAULT_LIMITS }, new Date("2026-12-02T00:00:00Z")));
  assert.deepEqual((await listRecords(fs)).map((r) => r.id), ["b", "a"]);
});
test("limits are pulled into range", () => {
  assert.deepEqual(clampLimits({ minutes: 0, usd: 99999 }), { minutes: 1, usd: 500 });
  assert.deepEqual(clampLimits({ minutes: NaN }), DEFAULT_LIMITS);
});
test("an unsafe id has no path", () => { assert.throws(() => recordPath("../x")); });
```

- [ ] **Step 2: Run it and see it fail.**
- [ ] **Step 3: Implement.** Make the folders the way `appendRunRecord` in `../history.ts` does (the host's create is not recursive); reuse `isSafeRunId` and `isMissing` from there. `writeRecord` drops the oldest files beyond `MAX_CONTROLLER_RECORDS`.
- [ ] **Step 4: Run it and see it pass.**
- [ ] **Step 5: Commit** `feat(controller): run record`.

### Task 6: Step runner

**Files:**
- Create: `ui/screens/loop/native/controller/run.ts`
- Test: `ui/screens/loop/tests/controller-run.test.mjs`

**Interfaces:**
- Consumes: Tasks 1, 2, 4, 5.
- Produces:

```ts
export interface StepOutcome { ok: boolean; note: string; runId?: string | null; costUsd?: number | null }
export interface PlanReply { plan: ControllerPlan | null; costUsd: number; error?: string }
export interface ControllerDeps {
  now(): Date;
  keys: readonly DataKey[];
  keyEnv: KeyEnv;
  world(): Promise<CheckWorld>;
  plan(goal: string, world: CheckWorld, problems: readonly PlanProblem[], remainingUsd: number, signal: AbortSignal): Promise<PlanReply>;
  /** Starts the target and resolves when the run it started has ended. */
  startTarget(target: RunTarget, signal: AbortSignal): Promise<StepOutcome>;
  save(record: ControllerRecord): Promise<void>;
  onChange(record: ControllerRecord): void;
}
export interface ControllerInput { id: string; goal: string; projectRoot: string; limits: ControllerLimits; signal: AbortSignal }
/** `signal.reason === "limit"` ends the run as "limit"; any other abort ends it as "stopped". */
export async function runController(input: ControllerInput, deps: ControllerDeps): Promise<ControllerRecord>;
```

Rules the tests pin:

- `save` is called once when the plan is accepted, once after each step that does not end the run, and once at the end with the final status and `endedAt`. A passed run of 3 steps makes 4 saves; a refused run makes 1. A failed `save` ends the run as failed before the next step (a change that is not on disk cannot be reverted).
- `costUsd` is the planner calls plus the `costUsd` of every finished step. Each planner call gets `limits.usd - costUsd` as `remainingUsd`.
- `log` gets one line when the plan is accepted or refused (with each problem), and one line at the start and at the end of each step.
- Plan, check; problems go back to `plan` once; still problems, a null plan, or 0 steps ends as `"refused"` with no `write` and no `startTarget`.
- A `data` step: `before = read`, `write`, `after = read`. If `after` is not `sameValue` to the value, write `before` back (`remove` when `before` is null) and fail the step. Else record the change.
- The first failed step ends the run as `"failed"`; later steps are `"notRun"`.
- Before each step: aborted, or `costUsd >= limits.usd`, ends the run (`"stopped"` / `"limit"`).
- A thrown error in a step is a failed step with the error text as its note.

- [ ] **Step 1: Write the failing test.** `deps(opts)` builds `ControllerDeps` over fakes and records what happened: `plans` (the replies of `plan`, in order; calls land in `planCalls`), `outcomes` (the replies of `startTarget`, default `{ ok: true, note: "" }`; targets land in `started`), `stored` (the keys' starting values; any `k.*` id is a fake `DataKey` over that map, its writes land in `writes` as `[id, value]`), `dropWrites` (ids whose write is ignored), `onStart` (called inside `startTarget`), `failSaveAt` (the save number that throws; saved records land in `saves`). `world()` is a fixed `CheckWorld`.

```js
test("runs the steps in order and records each change", async () => {
  const d = deps({ plans: [plan(dataStep("k.a", 1), runLoop("test"), dataStep("k.b", 2))] });
  const r = await runController(input(), d);
  assert.equal(r.status, "passed");
  assert.deepEqual(r.steps.map((s) => s.status), ["done", "done", "done"]);
  assert.deepEqual(r.changes.map((c) => [c.step, c.key, c.before, c.after]), [[1, "k.a", null, 1], [3, "k.b", null, 2]]);
  assert.equal(d.saves.length, 4);
  assert.equal(d.saves.at(-1).status, "passed");
  assert.ok(d.saves.at(-1).endedAt);
  assert.ok(r.log.length >= 7);
});
test("an invalid plan gets one more try, then the run is refused and nothing is written", async () => {
  const bad = plan(dataStep("vault.apiKey", "x"));
  const d = deps({ plans: [bad, bad] });
  const r = await runController(input(), d);
  assert.equal(r.status, "refused");
  assert.equal(d.planCalls.length, 2);
  assert.equal(d.planCalls[1].problems.length, 1);
  assert.deepEqual(d.writes, []);
  assert.deepEqual(d.started, []);
  assert.equal(d.saves.length, 1);
  assert.equal(d.saves[0].status, "refused");
});
test("the second try can fix the plan", async () => {
  const r = await runController(input(), deps({ plans: [plan(dataStep("vault.apiKey", "x")), plan(dataStep("k.a", 1))] }));
  assert.equal(r.status, "passed");
});
test("a plan with no steps is refused", async () => { assert.equal((await runController(input(), deps({ plans: [plan()] }))).status, "refused"); });
test("the first failed step ends the run", async () => {
  const d = deps({ plans: [plan(dataStep("k.a", 1), runLoop("test"), dataStep("k.b", 2))], outcomes: [{ ok: false, note: "The loop failed." }] });
  const r = await runController(input(), d);
  assert.equal(r.status, "failed");
  assert.deepEqual(r.steps.map((s) => s.status), ["done", "failed", "notRun"]);
  assert.equal(r.changes.length, 1);
});
test("a write that does not read back is put back and fails the step", async () => {
  const d = deps({ plans: [plan(dataStep("k.drop", 5))], dropWrites: ["k.drop"], stored: { "k.drop": 1 } });
  const r = await runController(input(), d);
  assert.equal(r.steps[0].status, "failed");
  assert.deepEqual(r.changes, []);
  assert.deepEqual(d.writes.at(-1), ["k.drop", 1]);
});
test("Stop ends the run where it is", async () => {
  const ac = new AbortController();
  const d = deps({ plans: [plan(runLoop("test"), dataStep("k.a", 1))], onStart: () => ac.abort("stop") });
  const r = await runController(input({ signal: ac.signal }), d);
  assert.equal(r.status, "stopped");
  assert.equal(r.steps[1].status, "notRun");
});
test("the time limit and the cost limit end the run as limit", async () => {
  const ac = new AbortController();
  const timed = await runController(input({ signal: ac.signal }), deps({ plans: [plan(runLoop("test"), dataStep("k.a", 1))], onStart: () => ac.abort("limit") }));
  assert.equal(timed.status, "limit");
  const cost = await runController(input({ limits: { minutes: 60, usd: 1 } }), deps({ plans: [plan(runLoop("test"), dataStep("k.a", 1))], outcomes: [{ ok: true, note: "", costUsd: 1.5 }] }));
  assert.equal(cost.status, "limit");
  assert.equal(cost.steps[1].status, "notRun");
});
test("a record that cannot be saved ends the run", async () => {
  const d = deps({ plans: [plan(dataStep("k.a", 1), dataStep("k.b", 2))], failSaveAt: 2 });
  const r = await runController(input(), d);
  assert.equal(r.status, "failed");
  assert.deepEqual(d.writes.map((w) => w[0]), ["k.a"]);
});
```

- [ ] **Step 2: Run it and see it fail.**
- [ ] **Step 3: Implement `runController`.** It never throws: every outcome is a record. `onChange` is called with a fresh copy whenever the record changes.
- [ ] **Step 4: Run it and see it pass.**
- [ ] **Step 5: Commit** `feat(controller): step runner`.

---

## Phase 2: planner, start and view

### Task 7: Planner prompt and call

**Files:**
- Create: `schema/tasks/prompts/controller.plan.md`, `ui/screens/loop/native/controller/planner.ts`
- Modify: `schema/tasks/registry.json` (new task `controller.plan`)
- Regenerated (never by hand): `ui/screens/tasks/registry.generated.ts`, `ui/screens/tasks/prompts.generated.ts`, `extension/core/task-registry.generated.mjs`, `extension/core/task-prompts.generated.mjs`
- Test: `ui/screens/loop/tests/controller-planner.test.mjs`

**Interfaces:**
- Consumes: `PLAN_SCHEMA`, `decodePlan` (Task 1); `DataKey` (Task 2); `CheckWorld`, `PlanProblem` (Task 4); `PlanReply` (Task 6); `PROMPTS` (`ui/screens/tasks/prompts.generated.ts`); `AgentRunReply` (`../stage-exec.ts`).
- Produces:

```ts
export const PLANNER_TIMEOUT_MS = 10 * 60 * 1000;
/** The prompt frame plus the goal, the loops, the tasks, each key with its example and current value, and the problems of the last try. */
export function plannerMessage(input: { goal: string; world: CheckWorld; keys: readonly DataKey[]; current: Readonly<Record<string, unknown>>; problems: readonly PlanProblem[] }): string;
export async function planOnce(input: { goal: string; world: CheckWorld; keys: readonly DataKey[]; current: Readonly<Record<string, unknown>>; problems: readonly PlanProblem[]; repoRoot: string; remainingUsd: number; signal: AbortSignal }, core: Pick<CoreClient, "request">): Promise<PlanReply>;
```

- [ ] **Step 1: Write the prompt** `schema/tasks/prompts/controller.plan.md`. It must say, in this order: you write a plan and nothing else; you change no file; the two step types and their fields; only the listed loops, tasks and data keys exist; a step that names anything else makes the whole plan invalid; never plan a shell command, a secret, a permission, an install or a delete; fewest steps that reach the goal, at most 20; when the goal cannot be reached with what is listed, return 0 steps and say why in `summary`.
- [ ] **Step 2: Add the registry task.** Copy the `factory.plan` entry of `schema/tasks/registry.json`; set `id` `controller.plan`, `label` `Controller plan`, `description` `Controller: turn the owner's goal into a plan of run and data steps. Changes nothing.`, `runner.prompt` `prompts/controller.plan.md`, `readOnly` `true`, `revision` `1`, `knownPromptHashes` to the hash the conformance script reports. Keep `schedule.backend` `none` and `schedulable` `false`. Use the group value the schema allows (`registry.schema.json`).
- [ ] **Step 3: Regenerate and check**

Run: `node scripts/gen-task-registry.mjs && node scripts/conformance-tasks.mjs`
Expected: both exit 0.

- [ ] **Step 4: Write the failing test**

```js
test("the request is read-only, schema-bound and capped", async () => {
  const core = fakeCore({ structured: { summary: "s", steps: [] }, usage: { costUsd: 0.2 }, ran: true });
  const r = await planOnce(input({ remainingUsd: 3 }), core);
  const body = core.calls[0].opts.body;
  assert.equal(core.calls[0].path, "/kb/loop/agent-run");
  assert.equal(body.readOnly, true);
  assert.equal(body.role, "plan");
  assert.deepEqual(body.outputSchema, PLAN_SCHEMA);
  assert.equal(body.remainingRunUsd, 3);
  assert.equal(body.skills, undefined);
  assert.deepEqual(r, { plan: { summary: "s", steps: [] }, costUsd: 0.2 });
});
test("an answer that is not a plan is null with a reason", async () => {
  const r = await planOnce(input(), fakeCore({ structured: { steps: "no" }, usage: { costUsd: 0.1 } }));
  assert.equal(r.plan, null);
  assert.ok(r.error);
});
test("a failed call is a reply, not a throw", async () => {
  const r = await planOnce(input(), { request: async () => { throw new Error("link lost"); } });
  assert.equal(r.plan, null);
  assert.match(r.error, /link lost/);
});
test("the message carries the goal, the lists and the last problems", () => {
  const m = plannerMessage({ goal: "night checks", world, keys: DATA_KEYS, current: { "loop.schedule": { cron: "" } }, problems: [{ step: 2, reason: "vault.apiKey is never set by the controller." }] });
  for (const part of ["night checks", "loop.schedule", "routing.tiers", "review.code", "step 2", "never set"]) assert.ok(m.includes(part), part);
});
test("a goal longer than the cap is cut", () => {
  assert.ok(plannerMessage({ goal: "x".repeat(10000), world, keys: DATA_KEYS, current: {}, problems: [] }).length < 4000 + 20000);
});
```

- [ ] **Step 5: Run it and see it fail.**
- [ ] **Step 6: Implement `planner.ts`.** The frame is `PROMPTS["controller.plan"]`. The loop list gives `id`, `name`, whether approved, and `human review` when set. Cut the goal at `MAX_GOAL_CHARS`.
- [ ] **Step 7: Run it and see it pass.**
- [ ] **Step 8: Commit** `feat(controller): planner prompt and call`.

### Task 8: Starting a run and waiting for it

**Files:**
- Create: `ui/screens/loop/native/controller/targets.ts`
- Modify: `ui/screens/loop/native/run-manager-host.ts` (add `startTextRun` beside `startIssueRuns`, line ~275)
- Test: `ui/screens/loop/tests/controller-targets.test.mjs`

**Interfaces:**
- Consumes: `RunTarget` (Task 1), `StepOutcome` (Task 6); `RunItem`, `LoopRunEvent`, `loopRunItem` (`../run-manager.ts`); `ScheduledOutcome` (`../../../tasks/schedule.ts`).
- Produces:

```ts
// run-manager-host.ts: stores the text as a Factory card and starts one full run, as startIssueRuns does for an issue.
export async function startTextRun(projectRoot: string, title: string, body: string): Promise<{ runId: string | null; reason?: string }>;

// targets.ts
export interface FinishedRun { statusCode: string; statusSummary: string; costUsd: number | null }
export interface TargetDeps {
  projectRoot: string;
  loops(): Promise<readonly LoopDefinition[]>;
  startRun(projectRoot: string, item: RunItem): string;                 // run manager startRun(..., "full")
  cancelRun(runId: string): void;
  subscribeLoopRunEvents(listener: (e: LoopRunEvent) => void): () => void;
  /** Called once for each finished run-manager run (wired from onRunFinished in Task 9). */
  onRunFinished(listener: (runId: string, run: FinishedRun) => void): () => void;
  startIssueRuns(projectRoot: string, issueIds: readonly string[]): Promise<{ runIds: string[]; missing: string[] }>;
  startTextRun(projectRoot: string, title: string, body: string): Promise<{ runId: string | null; reason?: string }>;
  runTask(taskId: string, signal: AbortSignal): Promise<ScheduledOutcome>;
}
export function createStartTarget(d: TargetDeps): (target: RunTarget, signal: AbortSignal) => Promise<StepOutcome>;
```

Rules: a loop run is started with `loopRunItem(loop, { command: target.task, inputPath: target.inputPath, scheduled: true })`. A step is `ok` only when the run's `statusCode` is `"success"`; any other code is failed with `statusSummary` as the note (`"awaiting_review"` reads "The run is held for a person."). A `LoopRunEnd` with `refused: true` for the started run id is failed with its `notice`. An abort calls `cancelRun(runId)` and resolves failed with note `"Stopped."`. Every listener is removed when the step resolves.

- [ ] **Step 1: Write the failing test.** `world(over)` builds `TargetDeps` over fakes: one loop `test`; `startRun` returns `"r1"` and records `{ item }` in `started`; `finish(runId, run)` calls the `onRunFinished` listeners; `emit(e)` calls the loop-event listeners; `cancelled` holds cancelled run ids; `listeners()` counts the listeners still attached; `over.issues`, `over.text` and `over.task` are the replies of the three other starters. `w.start` is `createStartTarget(deps)`. `tick()` awaits one macrotask.

```js
test("a loop run is started as scheduled and the step ends with the run", async () => {
  const w = world();
  const p = w.start({ kind: "loop", loopId: "test", task: "fix a" }, new AbortController().signal);
  await tick();
  assert.equal(w.started[0].item.loop.scheduled, true);
  assert.equal(w.started[0].item.loop.command, "fix a");
  w.finish("r1", { statusCode: "success", statusSummary: "The loop passed.", costUsd: 0.4 });
  assert.deepEqual(await p, { ok: true, note: "The loop passed.", runId: "r1", costUsd: 0.4 });
  assert.equal(w.listeners(), 0);
});
test("a run that did not pass fails the step", async () => {
  for (const code of ["failed", "error", "aborted", "awaiting_review", "blocked.repair_out_of_scope"]) {
    const w = world();
    const p = w.start({ kind: "loop", loopId: "test" }, new AbortController().signal);
    await tick();
    w.finish("r1", { statusCode: code, statusSummary: "x", costUsd: null });
    assert.equal((await p).ok, false, code);
  }
});
test("a refused start fails the step with the reason", async () => {
  const w = world();
  const p = w.start({ kind: "loop", loopId: "test" }, new AbortController().signal);
  await tick();
  w.emit({ type: "finished", runId: "r1", loopId: "test", projectRoot: "/p", notice: "Approve this loop's commands on the Loop page first.", log: [], refused: true, manualShip: null });
  assert.deepEqual(await p, { ok: false, note: "Approve this loop's commands on the Loop page first.", runId: "r1", costUsd: null });
});
test("a loop that is gone fails without starting anything", async () => {
  const w = world();
  assert.equal((await w.start({ kind: "loop", loopId: "gone" }, new AbortController().signal)).ok, false);
  assert.deepEqual(w.started, []);
});
test("Stop cancels the started run", async () => {
  const w = world();
  const ac = new AbortController();
  const p = w.start({ kind: "loop", loopId: "test" }, ac.signal);
  await tick();
  ac.abort("stop");
  assert.deepEqual(w.cancelled, ["r1"]);
  assert.equal((await p).ok, false);
});
test("a missing issue and an unstarted text item fail the step", async () => {
  assert.equal((await world({ issues: { runIds: [], missing: ["i9"] } }).start({ kind: "factoryIssue", issueId: "i9" }, new AbortController().signal)).ok, false);
  assert.equal((await world({ text: { runId: null, reason: "No Factory loop." } }).start({ kind: "factory", title: "t", body: "b" }, new AbortController().signal)).note, "No Factory loop.");
});
test("a task step is the task's own answer", async () => {
  assert.deepEqual(await world({ task: { ok: false, summary: "No repository.", code: "NO_REPO" } }).start({ kind: "task", taskId: "review.code" }, new AbortController().signal), { ok: false, note: "No repository.", runId: null, costUsd: null });
});
```

- [ ] **Step 2: Run it and see it fail.**
- [ ] **Step 3: Implement `targets.ts`**, then `startTextRun` in `run-manager-host.ts` from `workItemFromText` and `sendToFactory` (`ui/screens/factory/intake.ts`), the way `startIssueRuns` is built from `workItemFromIssue`.
- [ ] **Step 4: Run it and see it pass.** Also run `../ui/screens/factory/tests/*.test.*` (nothing there may change).
- [ ] **Step 5: Commit** `feat(controller): start a run and wait for it`.

### Task 9: Host wiring, live state, Start and Stop

**Files:**
- Create: `ui/screens/loop/native/controller/controller-host.ts`, `ui/screens/loop/native/controller/live.ts`
- Modify: `ui/screens/loop/native/run-manager-host.ts:143` (`onRunFinished` also calls `noteControllerRunFinished`), `ui/screens/shell/Shell.tsx` (install once, next to the Loop schedule wiring near line 304)
- Test: `ui/screens/loop/tests/controller-live.test.mjs`

**Interfaces:**
- Consumes: Tasks 1 to 8.
- Produces:

```ts
// live.ts (pure: the one-run-at-a-time holder, tested without the shell)
export interface ControllerLive { record: ControllerRecord | null; busy: boolean }
export interface LiveDeps {
  activeProject(): string | null;
  newId(): string;
  now(): Date;
  setTimeout(fn: () => void, ms: number): number;
  clearTimeout(id: number): void;
  run(input: ControllerInput, onChange: (r: ControllerRecord) => void): Promise<ControllerRecord>;
}
export function createLive(d: LiveDeps): {
  get(): ControllerLive;
  subscribe(listener: () => void): () => void;
  start(goal: string, limits: Partial<ControllerLimits>): { ok: true } | { ok: false; reason: string };
  stop(): void;
  /** The open project changed: a run of another project is stopped. */
  projectChanged(): void;
};

// controller-host.ts (the only controller file that imports the shell)
export function installControllerHost(): void;
export function controllerLive(): ControllerLive;
export function subscribeController(listener: () => void): () => void;
export function startController(goal: string, limits: Partial<ControllerLimits>): { ok: true } | { ok: false; reason: string };
export function stopController(): void;
export function pastControllerRuns(limit?: number): Promise<ControllerRecord[]>;
export function noteControllerRunFinished(runId: string, run: FinishedRun): void;
```

Refusal texts of `start`, exactly: `"Open a project first."`, `"Type a goal first."`, `"A controller run is already going."`.

- [ ] **Step 1: Write the failing test.** `live(opts)` is `createLive` over fakes, with the fakes' state on the returned object: `project` (default `"/p"`, read by `activeProject`), `timers` (`{ fn, ms }` of each `setTimeout`), `cleared` (ids passed to `clearTimeout`), `inputs` (each `ControllerInput` given to `run`), `settled()` (resolves when `run` has resolved). `run` resolves at once with a passed record unless `opts.hold` is set.

```js
test("start refuses without a project, without a goal, and while a run is going", () => {
  assert.deepEqual(live({ project: null }).start("g", {}), { ok: false, reason: "Open a project first." });
  assert.deepEqual(live().start("   ", {}), { ok: false, reason: "Type a goal first." });
  const l = live({ hold: true });
  assert.deepEqual(l.start("g", {}), { ok: true });
  assert.deepEqual(l.start("g2", {}), { ok: false, reason: "A controller run is already going." });
});
test("the time limit aborts with the limit reason, Stop with another", async () => {
  const a = live({ hold: true });
  a.start("g", { minutes: 5 });
  assert.equal(a.timers[0].ms, 5 * 60 * 1000);
  a.timers[0].fn();
  assert.equal(a.inputs[0].signal.reason, "limit");
  const b = live({ hold: true });
  b.start("g", {});
  b.stop();
  assert.ok(b.inputs[0].signal.aborted);
  assert.notEqual(b.inputs[0].signal.reason, "limit");
});
test("a project switch stops the run", () => {
  const l = live({ hold: true });
  l.start("g", {});
  l.project = "/other";
  l.projectChanged();
  assert.ok(l.inputs[0].signal.aborted);
});
test("the timer is cleared and busy is false when the run ends", async () => {
  const l = live();
  l.start("g", {});
  await l.settled();
  assert.equal(l.get().busy, false);
  assert.equal(l.cleared.length, 1);
  assert.equal(l.get().record.status, "passed");
});
```

- [ ] **Step 2: Run it and see it fail.**
- [ ] **Step 3: Implement `live.ts`**, then `controller-host.ts`. The host builds `ControllerDeps`:
  - `keyEnv`: `fs` = `projectGuardedFs(createHostFs(), projectRoot, activeProject)` (`../run-manager.ts`), `storage` = `localStorage`, `core` = the shell's core client, `host` = `invokeHost`.
  - `world()`: `loadLoops`; `taskIds` = registry tasks with `schedule.schedulable` true (`ui/screens/tasks/registry.generated.ts`); `validCron` = `validateCron` (the one `loop-schedule-wiring.ts` passes); `loopApproved` from `approvalStatus(loopId).approved` for each loop that has a command (a loop with none is approved); `factoryLoop` from `loadOrCreateFactoryLoop`.
  - `plan`: reads every key's current value, then `planOnce` with `repoRoot` = `invokeHost("loop_work_root")`.
  - `startTarget`: `createStartTarget` with the run manager functions, `startIssueRuns`, `startTextRun`, and `runTask` = `runRegisteredTask(id, { projectRoot, promptOverride: null, scheduled: true, core, signal, log })`.
  - `save`: `writeRecord`.
  - After a `desktop.prefs` step that named `theme`, apply it to the open window with the same call Settings uses (`ui/screens/shell/settings-adapter.ts:392-396`).
- [ ] **Step 4: Run it and see it pass**, then `make typecheck-desktop`.
- [ ] **Step 5: Commit** `feat(controller): host wiring, live state, start and stop`.

### Task 10: Controller screen

**Files:**
- Create: `ui/screens/controller/view-model.ts`, `ui/screens/controller/ControllerScreen.tsx`, `ui/screens/controller/index.tsx`, `ui/screens/controller/tests/view-model.test.mjs`
- Modify: `ui/screens/shell/sections.ts` (`SectionId`, the section list entry `{ id: "controller", label: "Controller", enabled: true }`, `SSH_SECTIONS`), `ui/screens/shell/toolbar-model.ts` (`TOOLBAR_IDS`), `ui/screens/shell/features.ts` (same feature as the `"loop"` case), `ui/screens/shell/Shell.tsx` (render), `desktop/package.json` (add `../ui/screens/controller/tests/*.test.*` to `test`), `ui/screens/shell/tests/sections.test.mjs` and `features.test.mjs` (the new id)

**Interfaces:**
- Consumes: `ControllerRecord`, `isLiveStatus`, `DEFAULT_LIMITS` (Task 5); the `controller-host.ts` functions (Task 9).
- Produces:

```ts
export interface StepRow { n: number; type: "run" | "data"; label: string; detail: string; state: StepStatus; runId: string | null }
export interface ChangeRow { step: number; key: string; text: string; reverted: boolean }
export interface ControllerView { goal: string; statusLine: string; interrupted: boolean; steps: StepRow[]; changes: ChangeRow[]; problems: string[]; canStop: boolean; canRevert: boolean }
/** `live` = this record is the run going on now. */
export function viewOf(record: ControllerRecord, live: boolean, now: Date): ControllerView;
/** "<before> → <after>", each side cut at 60 characters; null reads "(none)". */
export function changeText(before: unknown, after: unknown): string;
```

Layout (the spec's sketch): the goal field, the two limit fields and Start when no run is going; then Status, Plan, Changes, Log; past runs below. The only controls on a run are Stop (while live) and Revert (Task 11). A step with a `runId` shows "open run", which publishes the shell bus `goto-section` event (`loop`, or `conflicts` for a Factory run) and does nothing else. `canRevert` is true when the record is not the live run and has a change without `revertedAt`. Use the kit `Form` and a submit `Button` so Enter starts the run, and follow the kit's `isImeKey` rule for the goal field.

- [ ] **Step 1: Write the failing test**

```js
test("a running record reads as the sketch does", () => {
  const v = viewOf(running, true, new Date("2026-12-08T01:12:00Z"));
  assert.equal(v.statusLine, "running · step 3 of 5 · 12 min · $0.84");
  assert.deepEqual(v.steps.map((s) => s.state), ["done", "done", "running", "pending", "pending"]);
  assert.equal(v.canStop, true);
  assert.equal(v.canRevert, false);
});
test("a record left running with no live run is interrupted and can be reverted", () => {
  const v = viewOf(running, false, new Date("2026-12-09T00:00:00Z"));
  assert.equal(v.interrupted, true);
  assert.match(v.statusLine, /^interrupted/);
  assert.equal(v.canStop, false);
  assert.equal(v.canRevert, true);
});
test("a refused run lists its problems and has nothing to revert", () => {
  const v = viewOf(refused, false, new Date());
  assert.deepEqual(v.problems, ["Step 1: vault.apiKey is never set by the controller."]);
  assert.equal(v.canRevert, false);
});
test("change text is short and names nothing as (none)", () => {
  assert.equal(changeText(null, { cron: "0 2 * * *" }), '(none) → {"cron":"0 2 * * *"}');
  assert.ok(changeText({ a: "x".repeat(500) }, 1).length <= 60 + 4 + 1);
});
```

- [ ] **Step 2: Run it and see it fail.**
- [ ] **Step 3: Implement `view-model.ts`**, then the screen and the section registration. Screens import kit building blocks only; `ui/screens/shell/tests/no-duplicate-helpers.test.mjs` must stay green.
- [ ] **Step 4: Run** `cd desktop && npm test --silent` and `make typecheck-desktop`. Expected: both pass.
- [ ] **Step 5: Run the app** (`run` skill) and start one run with the goal `Set the Loop schedule to 02:00 every day`. Expected: one `data` step, status `passed`, one line under Changes, no dialog at any point. If the app cannot be driven from this session, say so in the hand-over instead of claiming it.
- [ ] **Step 6: Commit** `feat(controller): Controller screen`.

### Task 10b: Master control mode (view-only lock)

**Files:**
- Modify: `ui/screens/shell/gate.ts:67` (`sectionInert`), `ui/screens/shell/Shell.tsx:530` (pass the lock) and `:565` (the side chat is already `readOnly`; the main chat dock gets the same while locked), `ui/screens/tasks/scheduler-host.ts:89` (`writeRunLive`), `ui/screens/loop/native/loop-schedule-wiring.ts:20` (`runActive`), `ui/screens/shell/self-heal-auto-host.ts:38` (`loopBusy`), `ui/screens/loop/native/run-manager-host.ts:308` (`kickPoll`: no claim while locked)
- Test: `ui/screens/shell/tests/gate.test.mjs` (add cases), `ui/screens/loop/tests/controller-lock.test.mjs`

**Interfaces:**
- Consumes: `controllerLive`, `subscribeController` (Task 9).
- Produces:

```ts
// ui/screens/shell/gate.ts: `locked` = a controller run is going. Every section but "controller" is then inert.
export function sectionInert(gate: Gate, sectionId: string, reachable: boolean, locked?: boolean): boolean;
// ui/screens/loop/native/controller/controller-host.ts
/** True while a controller run is going. The schedulers ask this beside their own busy check. */
export function controllerBusy(): boolean;
```

The lock holds what a person or a timer starts. It must not hold `startRun`, `startIssueRuns`, `startTextRun` or `runRegisteredTask` themselves: the controller calls those.

- [ ] **Step 1: Write the failing tests**

```js
// gate.test.mjs
test("a controller run makes every other section view-only", () => {
  for (const id of ["chat", "explorer", "loop", "conflicts", "autotasks", "settings", "library"]) assert.equal(sectionInert("open", id, true, true), true, id);
  assert.equal(sectionInert("open", "controller", true, true), false);
});
test("with no controller run nothing changes", () => {
  for (const gate of ["open", "core", "restarting"]) for (const id of ["chat", "settings", "welcome", "controller"])
    assert.equal(sectionInert(gate, id, true, false), sectionInert(gate, id, true));
});
// controller-lock.test.mjs: the four holders ask the lock (source text, as no-duplicate-helpers.test.mjs reads sources)
test("every scheduler asks controllerBusy", () => {
  for (const file of ["ui/screens/tasks/scheduler-host.ts", "ui/screens/loop/native/loop-schedule-wiring.ts", "ui/screens/shell/self-heal-auto-host.ts", "ui/screens/loop/native/run-manager-host.ts"])
    assert.match(read(file), /controllerBusy\(\)/, file);
});
test("the run manager's own start functions do not ask it", () => {
  assert.doesNotMatch(read("ui/screens/loop/native/run-manager.ts"), /controllerBusy/);
});
```

- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.** In each of the four holders, `controllerBusy()` is OR-ed into the existing busy check, so the existing skip path and its message are reused. The shell subscribes with `subscribeController` and passes the lock to every `SectionSlot`.
- [ ] **Step 4: Run** `cd desktop && npm test --silent` and `make typecheck-desktop`. Expected: both pass.
- [ ] **Step 5: Run the app.** Start a controller run, then try to press a button on the Loop page and to type in Chat. Expected: neither reacts, both pages can still be opened and read, and Stop on the Controller screen gives control back. Check that a page that scrolls can still be scrolled while it is view-only; if `inert` blocks scrolling, say so in the hand-over instead of working around it.
- [ ] **Step 6: Commit** `feat(controller): view-only mode while a run is going`.

---

## Phase 3: Revert and finish

### Task 11: Revert

**Files:**
- Create: `ui/screens/loop/native/controller/revert.ts`
- Modify: `ui/screens/loop/native/controller/controller-host.ts` (add `revertController`), `ui/screens/controller/ControllerScreen.tsx` (Revert button and its result line)
- Test: `ui/screens/loop/tests/controller-revert.test.mjs`

**Interfaces:**
- Consumes: `ControllerRecord`, `DataChange` (Task 5); `DataKey`, `KeyEnv`, `sameValue` (Task 2).
- Produces:

```ts
export interface RevertResult { reverted: number[]; skipped: { step: number; reason: string }[] }
/** Newest change first. Returns the record with `revertedAt` set on each reverted change. */
export async function revertChanges(record: ControllerRecord, keys: readonly DataKey[], env: KeyEnv, now: () => Date): Promise<{ record: ControllerRecord; result: RevertResult }>;
// controller-host.ts
export function revertController(id: string): Promise<RevertResult>;
```

Skip reasons, exactly: `"Changed since the run."`, `"Already reverted."`, `"This key can no longer be set."`. The text beside the button, exactly: `Puts back the data only. Work a started run did on the code is not undone.`

- [ ] **Step 1: Write the failing test**

```js
test("puts the before values back, newest first", async () => {
  const w = world({ "k.a": 2, "k.b": 9 });
  const { record, result } = await revertChanges(rec([ch(1, "k.a", 1, 2), ch(2, "k.b", 8, 9)]), w.keys, w.env, now);
  assert.deepEqual(w.writes, [["k.b", 8], ["k.a", 1]]);
  assert.deepEqual(result, { reverted: [2, 1], skipped: [] });
  assert.ok(record.changes.every((c) => c.revertedAt));
});
test("a value a person changed later is left alone", async () => {
  const w = world({ "k.a": 7 });
  const { result } = await revertChanges(rec([ch(1, "k.a", 1, 2)]), w.keys, w.env, now);
  assert.deepEqual(w.writes, []);
  assert.deepEqual(result.skipped, [{ step: 1, reason: "Changed since the run." }]);
});
test("a value that did not exist before is removed", async () => {
  const w = world({ "k.a": 2 });
  await revertChanges(rec([ch(1, "k.a", null, 2)]), w.keys, w.env, now);
  assert.deepEqual(w.removed, ["k.a"]);
});
test("a second revert does nothing, and a key that is gone is skipped", async () => {
  const w = world({ "k.a": 2 });
  const first = await revertChanges(rec([ch(1, "k.a", 1, 2), ch(2, "k.gone", 1, 2)]), w.keys, w.env, now);
  assert.deepEqual(first.result.skipped, [{ step: 2, reason: "This key can no longer be set." }]);
  const again = await revertChanges(first.record, w.keys, w.env, now);
  assert.deepEqual(again.result.reverted, []);
  assert.equal(w.writes.length, 1);
});
test("one failed write does not stop the others", async () => {
  const w = world({ "k.a": 2, "k.b": 9 }, { failWrite: "k.b" });
  const { result } = await revertChanges(rec([ch(1, "k.a", 1, 2), ch(2, "k.b", 8, 9)]), w.keys, w.env, now);
  assert.deepEqual(result.reverted, [1]);
  assert.equal(result.skipped[0].step, 2);
});
```

- [ ] **Step 2: Run it and see it fail.**
- [ ] **Step 3: Implement.** `revertController` refuses while that record is the live run, reads the record, reverts, and writes the record back with `writeRecord`.
- [ ] **Step 4: Run it and see it pass.**
- [ ] **Step 5: Commit** `feat(controller): revert a run's data changes`.

### Task 12: Guards, docs and the gate

**Files:**
- Create: `docs/how-to/use-the-controller.md`
- Modify: `docs/explanation/invariants.md` (new section "Controller"), `mkdocs.yml` (nav), `CHANGELOG.md`, `ui/screens/loop/tests/ssh-parity.test.mjs` (if it lists sections or Loop features, add the controller)
- Test: `ui/screens/loop/tests/controller-guard.test.mjs`

- [ ] **Step 1: Write the guard test.** `sources` is `[fileName, text]` for every `.ts` file under `ui/screens/loop/native/controller/`, read with `node:fs`. It asserts:

```js
test("only controller-host.ts imports the shell or a host file", () => {
  for (const [name, text] of sources) if (name !== "controller-host.ts") assert.doesNotMatch(text, /-host\.ts"|shell\/host|@tauri-apps/, name);
});
test("no controller file approves a loop, ships, or sets a permission", () => {
  for (const [name, text] of sources) assert.doesNotMatch(text, /approveLoop|approveStage|loop_approve|\/kb\/loop\/ship"|shipHeldRun|\/auth\/me\/secrets|workspace-trust|tool-approvals|permissionMode/, name);
});
test("the core paths and host commands are a fixed list", () => {
  const all = sources.map(([, text]) => text).join("\n");
  const paths = new Set([...all.matchAll(/["'`](\/(?:kb|auth|admin|bus|host-api)\/[^"'`?]*)/g)].map((m) => m[1]));
  const commands = new Set([...all.matchAll(/\b(?:host|invokeHost)(?:<[^>]*>)?\(\s*"([a-z_]+)"/g)].map((m) => m[1]));
  // Core: the two settings writes (and their reads) and the planner call. Host: prefs and the work root.
  assert.deepEqual([...paths].sort(), ["/auth/me/prefs", "/kb/loop/agent-run", "/kb/routing-tiers"]);
  assert.deepEqual([...commands].sort(), ["get_prefs", "loop_work_root", "set_prefs"]);
});
```

- [ ] **Step 2: Run it.** Expected: PASS at once (it pins what Tasks 1 to 11 built). A failure here is a finding: fix the code, not the test.
- [ ] **Step 3: Write `docs/how-to/use-the-controller.md`**: what it does, the one-time loop command approval on the Loop page, the six data keys, what it never sets, the two limits, Stop, Revert and what Revert does not undo, "runs only while the app is open". One screenshot of the screen if the app could be run in Task 10.
- [ ] **Step 4: Add the invariants section "Controller"** with these four lines: the model writes a plan and holds no write tool; a key outside the table is refused and the never-set list has no switch; every run the controller starts carries `scheduled: true` and the controller never approves, ships or merges; the record is written after every step so an interrupted run can be reverted.
- [ ] **Step 5: Run the gate**

Run: `make regression`
Expected: exit 0. Read the command's own exit code.

- [ ] **Step 6: Commit** `docs(controller): how-to, invariants and guard test`.
- [ ] **Step 7: Hand over.** Review, fix, merge to local `main`, then remove `docs/superpowers/specs/2026-12-08-master-controller-design.md` and this plan in a commit `chore: remove the controller spec and plan`. Do not push; say how many commits are unpushed.
