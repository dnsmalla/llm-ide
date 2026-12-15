// The registry tasks the desktop's bus proof may run on an SSH server core (bus-proof.ts): the agent meeting and the
// Auto Tasks whose runner is the core task route (core-route or agent) and that the registry offers in ssh mode. Every
// other desktop-class route stays closed over SSH; the core enforces the same list (extension/core/ssh-proof-tasks.mjs, a
// drift test keeps them equal). No imports: the Auto Tasks drift test
// (autotasks/tests/ssh-proof-tasks.test.mjs) reads it directly and fails when the registry's set changes.
//
// NOTE: issues.from_notes files issues into the linked tracker; the registry never schedules it, so it runs only when
// a person presses Run (owner decision 2026-12-09: Auto Tasks must work over SSH).
export const SSH_PROOF_TASKS: ReadonlySet<string> = new Set([
  "meeting.repo_status",
  "plan.status",
  "sources.update",
  "issues.from_notes",
  "issues.generate",
  "review.code",
  "review.conflicts",
  "review.doc",
]);
