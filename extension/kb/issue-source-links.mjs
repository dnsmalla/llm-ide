// The durable source -> issue record (migration 0077): meeting actions, and the Issue Generation flow's plan groups
// and individual Plan Director task IDs. Every helper takes `userId` first, as the other kb helpers do.
// Timestamps are ISO strings written by the caller, so a pending claim's age compares as text.
import { getDb, requireUser } from './db.mjs';
import { sha256Hex } from '../core/values.mjs';

/** A pending claim older than this is abandoned; the legacy dispatcher and Issue Generation share it, so neither takes over a live claim. */
export const ISSUE_CLAIM_STALE_MS = 10 * 60_000;

const WHERE = 'user_id = ? AND provider = ? AND repo = ? AND source_ref = ? AND text_hash = ?';
const args = (userId, k) => [userId, k.provider, k.repo, k.sourceRef, k.textHash];

/** The row for this action: { status: 'pending' | 'filed', createdAt, issueNumber, issueUrl }, or null. */
export function findIssueLink(userId, k) {
  requireUser(userId);
  return getDb().prepare(
    `SELECT status, created_at AS createdAt, issue_number AS issueNumber, issue_url AS issueUrl, content_hash AS contentHash FROM issue_source_links WHERE ${WHERE}`,
  ).get(...args(userId, k)) ?? null;
}

/**
 * Takes the right to file the action now. 'claimed': a new pending row, or an old pending row this run now owns.
 * 'filed': already on the board. 'inflight': a pending row younger than `staleBefore`, another run's claim.
 */
export function claimIssueLink(userId, k, { now, staleBefore, contentHash = null }) {
  requireUser(userId);
  const db = getDb();
  const row = findIssueLink(userId, k);
  if (!row) {
    const r = db.prepare(
      "INSERT OR IGNORE INTO issue_source_links (user_id, provider, repo, source_ref, text_hash, status, content_hash, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)",
    ).run(...args(userId, k), contentHash, now);
    return r.changes ? 'claimed' : 'inflight';
  }
  if (row.status === 'filed') return 'filed';
  if (row.createdAt > staleBefore) return 'inflight';
  const r = db.prepare(`UPDATE issue_source_links SET created_at = ? WHERE ${WHERE} AND status = 'pending' AND created_at = ?`)
    .run(now, ...args(userId, k), row.createdAt);
  return r.changes ? 'claimed' : 'inflight';
}

/** The provider created the issue: the pending claim becomes the filed record. */
export function completeIssueLink(userId, k, { issueNumber = null, issueUrl = null, contentHash = null }) {
  requireUser(userId);
  getDb().prepare(`UPDATE issue_source_links SET status = 'filed', issue_number = ?, issue_url = ?, content_hash = COALESCE(?, content_hash) WHERE ${WHERE}`)
    .run(issueNumber, issueUrl, contentHash, ...args(userId, k));
}

/** The provider refused the create: the claim is dropped, so the next run files the action. */
export function releaseIssueLink(userId, k) {
  requireUser(userId);
  getDb().prepare(`DELETE FROM issue_source_links WHERE ${WHERE} AND status = 'pending'`).run(...args(userId, k));
}

/** Plan-group rows for a user's board, newest first; task rows are excluded. */
export function listPlanIssueLinks(userId, { provider, repo = null } = {}) {
  requireUser(userId);
  const rows = getDb().prepare(
    `SELECT provider, repo, source_ref AS sourceRef, issue_number AS issueNumber
       FROM issue_source_links
      WHERE user_id = ? AND status = 'filed' AND issue_number IS NOT NULL
        AND source_ref LIKE 'plan:%#issue:%'
        AND provider = ? AND (? IS NULL OR repo = ?)`,
  ).all(String(userId), String(provider), repo, repo);
  return rows;
}

