// Issue Generation (`issues.generate`): turn the accepted Plan Director task groups into hosted issues. Pure planning
// happens in agents/issue-plan.mjs; this module owns the native side effects:
// - reads the project's Plan Director master plan;
// - validates the issue plan before any provider call;
// - creates one issue per issue-sized group;
// - links multi-file children through the provider hierarchy;
// - records every filed group in the durable issue_source_links table.
//
// No model is called and no Loop agent receives a network path: the desktop/core runs this native task with the same
// vault token and board checks as Issues -> Create.
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import * as kb from '../../kb/db.mjs';
import { getSecret } from '../../server/vault.mjs';
import { findIssueLink, claimIssueLink, completeIssueLink, releaseIssueLink, recordMeetingPlanIssue } from '../../kb/issue-source-links.mjs';
import { buildIssuePlan, buildIssuePlanFromPlanTasks, renderIssuePlan, validateIssuePlan } from '../issue-plan.mjs';
import { annotateCodeEvidence } from '../issue-evidence.mjs';
import { createIssue, linkIssue, verifyIssueLink, updateIssue, repoOnBoard, parseIssueWrite, IDEM_TTL_MS, NAME } from '../issue-writer.mjs';
import { sha256Hex } from '../../core/values.mjs';

export const PLAN_PATH = 'llm-doc/loop/plan/PLAN.md';
export const MAX_CREATES_PER_RUN = 20;

const refused = (code, summary, extra = {}) => ({ ok: false, code, summary, created: 0, skipped: 0, deferred: 0, linked: 0, updated: 0, fallback: 0, issues: [], ...extra });

const DEFAULT_DEPS = Object.freeze({
  readPlan: (root) => readFile(path.join(root, PLAN_PATH), 'utf8'),
  readMeetingPlan: (userId, planId) => kb.getPlan(userId, planId),
  recordLegacyMeetingIssue: recordMeetingPlanIssue,
  readAreaTexts: async (root) => {
    const dir = path.join(root, 'llm-doc/loop/plan/areas');
    let names;
    try { names = await readdir(dir); } catch { return []; }
    const docs = [];
    for (const name of names.filter((n) => n.endsWith('.md')).sort()) {
      try { docs.push({ path: `llm-doc/loop/plan/areas/${name}`, text: await readFile(path.join(dir, name), 'utf8') }); } catch { /* one unreadable area must not hide the others */ }
    }
    return docs;
  },
  annotateEvidence: (plan, root) => annotateCodeEvidence(plan, root),
  writePlan: async (root, plan) => {
    const dir = path.join(root, 'llm-doc/loop/issues');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'ISSUE-PLAN.json'), `${JSON.stringify(plan, null, 2)}\n`, 'utf8');
    await writeFile(path.join(dir, 'ISSUE-PLAN.md'), renderIssuePlan(plan), 'utf8');
  },
  createIssue,
  linkIssue,
  updateIssue,
  verifyLink: verifyIssueLink,
  isOnBoard: repoOnBoard,
  getToken: (userId, provider) => getSecret(kb.getDb(), userId, `${provider}.token`),
  findLink: findIssueLink,
  claimLink: claimIssueLink,
  completeLink: completeIssueLink,
  releaseLink: releaseIssueLink,
});

function taskKeyFor(provider, repo, taskId, planPath = PLAN_PATH) {
  // A function task points at the issue that carries its acceptance checklist; the group row remains the
  // idempotency key for creation.
  return {
    provider, repo,
    sourceRef: `plan:${planPath}#task:${taskId}`,
    textHash: sha256Hex([planPath === PLAN_PATH ? 'plan-director-task' : 'meeting-plan-task', planPath, taskId].join('\0')),
  };
}

function keyFor(provider, repo, group, planPath = PLAN_PATH) {
  // The group id is the stable identity across plan edits. The source ref carries the plan path, so two plans in one
  // repository cannot collide. The second key field is a fixed fingerprint, not a content hash: editing a group's
  // wording must not silently create a second issue for the same group.
  return {
    provider, repo,
    sourceRef: `plan:${planPath}#${group.id}`,
    textHash: sha256Hex([planPath === PLAN_PATH ? 'plan-director-issue' : 'meeting-plan-issue', planPath, group.id].join('\0')),
  };
}

/**
 * Run one Issue Generation pass. `args` = { provider, repo }. Returns the counts and issue numbers; the caller never
 * gets a token, provider error text or issue body.
 */
