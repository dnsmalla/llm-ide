// The run record: one JSON file per Master Controller run, rewritten after every step. It holds the goal, the plan,
// each step's status, every data change with its before and after value, and the log, so a run the app was closed
// during can still be seen and reverted. decodeRecord is the gate for a file read back from disk.
import type { FsApi } from "../../explorer/fs";
import { ensureDir, hostErrorCode } from "../../../kit/src/host-error.ts";
import { isRecord } from "../../../kit/src/decode.ts";
import { isMissing, isSafeRunId } from "#loop-core/history.ts";
import type { PlanProblem } from "./check.ts";
import { decodePlan, type ControllerPlan } from "./plan.ts";

export const CONTROLLER_RUNS_DIR = "system/controller/runs";
export const MAX_CONTROLLER_RECORDS = 200;
export const MAX_LOG_LINES = 500;
/** A record a run wrote never has this many changes; a file that does is damaged or not ours, so it is not a record. */
export const MAX_RECORD_CHANGES = 1000;
/** The JSON text of one change's before or after value. Larger values are refused, so a file cannot load huge data. */
export const MAX_CHANGE_VALUE_CHARS = 200_000;
/** The deepest nesting a change value may have. Settings nest a few levels; a value this deep is refused even when its
 * text is short, because JSON.stringify does not fail on such nesting (it only grows the text). */
export const MAX_CHANGE_VALUE_DEPTH = 100;

export type StepStatus = "pending" | "running" | "done" | "failed" | "notRun";
export type ControllerStatus = "planning" | "running" | "passed" | "failed" | "refused" | "nothing" | "stopped" | "limit";

const STEP_STATUSES: readonly StepStatus[] = ["pending", "running", "done", "failed", "notRun"];
const CONTROLLER_STATUSES: readonly ControllerStatus[] = [
  "planning", "running", "passed", "failed", "refused", "nothing", "stopped", "limit",
];

export interface StepRecord {
  status: StepStatus;
  note: string;
  runId: string | null;
  costUsd: number | null;
}

export interface DataChange {
  step: number;
  key: string;
  before: unknown;
  after: unknown;
  at: string;
  revertedAt?: string;
}

export interface ControllerLimits {
  minutes: number;
  usd: number;
}

export const DEFAULT_LIMITS: ControllerLimits = { minutes: 120, usd: 10 };
const MINUTES_RANGE = { min: 1, max: 1440 };
const USD_RANGE = { min: 0.5, max: 500 };
/** A record is small JSON; this caps what one read may load, so a damaged file cannot exhaust memory. */
const RECORD_READ_BYTES = 2_000_000;

export interface ControllerRecord {
  id: string;
  goal: string;
  projectRoot: string;
  startedAt: string;
  endedAt: string | null;
  status: ControllerStatus;
  summary: string;
  plan: ControllerPlan | null;
  problems: PlanProblem[];
  steps: StepRecord[];
  changes: DataChange[];
  costUsd: number;
  limits: ControllerLimits;
  /** What the view's Log shows: one line per event, the oldest dropped beyond MAX_LOG_LINES. */
  log: string[];
}

/** Each limit is pulled into its range; a missing or non-number field takes the default for that field. */
export function clampLimits(v: Partial<ControllerLimits>): ControllerLimits {
  return { minutes: wholeMinutes(v.minutes), usd: usdAmount(v.usd) };
}

function wholeMinutes(v: number | undefined): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return DEFAULT_LIMITS.minutes;
  return Math.min(MINUTES_RANGE.max, Math.max(MINUTES_RANGE.min, Math.floor(v)));
}

function usdAmount(v: number | undefined): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return DEFAULT_LIMITS.usd;
  return Math.min(USD_RANGE.max, Math.max(USD_RANGE.min, v));
}

/** A new record in the planning state, before the planner has answered. */
export function newRecord(
  input: { id: string; goal: string; projectRoot: string; limits: ControllerLimits },
  now: Date,
): ControllerRecord {
  return {
    id: input.id,
    goal: input.goal,
    projectRoot: input.projectRoot,
    startedAt: now.toISOString(),
    endedAt: null,
    status: "planning",
    summary: "",
    plan: null,
    problems: [],
    steps: [],
    changes: [],
    costUsd: 0,
    limits: { ...input.limits },
    log: [],
  };
}

function isOneOf<T extends string>(allowed: readonly T[], v: unknown): v is T {
  return typeof v === "string" && (allowed as readonly string[]).includes(v);
}

/** Maps every item of an array; null when the value is not an array or any item fails. */
function decodeEach<T>(v: unknown, decode: (item: unknown) => T | null): T[] | null {
  if (!Array.isArray(v)) return null;
  const out: T[] = [];
  for (const raw of v) {
    const item = decode(raw);
    if (item === null) return null;
    out.push(item);
  }
  return out;
}

