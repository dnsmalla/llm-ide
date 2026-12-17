// Phase 7 — open a GitHub PR with the codegen artifact as commits.
// Workflow:
//
//   1. Verify the repo path is a git work-tree on the expected branch.
//   2. Create branch `llmide/auto/<task-id>` from current HEAD.
//   3. Stage + commit the artifact files (which the apply step already
//      wrote under .llmide-auto/<task>/).
//   4. Push the branch to the configured `origin`.
//   5. Open a PR via the GitHub REST API.
//
// We deliberately use the local `git` CLI rather than a JS git library
// so the user sees real commits using their own git config (signed
// commits, hooks, gpg, etc.).  Any git failure is surfaced verbatim.

import { execFile } from 'child_process';
import path from 'path';
import { redactSecrets } from '../core/redact-secrets.mjs';
import { SECRET_SHAPES } from '../core/secret-patterns.mjs';
import { fixedHostFetch } from '../server/fixed-host-fetch.mjs';
// Sanitize free-form text before splicing into the commit message / PR
// title/body.  Newlines are particularly dangerous: a multi-line value
// could inject fake commit trailers ("Co-authored-by:", "Signed-off-by:")
// or smuggle markdown that re-attributes the change.  sanitizeLine
// collapses all whitespace, strips C0 controls, and caps length — the
// same semantics the old local sanitizeSummary provided.
import { sanitizeLine as sanitizeSummary } from '../core/utils.mjs';
import { readOriginPin } from '../core/git-https-pin.mjs';
import { safeTaskDirName } from './codegen-apply.mjs';

function execGit(repoPath, args, env = {}) {
  return new Promise((resolve, reject) => {
    // Explicit allowlist — never spread process.env into a child process.
    // Spreading would leak ANTHROPIC_API_KEY, LLMIDE_JWT_SECRET,
    // LLMIDE_VAULT_KEY, and any other secrets present in the server's
    // environment to an arbitrary git subprocess.
    const safeEnv = {
      PATH:         process.env.PATH  || '',
      HOME:         process.env.HOME  || '',
      TMPDIR:       process.env.TMPDIR || '',
      LANG:         process.env.LANG  || '',
      // git needs XDG_CONFIG_HOME / GIT_CONFIG_GLOBAL on some systems.
      ...(process.env.XDG_CONFIG_HOME ? { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME } : {}),
      ...(process.env.GIT_CONFIG_GLOBAL ? { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL } : {}),
      // SSH / GPG helpers — users may sign commits or push via SSH agent.
      ...(process.env.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK } : {}),
      ...(process.env.GPG_TTY ? { GPG_TTY: process.env.GPG_TTY } : {}),
      // Caller can pass explicit overrides (e.g. GIT_AUTHOR_NAME for a
      // commit) — these are scoped and don't include server secrets.
      ...env,
    };
    // Drop any key the caller explicitly set to undefined/empty.
    for (const k of Object.keys(safeEnv)) {
      if (!safeEnv[k]) delete safeEnv[k];
    }
    execFile('git', args, {
      cwd: repoPath,
      timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024,
      env: safeEnv,
    }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(`git ${args.slice(0, 2).join(' ')}: ${(stderr || error.message).slice(0, 400)}`));
        return;
      }
      resolve({ stdout: stdout.toString().trim(), stderr: stderr.toString().trim() });
    });
  });
}

