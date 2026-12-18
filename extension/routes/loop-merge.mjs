// POST /kb/loop/merge { url, sha, projectId? } — the Controller's merge (feature auto_tasks, like /kb/loop/ship). Desktop only
// (bus host proof): the vaulted provider token is used. The MR must be open and not a draft, its repository must already be
// on the caller's Issues board, and its head commit must equal `sha`, the commit a person approved on the Controller screen.
// { url, preview: true } reads the MR and merges nothing: it answers the facts the approval shows (open, draft, head, title,
// source, target), through the same gates.
// Only the Controller calls this (ui/screens/controller/tests/merge-only-controller.test.mjs). Audit rows carry the action,
// repo/number and outcome, never a token.
import * as kb from '../kb/db.mjs';
import { authorizeAction, projectScopeRefusal } from '../server/route-authority.mjs';
import { sendJSON, readBody, parseJSON } from '../core/utils.mjs';
import { verifyBusHostProof } from '../core/host-approval.mjs';
import { getSecret } from '../server/vault.mjs';
import { safeAudit, clientIp, fail } from '../server/route-http.mjs';
import { NAME, repoOnBoard } from '../server/issue-writer.mjs';
import { parseMrUrl, readMr, mergeMr } from '../agents/mr-merge.mjs';

const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/; // SHA-1 or SHA-256 repositories
const MAX_URL = 500;

/** POST /kb/loop/merge. false for anything else (the caller keeps dispatching). */
export async function handleLoopMergeRoutes(req, res, { userId } = {}) {
  if (!(req.method === 'POST' && String(req.url || '').split('?')[0] === '/kb/loop/merge')) return false;
  const audit = (outcome, resource, detail) => safeAudit(kb.getDb(), {
    userId, ip: clientIp(req), userAgent: String(req.headers?.['user-agent'] ?? '').slice(0, 200) || null,
    action: 'loop.merge', resource, outcome, detail,
  });
  if (!verifyBusHostProof(req)) {
    audit('denied', null, { code: 'HOST_PROOF_REQUIRED' });
    return fail(res, 403, 'HOST_PROOF_REQUIRED', 'This route is for the desktop app only');
  }
  let raw;
  try { raw = parseJSON(await readBody(req, 16 * 1024)); } catch { return fail(res, 400, 'VALIDATION_FAILED', 'Invalid JSON body'); }
  const projectId = typeof raw?.projectId === 'string' && raw.projectId ? raw.projectId : null;
  const scope = projectScopeRefusal(kb.getDb(), userId, projectId);
  if (scope) { sendJSON(res, scope.status, { error: { code: scope.code, message: scope.message } }); return true; }
  if (projectId) {
    const decision = authorizeAction(kb.getDb(), userId, 'external.write', { projectId, req });
    if (!decision.ok) { sendJSON(res, decision.status, { error: { code: decision.code, message: decision.message } }); return true; }
  }
  const target = typeof raw?.url === 'string' && raw.url.length <= MAX_URL ? parseMrUrl(raw.url) : null;
  if (!target) return fail(res, 400, 'VALIDATION_FAILED', 'url must be a github.com pull request or gitlab.com merge request URL');
  const preview = raw.preview === true;
  if (!preview && (typeof raw.sha !== 'string' || !SHA_RE.test(raw.sha))) return fail(res, 400, 'VALIDATION_FAILED', 'sha must be the head commit of the MR (40 or 64 lower-case hex characters)');
  const { provider, repo, number } = target;
  const resource = `${provider}:${repo}#${number}`;
  if (!repoOnBoard(userId, provider, repo)) {
    audit('denied', resource, { code: 'REPO_NOT_ALLOWED' });
    return fail(res, 403, 'REPO_NOT_ALLOWED', 'Only repositories on your Issues board can be merged into. Import this repository first.');
  }
  const token = getSecret(kb.getDb(), userId, `${provider}.token`);
  if (!token) return fail(res, 400, `${provider.toUpperCase()}_TOKEN_MISSING`, `Add a ${NAME[provider]} token in Settings → Built-in keys first.`);
  const refuse = (status, code, message) => { audit('failure', resource, { status, code }); return fail(res, status, code, message); };
  const read = await readMr({ provider, repo, number, token });
  if (!read.ok) return refuse(read.status, read.code, read.message);
  if (preview) {
    audit('success', resource, { preview: true });
    sendJSON(res, 200, read.mr);
    return true;
  }
  if (!read.mr.open) return refuse(400, 'NOT_OPEN', 'This MR is already closed or merged.');
  if (read.mr.draft) return refuse(400, 'DRAFT', 'This MR is still a draft. Review it, mark it ready for review, then run the merge again.');
  if (read.mr.head !== raw.sha) return refuse(409, 'HEAD_CHANGED', 'The MR changed after you approved it; run the merge again.');
  const merged = await mergeMr({ provider, repo, number, sha: raw.sha, token });
  if (!merged.ok) return refuse(merged.status, merged.code, merged.message);
  audit('success', resource, { status: 200 });
  sendJSON(res, 200, { merged: true });
  return true;
}