function decodeStepRecord(v: unknown): StepRecord | null {
  if (!isRecord(v) || !isOneOf(STEP_STATUSES, v.status) || typeof v.note !== "string") return null;
  const runId = v.runId === null || typeof v.runId === "string" ? v.runId : undefined;
  const costUsd = v.costUsd === null || typeof v.costUsd === "number" ? v.costUsd : undefined;
  if (runId === undefined || costUsd === undefined) return null;
  return { status: v.status, note: v.note, runId, costUsd };
}

/** False when the value nests deeper than MAX_CHANGE_VALUE_DEPTH. Walks with an explicit stack, so a deep value cannot
 * overflow the walk itself. */
function withinDepth(v: unknown): boolean {
  const pending: [unknown, number][] = [[v, 1]];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [item, depth] = next;
    if (typeof item !== "object" || item === null) continue;
    if (depth > MAX_CHANGE_VALUE_DEPTH) return false;
    for (const child of Object.values(item)) pending.push([child, depth + 1]);
  }
  return true;
}

/** False when the value nests too deep, its JSON text is over MAX_CHANGE_VALUE_CHARS, or it cannot be made into JSON
 * text at all. A value that JSON drops (undefined) is not too big, so it passes as it was carried. */
export function changeValueFits(v: unknown): boolean {
  if (!withinDepth(v)) return false;
  try {
    const text = JSON.stringify(v);
    return text === undefined || text.length <= MAX_CHANGE_VALUE_CHARS;
  } catch {
    return false;
  }
}

/** before and after are carried as they were written: only the shape and the size of the change are checked here. */
function decodeChange(v: unknown): DataChange | null {
  if (!isRecord(v) || typeof v.step !== "number" || typeof v.key !== "string" || typeof v.at !== "string") return null;
  if (!changeValueFits(v.before) || !changeValueFits(v.after)) return null;
  const change: DataChange = { step: v.step, key: v.key, before: v.before, after: v.after, at: v.at };
  if (typeof v.revertedAt === "string") change.revertedAt = v.revertedAt;
  return change;
}

function decodeProblem(v: unknown): PlanProblem | null {
  if (!isRecord(v) || typeof v.step !== "number" || typeof v.reason !== "string") return null;
  return { step: v.step, reason: v.reason };
}

function numberOrUndefined(v: unknown): number | undefined {
  return typeof v === "number" ? v : undefined;
}

/** Decodes a record read back from disk, or returns null when it is not one.
 *
 * Preconditions: none; `v` may be any JSON value.
 * Postconditions: a fresh object with only the record's fields. Strict about what the view needs (strings, the status
 * enums, arrays, a plan that decodePlan accepts, a parseable startedAt); lenient about `before`, `after` and the
 * plan's values, which are carried as written. `limits` are clamped. A log keeps its newest MAX_LOG_LINES lines; more
 * than MAX_RECORD_CHANGES changes, or a change value over MAX_CHANGE_VALUE_CHARS, makes the record null.
 */
export function decodeRecord(v: unknown): ControllerRecord | null {
  if (!isRecord(v)) return null;
  if (typeof v.id !== "string" || typeof v.goal !== "string" || typeof v.projectRoot !== "string") return null;
  if (typeof v.summary !== "string" || typeof v.startedAt !== "string") return null;
  if (!Number.isFinite(Date.parse(v.startedAt))) return null;
  if (v.endedAt !== null && typeof v.endedAt !== "string") return null;
  if (!isOneOf(CONTROLLER_STATUSES, v.status) || typeof v.costUsd !== "number") return null;
  const plan = v.plan === null ? null : decodePlan(v.plan);
  if (plan === null && v.plan !== null) return null;
  const problems = decodeEach(v.problems, decodeProblem);
  const steps = decodeEach(v.steps, decodeStepRecord);
  const changes = Array.isArray(v.changes) && v.changes.length > MAX_RECORD_CHANGES ? null : decodeEach(v.changes, decodeChange);
  const log = decodeEach(v.log, (line) => (typeof line === "string" ? line : null));
  if (problems === null || steps === null || changes === null || log === null) return null;
  const rawLimits = isRecord(v.limits) ? v.limits : {};
  const limits = clampLimits({ minutes: numberOrUndefined(rawLimits.minutes), usd: numberOrUndefined(rawLimits.usd) });
  return {
    id: v.id,
    goal: v.goal,
    projectRoot: v.projectRoot,
    startedAt: v.startedAt,
    endedAt: v.endedAt,
    status: v.status,
    summary: v.summary,
    plan,
    problems,
    steps,
    changes,
    costUsd: v.costUsd,
    limits,
    // An older record may hold more lines than the view keeps: the newest MAX_LOG_LINES are what it shows.
    log: log.slice(-MAX_LOG_LINES),
  };
}

/** Only a planning or running record can still change: the rest are finished. */
export function isLiveStatus(s: ControllerStatus): boolean {
  return s === "planning" || s === "running";
}

export type RecordFs = Pick<FsApi, "list" | "read" | "write" | "create" | "remove">;

