// The `plan.status` core task: refresh the user's dispatched outcomes through the same poller the
// /kb/outcomes/refresh route uses. It owns no polling logic and makes no model call.
import { refreshAllOutcomes as poller } from '../outcome-watcher.mjs';

export async function runPlanStatus({ userId, creds = {}, deps = {} }) {
  const refresh = deps.refreshAllOutcomes ?? poller;
  const summary = await refresh(userId, { creds });
  const count = Number.isInteger(summary?.pollCount) ? summary.pollCount : 0;
  const errored = Number.isInteger(summary?.pollErroredCount) ? summary.pollErroredCount : 0;
  const changed = Number.isInteger(summary?.changedCount) ? summary.changedCount : 0;
  // Every poll failing (bad token, provider down) is a failed run, not a green "refreshed".
  if (count > 0 && errored === count) {
    throw Object.assign(new Error(`Could not refresh any of ${count} outcome(s).`), { code: 'POLL_FAILED' });
  }
  const failedNote = errored ? `, ${errored} could not be checked` : '';
  return { ok: true, summary: `Refreshed ${count} outcome(s), ${changed} changed${failedNote}.`, output: JSON.stringify(summary), result: summary };
}
