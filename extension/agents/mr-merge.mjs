// The Controller's one merge: read an MR/PR on github.com or gitlab.com, and merge it at the commit a person approved.
// Hosts are fixed (api.github.com, gitlab.com), the token comes from the vault in the route, and the provider's own
// wording never reaches the client (fixed text only, like server/issue-writer.mjs mapProviderFailure).
import { makePinnedFetch } from '../server/pinned-fetch.mjs';
import { mapProviderFailure, NAME } from '../server/issue-writer.mjs';
import { parseGitlabMrUrl } from './factory-status.mjs';

const API_BASE = Object.freeze({ github: 'https://api.github.com', gitlab: 'https://gitlab.com/api/v4' });
const GITHUB_PR_RE = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)(?:[/?#]|$)/;
const isDotSegment = (s) => s === '.' || s === '..';
const TIMEOUT_MS = 15_000;

/** The provider, repository path and number of a github.com PR or gitlab.com MR URL; null for anything else. */
export function parseMrUrl(url) {
  const text = String(url ?? '');
  const gh = GITHUB_PR_RE.exec(text);
  if (gh) {
    const number = Number(gh[2]);
    if (gh[1].split('/').some(isDotSegment) || !Number.isSafeInteger(number) || number < 1) return null;
    return { provider: 'github', repo: gh[1], number };
  }
  const gl = parseGitlabMrUrl(text);
  return gl ? { provider: 'gitlab', repo: gl.project, number: gl.iid } : null;
}

function headers(provider, token) {
  return provider === 'gitlab'
    ? { 'User-Agent': 'llm-ide-desktop', 'PRIVATE-TOKEN': token, 'Content-Type': 'application/json' }
    : { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'llm-ide-desktop', Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
}

function mrUrl({ provider, repo, number }) {
  return provider === 'gitlab'
    ? `${API_BASE.gitlab}/projects/${encodeURIComponent(repo)}/merge_requests/${number}`
    : `${API_BASE.github}/repos/${repo}/pulls/${number}`;
}

const unreachable = (provider) => ({ ok: false, status: 502, code: 'PROVIDER_UNREACHABLE', message: `${NAME[provider]} could not be reached. Check the connection and try again.` });

function refusal(provider, status) {
  const f = mapProviderFailure(provider, status, null);
  return { ok: false, status: f.status, code: f.code, message: f.message };
}

/**
 * The MR as the merge decision needs it: `{ ok: true, mr: { open, draft, head, title, source, target } }`, or
 * `{ ok: false, status, code, message }` with fixed text.
 */
export async function readMr({ provider, repo, number, token }) {
  let r;
  try {
    r = await makePinnedFetch()(mrUrl({ provider, repo, number }), { method: 'GET', headers: headers(provider, token), signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch { return unreachable(provider); }
  if (!r.ok) return refusal(provider, r.status);
  const d = await r.json().catch(() => null);
  if (!d || typeof d !== 'object') return refusal(provider, 502);
  if (provider === 'gitlab') {
    return { ok: true, mr: { open: d.state === 'opened', draft: d.draft === true || d.work_in_progress === true, head: String(d.sha ?? ''), title: String(d.title ?? ''), source: String(d.source_branch ?? ''), target: String(d.target_branch ?? '') } };
  }
  return { ok: true, mr: { open: d.state === 'open' && d.merged !== true, draft: d.draft === true, head: String(d.head?.sha ?? ''), title: String(d.title ?? ''), source: String(d.head?.ref ?? ''), target: String(d.base?.ref ?? '') } };
}

/**
 * Merges at exactly `sha` with the provider's default method. The body is `{ sha }` and nothing else: no branch deletion,
 * no merge-when-pipeline-succeeds. `{ ok: true }`, or `{ ok: false, status, code, message }` (HEAD_CHANGED when the
 * provider says the head moved, NOT_MERGEABLE when a required check, review or conflict blocks it).
 */
export async function mergeMr({ provider, repo, number, sha, token }) {
  let r;
  try {
    r = await makePinnedFetch()(`${mrUrl({ provider, repo, number })}/merge`, { method: 'PUT', headers: headers(provider, token), body: JSON.stringify({ sha }), signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch { return unreachable(provider); }
  if (r.ok) return { ok: true };
  if (r.status === 409) return { ok: false, status: 409, code: 'HEAD_CHANGED', message: 'The MR changed after you approved it; run the merge again.' };
  // GitLab answers 422 "Branch cannot be merged" when the merge itself fails (e.g. a conflict).
  if (r.status === 405 || r.status === 406 || (provider === 'gitlab' && r.status === 422)) return { ok: false, status: 409, code: 'NOT_MERGEABLE', message: 'The provider says this MR cannot be merged yet (a required check or review is missing, or it has conflicts).' };
  return refusal(provider, r.status);
}
