/**
 * The `-c` pair that pins one https remote URL to itself in a git command: `url.<url>.insteadOf=<url>`.
 *
 * Git applies the LONGEST matching `insteadOf`. The whole URL is longer than any prefix rule in a user's ~/.gitconfig
 * (such as `url."git@github.com:".insteadOf = https://github.com/`), so the URL maps to itself and stays https. The
 * user's config is not touched.
 *
 * Pre: `originUrl` is the raw `remote.origin.url` read from the repository's config. Not `git remote get-url`, which
 * already applies `insteadOf` and would return the SSH form.
 * Post: `[]` for anything that is not a plain https URL (an SSH origin needs no pin; spaces or control characters
 * would not make a usable config value), else exactly `['-c', 'url.<url>.insteadOf=<url>']`.
 *
 * @param {unknown} originUrl Raw origin URL, any type (non-strings give `[]`).
 * @returns {string[]} Git argv pair to put before the subcommand, or an empty array.
 */
export function httpsPinArgs(originUrl) {
  if (typeof originUrl !== 'string' || !originUrl.startsWith('https://')) return [];
  if (/[\s\u0000-\u001f\u007f]/.test(originUrl)) return [];
  return ['-c', `url.${originUrl}.insteadOf=${originUrl}`];
}
