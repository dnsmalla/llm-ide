// The read side of a confined agent: which Read / Glob / Grep calls stay inside a set of roots and away from secret
// files. The Loop agent (loop-agent.mjs) and the v2 chat engine (engine.mjs) share it, so it imports neither.
import path from 'node:path';
import { writePathGate } from '../tools/gates.mjs';
import { isDeniedPath } from '../tools/handlers/repo-files.mjs';

// Glob patterns are resolved against `path` (or cwd); an absolute or
// `..`-climbing pattern would reach past it.
export function patternEscapes(pattern) {
  if (typeof pattern !== 'string' || !pattern) return false;
  if (pattern.startsWith('/') || pattern.startsWith('~') || /^[A-Za-z]:[\\/]/.test(pattern)) return true;
  return pattern.split(/[/\\]/).includes('..');
}

// One level of `{a,b}` alternation — enough to see `*.{pem,key}`.
function expandBraces(token) {
  const m = /\{([^{}]*)\}/.exec(token);
  if (!m) return [token];
  return m[1].split(',').map((alt) => token.slice(0, m.index) + alt + token.slice(m.index + m[0].length));
}

/**
 * True when a Glob pattern / Grep `glob` names a secret path the Loop may
 * never read — the same denylist Read/Edit/Write apply (repo-files.mjs
 * isDeniedPath): `.env*`, `*.pem`/`.key`/…, `id_rsa`, `.ssh/`, `.git/`, ….
 * Negated tokens (`!…`) exclude files, so they never count.
 */
export function patternTargetsSecret(pattern) {
  if (typeof pattern !== 'string' || !pattern) return false;
  for (const token of pattern.split(/[\s,]+(?![^{]*\})/).filter(Boolean)) {
    if (token.startsWith('!')) continue;
    for (const alt of expandBraces(token)) {
      // Drop glob metacharacters so `.env*` reads as `.env`, `*.p[e]m` as `.pem`.
      const literal = alt.replace(/[*?[\]{}]/g, '');
      if (literal && isDeniedPath(path.join(path.sep, literal))) return true;
    }
  }
  return false;
}

// `[pP][eE][mM]` — ripgrep globs are case-sensitive, the denylist is not.
const anyCase = (s) => s.replace(/[a-z]/gi, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`);

/**
 * Negative globs Grep always carries in a Loop run, so a content search can
 * never print a secret file's lines (the denylist in rg --glob form). The CLI
 * splits Grep's `glob` on whitespace/commas into one `--glob` each, and a
 * later negation wins in ripgrep.
 */
export const LOOP_GREP_SECRET_EXCLUSIONS = Object.freeze([
  ...['.env', '.env.*', '.npmrc', '.netrc', '.pgpass', '.bash_history', '.zsh_history',
    'id_rsa', 'id_ed25519', 'id_dsa', '.git-credentials', '.pypirc', 'credentials.json',
    'credentials.toml', 'terraform.tfstate', 'terraform.tfstate.backup'].map((b) => `!**/${anyCase(b)}`),
  ...['.pem', '.key', '.p12', '.pfx', '.keystore', '.p8'].map((e) => `!**/*${anyCase(e)}`),
  ...['.git', '.ssh', '.aws', '.gnupg', '.docker', '.kube', '.azure', '.config/gh', '.config/glab-cli', '.config/gcloud', 'GitHub?CLI']
    .map((d) => `!**/${anyCase(d)}/**`),
  '!**/gh/hosts.yml', '!**/glab-cli/config.yml',
]);

/** Grep's input with the secret exclusions appended to its `glob` (space-separated, so no exclusion may hold a space). */
export function withSecretExclusions(input) {
  const own = typeof input?.glob === 'string' ? input.glob.trim() : '';
  return { ...(input || {}), glob: [own, ...LOOP_GREP_SECRET_EXCLUSIONS].filter(Boolean).join(' ') };
}

/**
 * Why a Read / Glob / Grep call may not run when reads are confined to `roots`, or null when it may. Read follows a
 * link only when it stays inside; Glob/Grep need an explicit search root inside and a pattern that neither climbs out
 * nor names a secret file. Other tools are not judged here (null).
 */
export function readToolRefusal(toolName, input, roots, where = 'the project folders') {
  const allowed = (Array.isArray(roots) ? roots : [roots]).filter(Boolean);
  const inside = (p) => writePathGate(p, allowed, { allowLeafLink: true }) !== 'blocked';
  if (toolName === 'Read') {
    return inside(input?.file_path) ? null : `Read refused: ${String(input?.file_path ?? '(no path)')} is outside ${where} (or is a protected secret path).`;
  }
  if (toolName !== 'Glob' && toolName !== 'Grep') return null;
  if (input?.path != null && input.path !== '' && !inside(input.path)) {
    return `${toolName} refused: ${String(input.path)} is outside ${where} (or is a protected secret path).`;
  }
  const pattern = toolName === 'Glob' ? input?.pattern : input?.glob;
  if (patternEscapes(pattern)) return `${toolName} refused: the pattern ${String(pattern)} reaches outside ${where}.`;
  if (patternTargetsSecret(pattern)) return `${toolName} refused: the pattern ${String(pattern)} targets a protected secret path.`;
  return null;
}

/** The entries readConfineHook made, so a caller listing a turn's plugin hooks can leave the app's own out. */
export const READ_CONFINE_HOOKS = new WeakSet();

/**
 * A PreToolUse hook entry that confines Read / Glob / Grep to `roots` (a Grep also gets the secret exclusions), for a
 * turn whose `allowedTools` auto-approves those tools. With no roots every read is refused: there is nothing to read.
 */
export function readConfineHook(roots) {
  const entry = {
    matcher: 'Read|Glob|Grep',
    hooks: [async (input) => {
      const reason = readToolRefusal(input?.tool_name, input?.tool_input, roots);
      if (reason) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
      if (input?.tool_name !== 'Grep') return {};
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: withSecretExclusions(input?.tool_input) } };
    }],
  };
  READ_CONFINE_HOOKS.add(entry);
  return entry;
}

/** `hooks` with the read confinement first in PreToolUse, so a refused read never reaches a later hook. */
export function withReadConfine(hooks = {}, roots) {
  return { ...hooks, PreToolUse: [readConfineHook(roots), ...(hooks.PreToolUse || [])] };
}
