// Revert: puts the "before" values of a run's data changes back, newest change first. A change is undone only while the
// stored value is still the run's "after" value; a value a person set after the run is never overwritten.
import { hostErrorMessage } from "../../../kit/src/host-error.ts";
import { sameValue, type DataKey, type KeyEnv } from "./data-keys.ts";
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

/** Reverts each change of `record` that is still in place, and returns the record with those changes marked.
 *
 * Preconditions: `keys` is the allow-list the run was made with; `env` is the environment a run of this project gets.
 * Postconditions: never throws; `record` is not mutated. A reverted change carries `revertedAt` in the returned
 * record; `result.reverted` lists the reverted step numbers, newest first, and `result.skipped` names each change
 * left alone with the reason. A key's `normal` form is not applied: the recorded values are already stored forms.
 */
export async function revertChanges(
  record: ControllerRecord,
  keys: readonly DataKey[],
  env: KeyEnv,
  now: () => Date,
): Promise<{ record: ControllerRecord; result: RevertResult }> {
  const changes: DataChange[] = record.changes.map((change) => ({ ...change }));
  const result: RevertResult = { reverted: [], skipped: [] };
  for (let i = record.changes.length - 1; i >= 0; i -= 1) {
    const change = record.changes[i];
    const failure = await tryRevert(change, keys, env);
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
async function tryRevert(change: DataChange, keys: readonly DataKey[], env: KeyEnv): Promise<string | null> {
  try {
    return await revertOne(change, keys, env);
  } catch (error: unknown) {
    return hostErrorMessage(error) || FAILED;
  }
}

async function revertOne(change: DataChange, keys: readonly DataKey[], env: KeyEnv): Promise<string | null> {
  if (change.revertedAt !== undefined) return ALREADY_REVERTED;
  const key = keys.find((k) => k.id === change.key);
  if (key === undefined) return KEY_GONE;
  if (!sameValue(await key.read(env, change.after), change.after)) return CHANGED_SINCE;

  const clears = change.before === null || change.before === undefined;
  const remove = key.remove;
  if (clears) {
    if (remove === undefined) return CANNOT_CLEAR;
    await remove(env, change.after);
  } else {
    await key.write(env, change.before);
  }
  const expected = clears ? null : change.before;
  return sameValue(await key.read(env, change.after), expected) ? null : NOT_PUT_BACK;
}