/** The path of a run's record. Refuses an id that could escape the runs folder. */
export function recordPath(id: string): string {
  if (!isSafeRunId(id)) throw new Error(`not a safe controller run id: ${id}`);
  return `${CONTROLLER_RUNS_DIR}/${id}.json`;
}

/** Writes the record, replacing any earlier copy. The first write of a run also drops the oldest records beyond
 * MAX_CONTROLLER_RECORDS. */
export async function writeRecord(fs: RecordFs, record: ControllerRecord): Promise<void> {
  await ensureDir(fs, CONTROLLER_RUNS_DIR);
  const path = recordPath(record.id);
  const created = await saveRecordFile(fs, path, JSON.stringify(record, null, 2) + "\n");
  if (!created) return;
  try {
    await pruneOldest(fs, path);
  } catch {
    // Best-effort: the record is already saved, and a failed prune (no trash on this host, say) must not fail the run.
  }
}

/** Saves the file; true when it did not exist before. The exclusive write is the existence check: a refusal with
 * "exists" means the file is there, so it is overwritten. */
async function saveRecordFile(fs: RecordFs, path: string, text: string): Promise<boolean> {
  try {
    await fs.write(path, text, { expected_hash: null });
    return true;
  } catch (e) {
    if (hostErrorCode(e) !== "exists") throw e;
  }
  await fs.write(path, text, { expected_hash: null, force: true });
  return false;
}

/** The record with this id, or null when there is none or the file does not decode. */
export async function readRecord(fs: RecordFs, id: string): Promise<ControllerRecord | null> {
  return readRecordFile(fs, id);
}

/** The newest `limit` records, newest first by startedAt. Only the newest files by last write are read: at most
 * `limit` of them, plus up to `limit` more to replace files that do not decode. A project without the folder lists
 * nothing. */
export async function listRecords(fs: RecordFs, limit = 50): Promise<ControllerRecord[]> {
  const newest = (await listRecordFiles(fs))
    .flatMap((file) => {
      const id = idOfFile(file.path);
      return id === null ? [] : [{ id, mtime_ms: file.mtime_ms }];
    })
    .sort((a, b) => b.mtime_ms - a.mtime_ms);
  const records: ControllerRecord[] = [];
  let reads = 0;
  for (const file of newest) {
    if (records.length >= limit || reads >= limit * 2) break;
    reads += 1;
    const record = await readRecordFile(fs, file.id).catch(() => null);
    if (record !== null) records.push(record);
  }
  records.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  return records;
}

/** The run id a listed file is named for, or null when its name is not `<id>.json` with an id that is safe. */
function idOfFile(path: string): string | null {
  const name = path.split("/").at(-1) ?? "";
  if (!name.endsWith(".json")) return null;
  const id = name.slice(0, -".json".length);
  return isSafeRunId(id) ? id : null;
}

/** The record stored under `id`. A file whose inner id is not `id` is not that run's record, so it is null. */
async function readRecordFile(fs: RecordFs, id: string): Promise<ControllerRecord | null> {
  let read;
  try {
    read = await fs.read(recordPath(id), RECORD_READ_BYTES);
  } catch (e) {
    if (isMissing(e)) return null;
    throw e;
  }
  if (read.status !== "ok" || read.text === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.text);
  } catch {
    return null;
  }
  const record = decodeRecord(parsed);
  return record !== null && record.id === id ? record : null;
}

/** Every record file in the runs folder, with its last-write time. A missing folder has none. */
async function listRecordFiles(fs: RecordFs): Promise<{ path: string; mtime_ms: number }[]> {
  const files: { path: string; mtime_ms: number }[] = [];
  let offset = 0;
  for (;;) {
    let page;
    try {
      page = await fs.list(CONTROLLER_RUNS_DIR, { offset });
    } catch (e) {
      if (isMissing(e)) return files;
      throw e;
    }
    for (const entry of page.entries) {
      if (entry.kind === "file" && entry.name.endsWith(".json")) {
        files.push({ path: `${CONTROLLER_RUNS_DIR}/${entry.name}`, mtime_ms: entry.mtime_ms });
      }
    }
    // A next_offset that does not advance would loop forever; treat it as the last page.
    if (page.next_offset === null || page.next_offset <= offset) return files;
    offset = page.next_offset;
  }
}

/** Trashes the oldest records by last write until the folder holds MAX_CONTROLLER_RECORDS. The record just written
 * is never the one dropped. */
async function pruneOldest(fs: RecordFs, keepPath: string): Promise<void> {
  const files = await listRecordFiles(fs);
  const excess = files.length - MAX_CONTROLLER_RECORDS;
  if (excess <= 0) return;
  const oldestFirst = files
    .filter((file) => file.path !== keepPath)
    .sort((a, b) => a.mtime_ms - b.mtime_ms);
  for (const file of oldestFirst.slice(0, excess)) {
    try {
      await fs.remove(file.path);
    } catch (e) {
      if (!isMissing(e)) throw e;
    }
  }
}
