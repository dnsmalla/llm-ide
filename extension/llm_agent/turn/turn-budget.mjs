// A turn's or Loop step's USD budget (ADR 0026): the smallest of the per-model cap, the member's month and the
// project's month. SDK-free, so the Claude engine and the provider adapter's Loop step apply the same budget.
import { getDb } from '../../kb/db.mjs';
import { usdCapForModel, remainingMonthlyUsd } from '../../kb/usage.mjs';
import { remainingMonthlyUsdForProject } from '../../kb/project-usage.mjs';
import { AGENT_SDK_PROVIDER } from '../sdk/constants.mjs';

// A turn that was already allowed to start may reach the line while it runs (another chat spent the rest: R-012#3's
// known limit). A zero budget would stop it at once, so the resolved budget never goes below this floor: the first hop
// can finish; the route-entry clamp still refuses a new turn at or over the cap.
const TURN_BUDGET_FLOOR_USD = 0.01;

export function resolveMaxBudgetUsd(userId, model, {
  usdCap = usdCapForModel,
  remaining = remainingMonthlyUsd,
  remainingForProject = remainingMonthlyUsdForProject,
  provider = AGENT_SDK_PROVIDER,
  projectId = null,
} = {}) {
  // `provider` is the id the turn actually runs on: first-party Anthropic by
  // default, or an Anthropic-compatible `custom:<uuid>` (whose limits chain is
  // empty today, so usdCapForModel answers null and only the member month caps it).
  // `projectId` adds the project's remaining cap (R-034 #6): the turn may spend
  // only the smallest of the per-model cap, the member's month and the project's month.
  const db = getDb();
  const perQuery = usdCap(db, userId, provider, typeof model === 'string' && model ? model : null);
  const leftThisMonth = remaining(db, userId);
  const leftProject = projectId ? remainingForProject(db, userId, projectId) : null;
  if (perQuery == null && leftThisMonth == null && leftProject == null) return null; // no cap at all
  const bounded = Math.min(
    perQuery ?? Number.POSITIVE_INFINITY,
    leftThisMonth ?? Number.POSITIVE_INFINITY,
    leftProject ?? Number.POSITIVE_INFINITY,
  );
  return Math.max(TURN_BUDGET_FLOOR_USD, bounded);
}
