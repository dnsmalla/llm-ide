// The registry tasks the desktop's bus proof may run on an SSH server core (LLMIDE_SSH_SERVER=1). That core holds a
// STABLE approval key (desktop host_approval.rs `ssh_key`), so a proof that leaked could not be retired by a restart:
// the core itself refuses it for every route but POST /kb/tasks/<id>/run of these ids. The desktop sends it nowhere
// else either (ui/screens/shell/ssh-proof-tasks.ts); a drift test keeps the two lists equal.
export const SSH_PROOF_TASKS = new Set([
  'meeting.repo_status',
  'plan.status',
  'sources.update',
  'issues.from_notes',
  'issues.generate',
  'review.code',
  'review.conflicts',
  'review.doc',
]);

/** True for `POST /kb/tasks/<id>/run` of an allowed task. The id is compared decoded, as the tasks route decodes it. */
export function sshProofRouteAllowed(method, url) {
  if (method !== 'POST') return false;
  const m = /^\/kb\/tasks\/([^/?#]+)\/run(?:[?#]|$)/.exec(String(url || ''));
  if (!m) return false;
  try {
    return SSH_PROOF_TASKS.has(decodeURIComponent(m[1]));
  } catch {
    return false;
  }
}