export async function runIssuesGenerate({ userId, projectId = null, projectRoot = null, args = {}, signal, deps = {} }) {
  const d = { ...DEFAULT_DEPS, ...deps };
  const { provider, repo, mode = 'publish', source = 'plan-director', planId = null } = args;
  const preview = mode === 'preview';
  const probe = parseIssueWrite('create', { provider, repo, title: 'probe', idem: '0'.repeat(16) });
  if (probe.error) return refused('TASK_BAD_ARG', `provider or repo is not valid (${probe.error.details?.field ?? 'input'}).`);
  if (!projectId) return refused('PROJECT_REQUIRED', 'This task runs on a registered project.');
  if (!projectRoot) return refused('PROJECT_REQUIRED', 'The project folder is not available.');
  if (!preview && !(await d.isOnBoard(userId, provider, repo))) {
    return refused('REPO_NOT_ALLOWED', 'Only repositories on your Issues board can get new issues. Import this repository first.');
  }
  let planPath = PLAN_PATH;
  let plan;
  if (source === 'plan-tasks' || source === 'meeting-plan') {
    if (!planId) return refused('PLAN_REQUIRED', 'A meeting plan id is required for this issue source.');
    let meetingPlan;
    try { meetingPlan = await d.readMeetingPlan(userId, String(planId)); } catch { meetingPlan = null; }
    if (!meetingPlan) return refused('PLAN_NOT_FOUND', 'That meeting plan was not found.');
    if (projectId && meetingPlan.projectId && meetingPlan.projectId !== projectId) {
      return refused('PLAN_PROJECT_MISMATCH', 'That meeting plan belongs to another project.');
    }
    planPath = `meeting-plan:${meetingPlan.id}`;
    plan = buildIssuePlanFromPlanTasks({ plan: meetingPlan, tasks: meetingPlan.tasks, planPath, provider, repo });
    // Existing installs may have dispatched meeting tasks through the legacy path before the shared mapping existed.
    // Seed that mapping from meta.dispatched (only for the same provider/repository) so the first new-engine run
    // reuses the issue instead of filing a second one. A preview writes nothing.
    for (const task of preview ? [] : meetingPlan.tasks ?? []) {
      const dispatched = task.meta?.dispatched;
      if (!dispatched || dispatched.provider !== provider || !Number.isSafeInteger(dispatched.number) || dispatched.number <= 0) continue;
      const issueUrl = typeof dispatched.url === 'string' ? dispatched.url : '';
      if (!issueUrl || !issueUrl.includes(`/${repo}/`)) continue;
      try { await d.recordLegacyMeetingIssue(userId, provider, repo, meetingPlan.id, task.id, dispatched.number, issueUrl); } catch { /* best-effort migration */ }
    }
  } else {
    let text;
    try { text = await d.readPlan(projectRoot); } catch {
      return refused('PLAN_NOT_FOUND', `No Plan Director plan was found at ${PLAN_PATH}. Run Plan MGMT first.`);
    }
    const areaTexts = await d.readAreaTexts(projectRoot).catch(() => []);
    plan = buildIssuePlan({ planText: text, areaTexts, planPath: planPath, provider, repo });
  }
  await d.annotateEvidence(plan, projectRoot);
  const planFailures = validateIssuePlan(plan);
  if (planFailures.length) {
    return refused('ISSUE_PLAN_INVALID', `The issue plan has ${planFailures.length} problem(s): ${planFailures.slice(0, 3).join('; ')}`);
  }
  for (const g of plan.groups) {
    const checked = parseIssueWrite('create', { provider, repo, title: g.title, body: g.body, idem: '0'.repeat(16) });
    if (checked.error) return refused('ISSUE_PLAN_INVALID', `${g.id}: ${checked.error.message}`);
  }
  try { await d.writePlan(projectRoot, plan); } catch {
    return refused('PLAN_WRITE_FAILED', 'The issue plan could not be written to llm-doc/loop/issues/.');
  }
  if (preview) {
    return {
      ok: true, preview: true,
      summary: `Issue plan ready at llm-doc/loop/issues/ISSUE-PLAN.md; ${plan.summary.groups} group(s), ${plan.summary.openTasks} open task(s). No issues were filed.`,
      created: 0, skipped: 0, deferred: 0, linked: 0, verified: 0, issues: [],
    };
  }
  const token = await d.getToken(userId, provider);
  if (!token) return refused(`${provider.toUpperCase()}_TOKEN_MISSING`, `Add a ${NAME[provider]} token in Settings → Built-in keys first.`);

  let created = 0;
  let skipped = 0;
  let deferred = 0;
  let linked = 0;
  let updated = 0;
  let fallback = 0;
  let verified = 0;
  const issues = [];
  const numbers = new Map();
  const localRelations = new Set();
  let failure = null;
  const now = () => new Date();
  const staleBefore = () => new Date(now().getTime() - IDEM_TTL_MS).toISOString();

  const ordered = [...plan.groups].sort((a, b) => (a.parent ? 1 : 0) - (b.parent ? 1 : 0));
  for (const g of ordered) {
    if (signal?.aborted) { failure = { code: 'cancelled', message: 'The run was cancelled.' }; break; }
    const key = keyFor(provider, repo, g, planPath);
    const contentHash = sha256Hex([g.title, g.body].join('\0'));
    let number = null;
    const found = d.findLink(userId, key);
    if (found?.status === 'filed' && Number.isSafeInteger(found.issueNumber) && found.issueNumber > 0) {
      number = found.issueNumber;
      const legacyMeetingBody = (source === 'plan-tasks' || source === 'meeting-plan') && found.contentHash === null;
      if (found.contentHash !== contentHash && !legacyMeetingBody) {
        const up = await d.updateIssue({ provider, repo, number, title: g.title, body: g.body }, token);
        if (up.status !== 200) {
          failure = { code: up.body?.error?.code ?? 'UPDATE_FAILED', message: up.body?.error?.message ?? 'The issue could not be updated.' };
          break;
        }
        d.completeLink(userId, key, { issueNumber: number, issueUrl: found.issueUrl, contentHash });
        updated += 1;
      } else {
        skipped += 1;
      }
    } else if (found?.status === 'pending' && found.createdAt > staleBefore()) {
      skipped += 1;
      continue;
    } else {
      if (g.parent && !numbers.has(g.parent)) {
        // The parent was deferred or skipped above: never create an orphan child.
        deferred += 1;
        continue;
      }
      if (created >= MAX_CREATES_PER_RUN) { deferred += 1; continue; }
      const claim = d.claimLink(userId, key, { now: now().toISOString(), staleBefore: staleBefore(), contentHash });
      if (claim !== 'claimed') { skipped += 1; continue; }
      const idem = sha256Hex(['issues.generate.v1', provider, repo, planPath, g.dedupeKey].join('\0')).slice(0, 32);
      const res = await d.createIssue({ userId, provider, repo, title: g.title, body: g.body, idem, token });
      if (res.status !== 200) {
        d.releaseLink(userId, key);
        failure = { code: res.body?.error?.code ?? 'TASK_FAILED', message: res.body?.error?.message ?? 'The issue could not be created.' };
        break;
      }
      if (!Number.isSafeInteger(res.number) || res.number <= 0) {
        d.releaseLink(userId, key);
        failure = { code: 'PROVIDER_ERROR', message: 'The provider did not return an issue number.' };
        break;
      }
      d.completeLink(userId, key, { issueNumber: res.number, issueUrl: res.body?.url ?? null, contentHash });
      number = res.number;
      issues.push(number);
      if (res.body?.deduped) skipped += 1; else created += 1;
    }
    if (number === null) { failure = { code: 'MAPPING_MISSING', message: `${g.id} was already filed without an issue number.` }; break; }
    numbers.set(g.id, number);
    for (const t of g.tasks ?? []) {
      const tk = taskKeyFor(provider, repo, t.id, planPath);
      const taskLink = d.findLink(userId, tk);
      // A stale pending row (a crashed claim) is taken over too, or the task would never get its issue number.
      if (!taskLink || (taskLink.status === 'pending' && taskLink.createdAt <= staleBefore())) {
        const claimed = d.claimLink(userId, tk, { now: now().toISOString(), staleBefore: staleBefore() });
        if (claimed === 'claimed' || claimed === 'filed') d.completeLink(userId, tk, { issueNumber: number, issueUrl: null });
      }
    }
    if (g.parent) {
      const parentNumber = numbers.get(g.parent);
      if (!parentNumber) {
        failure = { code: 'PARENT_MISSING', message: `${g.id}: the parent issue is not filed.` };
        break;
      }
      const link = await d.linkIssue({ provider, repo, parentNumber, childNumber: number, token });
      if (link.status !== 200) {
        const code = link.body?.error?.code ?? 'LINK_FAILED';
        if (provider === 'gitlab' && code === 'PROVIDER_UNSUPPORTED') {
          // Old GitLab: keep the durable mapping and the Issues board hierarchy; do not pretend the provider linked it.
          localRelations.add(g.id);
          fallback += 1;
          continue;
        }
        failure = { code, message: link.body?.error?.message ?? 'The child issue could not be linked.' };
        break;
      }
      if (!link.body?.alreadyLinked) linked += 1;
    }
  }
  if (!failure) {
    for (const g of ordered.filter((x) => x.parent)) {
      if (localRelations.has(g.id)) continue;
      const parentNumber = numbers.get(g.parent);
      const childNumber = numbers.get(g.id);
      if (!parentNumber || !childNumber) continue;
      const check = await d.verifyLink({ provider, repo, parentNumber, childNumber, token });
      if (check.status !== 200) {
        failure = { code: check.body?.error?.code ?? 'VERIFY_FAILED', message: check.body?.error?.message ?? 'The parent/child relation could not be verified.' };
        break;
      }
      verified += 1;
    }
  }
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const evidenceWarning = plan.codeEvidence?.warnings?.length ? ` ${plan.codeEvidence.warnings.length} code-evidence warning(s).` : '';
  const summary = failure?.code === 'cancelled'
    ? `Cancelled after ${plural(created, 'issue')}.`
    : failure
      ? `Created ${plural(created, 'issue')} before a failure: ${failure.message}`
      : `Created ${plural(created, 'issue')}; updated ${updated}; skipped ${skipped} already filed; linked ${plural(linked, 'child issue')}; verified ${plural(verified, 'link')}; ${fallback ? `${fallback} kept only in the Issues board hierarchy; ` : ''}${deferred} left for the next run.${evidenceWarning}`;
  return {
    ok: !failure, summary, ...(failure ? { code: failure.code } : {}),
    created, updated, skipped, deferred, linked, verified, fallback, issues, codeEvidence: plan.codeEvidence, ...(preview ? { preview: true } : {}),
  };
}