/** Turn plan-group rows into parentNumber/children maps keyed by issue number. */
export function planHierarchy(userId, { provider, repo = null } = {}) {
  const rows = listPlanIssueLinks(userId, { provider, repo });
  const groups = new Map();
  for (const row of rows) {
    const at = row.sourceRef.lastIndexOf('#');
    if (at < 0) continue;
    groups.set(row.sourceRef, { repo: row.repo, issueNumber: row.issueNumber, groupId: row.sourceRef.slice(at + 1) });
  }
  const parentOf = new Map();
  const childrenOf = new Map();
  for (const [key, entry] of groups) {
    const at = key.lastIndexOf('#');
    if (at < 0) continue;
    const prefix = key.slice(0, at + 1);
    const m = /^issue:(A\d+)(?:\.|$)/.exec(entry.groupId);
    if (!m) continue;
    const parentKey = `${prefix}issue:${m[1]}`;
    if (entry.groupId === `issue:${m[1]}` || !groups.has(parentKey)) continue;
    const parent = groups.get(parentKey);
    if (!Number.isSafeInteger(parent.issueNumber) || !Number.isSafeInteger(entry.issueNumber)) continue;
    const parentKeyOfIssue = `${parent.repo}\0${parent.issueNumber}`;
    const childKey = `${entry.repo}\0${entry.issueNumber}`;
    parentOf.set(childKey, parent.issueNumber);
    const list = childrenOf.get(parentKeyOfIssue) ?? [];
    list.push(entry.issueNumber);
    childrenOf.set(parentKeyOfIssue, list);
  }
  return { parentOf, childrenOf };
}


/** Stable keys shared by the new issue engine and the legacy plan dispatcher for a meeting-plan task. */
export function meetingPlanIssueKeys(provider, repo, planId, taskId) {
  const planPath = `meeting-plan:${planId}`;
  const groupId = `issue:task:${encodeURIComponent(taskId)}`;
  return {
    planPath,
    groupId,
    task: {
      provider, repo,
      sourceRef: `plan:${planPath}#task:${taskId}`,
      textHash: sha256Hex(['meeting-plan-task', planPath, taskId].join('\0')),
    },
    group: {
      provider, repo,
      sourceRef: `plan:${planPath}#${groupId}`,
      textHash: sha256Hex(['meeting-plan-issue', planPath, groupId].join('\0')),
    },
  };
}

/** The issue already filed for a meeting-plan task, from either the new engine or the legacy dispatcher. */
export function findMeetingPlanIssue(userId, provider, repo, planId, taskId) {
  const keys = meetingPlanIssueKeys(provider, repo, planId, taskId);
  for (const key of [keys.group, keys.task]) {
    const row = findIssueLink(userId, key);
    if (row?.status === 'filed' && Number.isSafeInteger(row.issueNumber) && row.issueNumber > 0) {
      return { issueNumber: row.issueNumber, issueUrl: row.issueUrl ?? null };
    }
  }
  return null;
}

/** Claim the shared meeting-plan group before a legacy provider call; returns 'claimed' | 'filed' | 'inflight'. */
export function claimMeetingPlanGroup(userId, provider, repo, planId, taskId) {
  const key = meetingPlanIssueKeys(provider, repo, planId, taskId).group;
  return claimIssueLink(userId, key, {
    now: new Date().toISOString(),
    staleBefore: new Date(Date.now() - ISSUE_CLAIM_STALE_MS).toISOString(),
    contentHash: null,
  });
}

/** Release a legacy claim after a provider failure so either path can retry. */
export function releaseMeetingPlanGroup(userId, provider, repo, planId, taskId) {
  releaseIssueLink(userId, meetingPlanIssueKeys(provider, repo, planId, taskId).group);
}

/** Record a provider issue created by the legacy dispatcher so the shared engine cannot create it again. */
export function recordMeetingPlanIssue(userId, provider, repo, planId, taskId, issueNumber, issueUrl) {
  const keys = meetingPlanIssueKeys(provider, repo, planId, taskId);
  const now = new Date().toISOString();
  const staleBefore = new Date(Date.now() - ISSUE_CLAIM_STALE_MS).toISOString();
  for (const key of [keys.task, keys.group]) {
    const row = findIssueLink(userId, key);
    if (row?.status === 'filed') continue;
    if (!row) claimIssueLink(userId, key, { now, staleBefore, contentHash: null });
    else if (row.status === 'pending' && row.createdAt <= staleBefore) claimIssueLink(userId, key, { now, staleBefore, contentHash: null });
    completeIssueLink(userId, key, { issueNumber, issueUrl, contentHash: null });
  }
}
