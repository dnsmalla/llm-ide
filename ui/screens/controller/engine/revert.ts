// Revert: puts the "before" values of a run's data changes back, newest change first. A change is undone only while the
// stored value is still the run's "after" value; a value a person set after the run is never overwritten.
import { isRecord } from "../../../kit/src/decode.ts";
import { hostErrorMessage } from "../../../kit/src/host-error.ts";
import { sameValue, type DataKey, type KeyEnv, type KeyWorld } from "./data-keys.ts";
import type { ControllerRecord, DataChange } from "./record.ts";

export interface RevertResult {
  reverted: number[];
  skipped: { step: number; reason: string }[];
}

const ALREADY_REVERTED = "Already reverted.";
const KEY_GONE = "This key can no longer be set.";
const CHANGED_SINCE = "Changed since the run.";
const CANNOT_CLEAR = "There was nothing stored before, and this key cannot be cleared.";
const NOT_PUT_BACK = "The old value could not be put back.";
const FAILED = "The change could not be reverted.";
const NOT_ALLOWED = "The recorded value is not allowed: ";
const FIELDS_DIFFER = "the recorded values do not name the same fields.";
const CANNOT_CLEAR_REASON = "nothing was stored before, and this key cannot be cleared.";

/** The names of an object's fields whose value is not undefined, sorted. */
export function definedNames(o: Record<string, unknown>): string[] {
  return Object.keys(o).filter((k) => o[k] !== undefined).sort();
}

/** The rule every key without `revertRefusal` gets. Both values come from the run's file, so each part is checked.
 *
 * Postconditions: null when the write may go ahead, else the reason. A "before" of null is a removal: it is allowed
 * only when the key has `remove` and the value being removed passes `check`. Two objects must name the same fields;
 * `before` must pass `check`. A non-object pair is left to `check`, which every real key applies to its values.
 */
export function defaultRevertRefusal(
  key: DataKey,
  before: unknown,
  after: unknown,
  world: KeyWorld,
): string | null {
  if (before === null || before === undefined) {
    if (key.remove === undefined) return CANNOT_CLEAR_REASON;
    return key.check(after, world);
  }
  if (isRecord(before) !== isRecord(after)) return FIELDS_DIFFER;
  if (isRecord(before) && isRecord(after) && !sameNames(before, after)) return FIELDS_DIFFER;
  return key.check(before, world);
}

function sameNames(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const names = definedNames(a);
  const others = definedNames(b);
  return names.length === others.length && names.every((k, i) => k === others[i]);
}

/** Reverts each change of `record` that is still in place, and returns the record with those changes marked.
 *
 * Preconditions: `keys` is the allow-list the run was made with; `env` is the environment a run of this project gets;
 * `world` is the world a run of this project checks against.
 * Postconditions: never throws; `record` is not mutated. A reverted change carries `revertedAt` in the returned
 * record; `result.reverted` lists the reverted step numbers, newest first, and `result.skipped` names each change
 * left alone with the reason. A key's `normal` form is not applied: the recorded values are already stored forms.
 */
export async function revertChanges(
  record: ControllerRecord,
  keys: readonly DataKey[],
  env: KeyEnv,
  world: KeyWorld,
  now: () => Date,
): Promise<{ record: ControllerRecord; result: RevertResult }> {
  const changes: DataChange[] = record.changes.map((change) => ({ ...change }));
  const result: RevertResult = { reverted: [], skipped: [] };
  for (let i = record.changes.length - 1; i >= 0; i -= 1) {
    const change = record.changes[i];
    const failure = await tryRevert(change, keys, env, world);
    if (failure === null) {
      result.reverted.push(change.step);
      changes[i] = { ...change, revertedAt: now().toISOString() };
    } else {
      result.skipped.push({ step: change.step, reason: failure });
    }
  }
  return { record: { ...record, changes }, result };
}

/** The reason a change was left alone, or null when it was reverted. Never throws. */
async function tryRevert(change: DataChange, keys: readonly DataKey[], env: KeyEnv, world: KeyWorld): Promise<string | null> {
  try {
    return await revertOne(change, keys, env, world);
  } catch (error: unknown) {
    return hostErrorMessage(error) || FAILED;
  }
}

/** The reason a change is left alone, or null when it is reverted (also when a retry finds it already put back). */
async function revertOne(change: DataChange, keys: readonly DataKey[], env: KeyEnv, world: KeyWorld): Promise<string | null> {
  if (change.revertedAt !== undefined) return ALREADY_REVERTED;
  const key = keys.find((k) => k.id === change.key);
  if (key === undefined) return KEY_GONE;
  const same = (a: unknown, b: unknown) => sameValue(key.comparable?.(a) ?? a, key.comparable?.(b) ?? b);
  const current = await key.read(env, change.after);
  const clears = change.before === null || change.before === undefined;
  const back = clears ? null : change.before;
  // A retry: an earlier revert put the value back and its record was not saved. Nothing is written again.
  if (!same(current, change.after)) return same(current, back) ? null : CHANGED_SINCE;

  const refusal = key.revertRefusal !== undefined
    ? key.revertRefusal(change.before, change.after, world)
    : defaultRevertRefusal(key, change.before, change.after, world);
  if (refusal !== null) return NOT_ALLOWED + refusal;

  const remove = key.remove;
  if (clears) {
    if (remove === undefined) return CANNOT_CLEAR;
    await remove(env, change.after);
  } else {
    await key.write(env, change.before);
  }
  return same(await key.read(env, change.after), back) ? null : NOT_PUT_BACK;
}
