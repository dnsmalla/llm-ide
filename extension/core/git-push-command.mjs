// Spots a `git push` anywhere in a shell command line, for the Settings → Repositories "Push" switch.
//
// Quoted strings count as one argument (`git -C "my repo" push` matches, `git commit -m "fix git push"`
// does not), except the script handed to a shell or eval (`bash -c "git push"`), which is checked too.
// shortcut: a git alias (`git -c alias.p=push p`), a variable (`$G push`), a script file that pushes,
// `gh pr create` / `glab mr create --push` and MCP git tools are not seen; the switch guards the agent,
// it is not a sandbox. Upgrade to a push-URL rewrite in the command's git config for a hard guarantee.
// The bare-flag branch excludes the options that take an argument, so each token parses one way (no exponential backtracking).
const GIT_PUSH_RE = /(?:^|[\s;&|()`/])git(?:\s+(?:-C|-c|--git-dir|--work-tree|--namespace|--exec-path)\s+\S+|\s+(?!(?:-C|-c|--git-dir|--work-tree|--namespace|--exec-path)(?=\s|$))-\S+)*\s+push(?:\s|$|[;&|)])/;
const QUOTED_RE = /"((?:[^"\\]|\\.)*)"|'([^']*)'/g;
// The text just before a quoted string that makes it a script: `sh -c`, `bash -lc`, `eval`.
const SCRIPT_LEAD_RE = /(?:(?:^|[\s;&|(/])(?:ba|z|da)?sh(?:\s+--?[a-z-]+)*\s+|(?:^|[\s;&|(])eval\s+)$/;

/** True when `command` runs `git push` (with any git global options before `push`). */
export function isGitPushCommand(command, depth = 0) {
  if (typeof command !== 'string' || depth > 3) return false;
  // `p""ush` is `push` to the shell.
  const text = command.replace(/""|''/g, '');
  if (!text.includes('push')) return false;
  const scripts = [];
  const flat = text.replace(QUOTED_RE, (whole, dq, sq, at) => {
    const inner = dq ?? sq;
    if (SCRIPT_LEAD_RE.test(text.slice(Math.max(0, at - 40), at))) scripts.push(inner);
    // A quoted bare word is that word to the shell (`git "push"`, `"git" push`); anything else is one argument.
    return /^[\w./-]+$/.test(inner) ? inner : 'Q';
  });
  return GIT_PUSH_RE.test(flat) || scripts.some((s) => isGitPushCommand(s, depth + 1));
}

/** The refusal shown when a push is attempted while Push is off; null when it is allowed. */
export function pushOffMessage(off, provider = null) {
  const hit = provider ? off.filter((p) => p === provider) : off;
  if (!hit.length) return null;
  const names = hit.map((p) => (p === 'github' ? 'GitHub' : 'GitLab')).join(' and ');
  return `Push is turned off for ${names} in Settings → Repositories, so this push was refused.`;
}