async function inferDefaultBranch(repoPath) {
  // Fall back to "main" if symbolic-ref isn't set up.
  try {
    const r = await execGit(repoPath, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
    return r.stdout.replace(/^origin\//, '') || 'main';
  } catch {
    return 'main';
  }
}

// Lightweight secret scanner for the staged diff. We only look at ADDED
// lines (diff lines starting with a single '+'); we return the NAME of the
// first rule that matched so the error message can be specific without ever
// echoing the secret value itself. This is a guardrail, not a vault — it is
// deliberately conservative (high-signal patterns) to avoid blocking on
// false positives, while still catching the obvious "an API key leaked into
// generated code" case.
// The shared credential-shape list (core/secret-patterns.mjs): ONE list also used by
// core/redact-secrets.mjs and guardrails/rules.mjs. `name` lets the block message say which rule matched
// without ever echoing the matched text.
const SECRET_RULES = SECRET_SHAPES;

export function scanForSecrets(diffText) {
  return scanForSecretsDetailed(diffText)?.rule ?? null;
}

/** True for a host a test fixture may plausibly use; a real host still blocks. */
function localOrExampleHost(host) {
  const h0 = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (h0 === '::1') return true;
  const h = h0.replace(/:\d+$/, '');
  return h === 'localhost' || h === '127.0.0.1' || h === 'example.com' || h === 'example.org' || h === 'example.net'
    || h.endsWith('.example.com') || h.endsWith('.example') || h.endsWith('.localhost') || h.endsWith('.invalid') || h.endsWith('.test');
}

/**
 * The first gated hit with file and line (never the text), or null. Lines are added diff lines; the line number
 * comes from the hunk header and advances for context and added lines, not for removals.
 */
export function scanForSecretsHits(diffText, cap = 20) {
  if (!diffText) return { hits: [], total: 0 };
  const hits = [];
  let total = 0;
  let file = null;
  let line = 0;
  let inHeader = false;
  for (const rawLine of diffText.split('\n')) {
    if (rawLine.startsWith('diff --git ')) { file = null; line = 0; inHeader = true; continue; }
    if (inHeader && rawLine.startsWith('+++ ')) { file = rawLine.slice(4).replace(/^b\//, '').split('\t')[0] || null; continue; }
    if (rawLine.startsWith('@@')) { inHeader = false; const m = /\+(\d+)/.exec(rawLine); line = m ? Number(m[1]) : 0; continue; }
    if (rawLine[0] === '-') continue;
    if (rawLine[0] === ' ' || rawLine[0] === '+') {
      if (rawLine[0] === '+') {
        const added = rawLine.slice(1);
        const creds = [...added.matchAll(/[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:[^\s@/]+@["']?(\[[^\]]+\]|[A-Za-z0-9.-]+)(?=[:/?#"'(),\s]|$)/gi)];
        const local = creds.length > 0 && creds.every((m) => localOrExampleHost(m[1]));
        for (const { name, re, gate } of SECRET_RULES) {
          if (gate === false) continue;
          if (name === 'URL with credentials' && local) continue;
          if (re.test(added)) { total += 1; if (hits.length < cap) hits.push({ rule: name, file, line }); break; }
        }
      }
      line += 1;
    }
  }
  return { hits, total };
}

export function scanForSecretsDetailed(diffText) {
  return scanForSecretsHits(diffText, 1).hits[0] ?? null;
}

function safeBranchName(taskId) {
  // GitHub branch names: avoid double slashes, ASCII whitespace, ~, ^, :,
  // ?, *, [, \.  Stay conservative.
  const slug = String(taskId || 'task')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'task';
  return `llmide/auto/${slug}`;
}

const GH_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
// Strict ref-name subset: no leading '-' (would parse as a git option),
// no '..', no '@{', no trailing '/' or '.lock'.
const BASE_BRANCH_RE = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/;

export function assertSafeGhRepo(ghRepo) {
  if (typeof ghRepo !== 'string' || !GH_REPO_RE.test(ghRepo)
      || ghRepo.split('/').some((seg) => seg === '.' || seg === '..')) {
    throw new Error('Invalid GitHub repo: expected "owner/name"');
  }
}

export async function assertSafeBaseBranch(repoPath, base) {
  if (typeof base !== 'string' || base.length === 0 || base.length > 200
      || !BASE_BRANCH_RE.test(base)
      || base.includes('..') || base.includes('//')
      || base.endsWith('/') || base.endsWith('.') || base.endsWith('.lock')) {
    throw new Error('Invalid base branch name');
  }
  try {
    await execGit(repoPath, ['check-ref-format', '--branch', base]);
  } catch {
    throw new Error('Invalid base branch name');
  }
}

/**
 * Opens a draft PR over the GitHub REST API: api.github.com only, no redirects (the token rides in
 * Authorization), reply capped at 1 MiB. Always a draft so the user reviews before merging.
 */
export async function createDraftPr({ ghRepo, ghToken, title, head, base, body }) {
  assertSafeGhRepo(ghRepo);
  const r = await fixedHostFetch(`https://api.github.com/repos/${ghRepo}/pulls`, {
    method: 'POST',
    headers: {
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'Authorization': `Bearer ${ghToken}`,
      'Content-Type': 'application/json',
      'User-Agent': 'llm-ide-extension',
    },
    body: JSON.stringify({ title, head, base, body, draft: true }),
    signal: AbortSignal.timeout(15_000),
  }, { hosts: ['api.github.com'], maxBytes: 1024 * 1024 });
  if (!r.ok) {
    // Redact before surfacing — GitHub 401/403 bodies can echo token fragments.
    const text = redactSecrets((await r.text())).slice(0, 400);
    throw new Error(`GitHub PR API ${r.status}: ${text}`);
  }
  return r.json();
}

/** Throws when `repoPath`'s origin is not `ghRepo` on github.com: the branch is pushed to origin while the PR opens on ghRepo. */
export async function assertOriginIsGithubRepo(repoPath, ghRepo) {
  // factory-ship imports this module, so it is loaded here, not at the top (a static import would be circular).
  const { originMatchesRepo } = await import('./factory-ship.mjs');
  if (!(await originMatchesRepo(repoPath, 'github', ghRepo))) {
    throw new Error(`The repository's origin is not ${ghRepo} on github.com, so the branch and the pull request would land in different places. Nothing was committed or pushed.`);
  }
}

export async function openPullRequest({
  repoPath, taskId, files = [], tests = [], summary, ghRepo, ghToken, baseBranch,
}) {
  if (!ghRepo || !ghToken) throw new Error('PR creation requires GitHub repo + token');
  if (!repoPath) throw new Error('repoPath required');
  if ((files.length + tests.length) === 0) throw new Error('No files to commit');
  assertSafeGhRepo(ghRepo);
  if (baseBranch !== undefined && baseBranch !== null && baseBranch !== '') {
    await assertSafeBaseBranch(repoPath, baseBranch);
  }

  // Defensive: make sure this is a git repo.  The status command exits
  // non-zero outside of one and the error bubbles up clearly.
  await execGit(repoPath, ['rev-parse', '--is-inside-work-tree']);
  await assertOriginIsGithubRepo(repoPath, ghRepo);
  // factory-ship imports this module, so it is loaded here, not at the top (a static import would be circular).
  const { neutraliseMentions } = await import('./factory-ship.mjs');

  const branch = safeBranchName(taskId);
  const base = baseBranch || await inferDefaultBranch(repoPath);
  await assertSafeBaseBranch(repoPath, base);

  // Refuse to clobber an existing branch with the same name — the user
  // can delete it locally and retry if they really want a fresh attempt.
  try {
    const exists = await execGit(repoPath, ['rev-parse', '--verify', `refs/heads/${branch}`]);
    if (exists.stdout) {
      // rev-parse succeeded → branch exists → block the operation.
      throw new Error(`Branch ${branch} already exists locally — delete or rename before retry.`);
    }
  } catch (err) {
    // rev-parse exits non-zero when the ref doesn't exist; that's what
    // we expect for a new branch.  Re-throw for everything else — in
    // particular re-throw the "already exists" error we just threw above,
    // and any hard git errors (repo corrupt, git not on PATH, etc.).
    if (!String(err.message).includes('unknown revision') &&
        !String(err.message).includes('Needed a single revision')) {
      throw err;
    }
  }

  // Refuse to create the branch if the working tree has uncommitted
  // changes that aren't in `.llmide-auto/`.  We only stage that
  // subdirectory, so any other dirty file would be left stranded on the
  // feature branch without being committed — surprising for the user.
  const statusResult = await execGit(repoPath, ['status', '--porcelain']);
  if (statusResult.stdout.trim()) {
    throw new Error(
      'Working tree has uncommitted changes — stash or commit them before opening a PR.\n' +
      `Dirty files:\n${statusResult.stdout.slice(0, 400)}`,
    );
  }

  // Run all git ops as a single transaction-style sequence so a failure
  // mid-flow leaves the repo on the new branch (recoverable) rather than
  // half-committed.
  await execGit(repoPath, ['checkout', '-b', branch, base]);

  // The apply step writes under `.llmide-auto/<task>/`; that's all
  // that should be staged.  We don't want to capture unrelated working-
  // tree changes the user may have lying around.
  // Same name as applyCodegen writes: `git add` of a `..` folder would stage the whole repository.
  const safeTask = safeTaskDirName(taskId);
  const stagePath = path.join('.llmide-auto', safeTask);
  await execGit(repoPath, ['add', '--', stagePath]);

  // Guardrail: the staged content is machine-generated from an LLM and is
  // about to be pushed to a remote we don't control. Scan the staged diff
  // for anything that looks like a credential BEFORE the push leaves the
  // box. Pushing a secret to a remote is effectively unrecoverable (it
  // lives in the remote's reflog/PR history even after a force-push), so we
  // fail closed and make the operator inspect rather than auto-publish.
  const stagedDiff = await execGit(repoPath, ['diff', '--cached', '--unified=0']);
  const secretHit = scanForSecrets(stagedDiff.stdout);
  if (secretHit) {
    // Leave the branch + staged changes in place for inspection; just
    // refuse to commit/push. Never echo the matched secret value back.
    throw new Error(
      `Refusing to push: staged changes appear to contain a secret (${secretHit}). ` +
      `Inspect the staged diff under ${stagePath} and remove the credential before retrying.`,
    );
  }

  const safeSummary60 = sanitizeSummary(summary, 60);
  const safeSummary80 = sanitizeSummary(summary, 80);
  const safeSummary200 = sanitizeSummary(summary, 200);
  const commitMsg = `auto: ${safeSummary60 || `apply ${safeTask}`}\n\nGenerated by LLM-IDE for task ${safeTask}.\nFiles: ${files.length} src + ${tests.length} test.`;
  // Unattended commit of machine-written files: the repository's own hooks must not run.
  await execGit(repoPath, ['-c', 'core.hooksPath=/dev/null', 'commit', '--no-verify', '-m', commitMsg]);

  // A repo the user added by path has no https pin of its own (see readOriginPin).
  const pin = await readOriginPin(repoPath, (cwd, args) => execGit(cwd, args).then((r) => ({ code: 0, stdout: r.stdout }), () => ({ code: 1, stdout: '' })));
  // Unattended push of machine-written files: the repository's own hooks must not run.
  await execGit(repoPath, ['-c', 'core.hooksPath=/dev/null', ...pin, 'push', '--no-verify', '-u', 'origin', branch]);

  // Open the PR via REST.
  const prBody = [
    `Generated by LLM-IDE for task \`${safeTask}\`.`,
    safeSummary200 ? `\n${safeSummary200}` : '',
    `\nFiles changed: ${files.length} source · ${tests.length} test.`,
    `\nReview the changes under \`.llmide-auto/${safeTask}/\` and decide whether to integrate them into the main tree.`,
  ].join('');
  const pr = await createDraftPr({
    // Model-written text: a mention must not notify the person or team it names.
    ghRepo, ghToken, title: neutraliseMentions(`auto: ${safeSummary80 || safeTask}`), head: branch, base, body: neutraliseMentions(prBody),
  });
  return {
    branch,
    base,
    pr: { url: pr.html_url, number: pr.number, state: pr.state, draft: pr.draft },
  };
}
