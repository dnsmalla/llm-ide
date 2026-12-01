/**
 * Pins one https origin to itself in a single git command, so a user's global SSH rewrite does not apply to it.
 *
 * Git applies the LONGEST matching `insteadOf` (fetch) or `pushInsteadOf` (push). The whole URL is longer than any
 * prefix rule in a user's ~/.gitconfig (such as `url."git@github.com:".insteadOf = https://github.com/`), so the URL
 * maps to itself and stays https. The user's config is not touched.
 *
 * Side effect, by design: the app-owned clone keeps https even for the user's own terminal git in that folder. The
 * Rust side writes the same two keys into the clone's own config (clone.rs / existing_clone.rs `pin_https_origin`).
 */

/**
 * The `-c` argv pairs that pin `originUrl` to itself: `insteadOf` and `pushInsteadOf`.
 *
 * Pre: `originUrl` is the raw `remote.origin.url` from the repository's config, not `git remote get-url`, which
 * already applies the rewrite and would return the SSH form.
 * Post: `[]` for anything that is not a plain https URL (an SSH origin needs no pin). A URL containing `=` is also
 * `[]`: git would split the `-c` entry at that `=`. Whitespace and control characters are refused as well. A URL with
 * userinfo (`@` in the authority, before the first `/`) is `[]` too: the `-c` argv is visible in `ps`, so a token in
 * the origin must never ride along there. Otherwise exactly four strings:
 * `-c url.<url>.insteadOf=<url> -c url.<url>.pushInsteadOf=<url>`.
 *
 * @param {unknown} originUrl Raw origin URL; a non-string gives `[]`.
 * @returns {string[]} Argv to put before the git subcommand, or an empty array.
 */
export function httpsPinArgs(originUrl) {
  if (typeof originUrl !== 'string' || !originUrl.startsWith('https://')) return [];
  if (/[\s=\u0000-\u001f\u007f]/.test(originUrl)) return [];
  if (originUrl.slice('https://'.length).split('/')[0].includes('@')) return [];
  return ['-c', `url.${originUrl}.insteadOf=${originUrl}`, '-c', `url.${originUrl}.pushInsteadOf=${originUrl}`];
}

/**
 * The pin argv for a repository's own origin, read from its raw config value.
 *
 * `runGit(cwd, args)` runs git and resolves to `{ code, stdout }`. Each call site passes its own runner (its
 * environment and timeout), so this module stays free of process and config imports. Any failure to read gives `[]`,
 * which runs the command unpinned, as before.
 *
 * @param {string} cwd Repository (or worktree) folder.
 * @param {(cwd: string, args: string[]) => Promise<{ code: number, stdout: string }>} runGit Git runner.
 * @returns {Promise<string[]>} The `-c` pairs from `httpsPinArgs`, or an empty array.
 */
export async function readOriginPin(cwd, runGit) {
  const r = await runGit(cwd, ['config', '--get', 'remote.origin.url']).catch(() => null);
  return r && r.code === 0 ? httpsPinArgs(String(r.stdout ?? '').trim()) : [];
}
