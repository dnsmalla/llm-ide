// Standing "always allow" approvals per (user, tool). Nothing writes this table any more: the chat's
// project-scoped permission rules replaced Always Allow, so only rows from older installs remain, and this
// module lists and revokes them (listAlwaysAllow / clearAlwaysAllow / clearAllAlwaysAllow).
import { getDb, requireUser, lazyPrepare } from './db.mjs';

// The revocation half. Until this existed, "Always Allow" was a ONE-WAY door:
// a user who granted it once (for bash, say) had no way to take it back from
// any surface — the grant outlived the chat, the project and the app restart,
// with no UI that even listed it. A standing permission the user cannot see or
// withdraw is the wrong default for a tool that can edit files and run shell
// commands, however sound the gate in front of it is.

export function listAlwaysAllow(userId) {
  requireUser(userId);
  const db = getDb();
  return lazyPrepare(
    db,
    'SELECT tool_name, created_at FROM tool_approvals WHERE user_id = ? ORDER BY created_at DESC, tool_name ASC',
  ).all(userId).map((r) => ({ toolName: r.tool_name, grantedAt: r.created_at }));
}

/** Revoke ONE tool's standing approval. Returns true when a row was removed. */
export function clearAlwaysAllow(userId, toolName) {
  requireUser(userId);
  const db = getDb();
  const info = lazyPrepare(db, 'DELETE FROM tool_approvals WHERE user_id = ? AND tool_name = ?')
    .run(userId, toolName);
  return info.changes > 0;
}

/** Revoke every standing approval for this user. Returns the number removed. */
export function clearAllAlwaysAllow(userId) {
  requireUser(userId);
  const db = getDb();
  return lazyPrepare(db, 'DELETE FROM tool_approvals WHERE user_id = ?').run(userId).changes;
}
