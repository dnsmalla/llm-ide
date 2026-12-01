/**
 * Home-folder expansion for paths a user typed or a client sent, shared by every reader of `workspaceRoot`.
 */

import os from 'node:os';
import path from 'node:path';

/**
 * Expands a leading `~` or `~/` to the user's home folder; any other string is returned unchanged.
 *
 * Pre: `p` is a string. A `~user/...` form is not expanded, by design.
 * Post: the expanded path, or `p` itself.
 *
 * @param {string} p Path that may start with `~`.
 * @returns {string} The expanded path.
 */
export function expandHome(p) {
  return p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p;
}
