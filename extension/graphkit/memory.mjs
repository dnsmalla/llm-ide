// Renders the `## Repository memory (Graphify)` section.
//
// Bridges a repo's generated + curated knowledge into the in-app agent's system
// prompt. The Mac app writes rich graph notes, doc notes, and fault/Q&A entries
// but only external CLIs (Claude/Cursor) read them — the llm-ide `/code-assist`
// agent ignored them. This module closes that loop.
//
// Everything lives under ONE container, `<repo>/system/` — see
// graphkit/paths.mjs for the layout and for why it moved out of the `/graphify`
// skill's `graphify-out/` tree. Each artifact has exactly one file:
//   • `system/graph/index.md` — the repo overview (owned by the code graph; it
//     used to be COPIED to a second `repo.md`, which is now gone).
//   • `system/memory/{graph-notes,doc-notes,chat-memory}.md`
//   • `system/repo.md`, `system/faults/`, `system/q&a/` — curated/archived.
//
// Safety rails:
// - Only reads from paths the user has already declared as indexed repos
//   (agentContext.indexedRepos) — no arbitrary path traversal.
// - Reads only a fixed allow-list of filenames inside `system/`.
// - Hard caps both per-file and total characters so memory growth can't
//   blow the prompt budget.
// - All I/O is best-effort: missing files / read errors collapse to a
//   silent skip, never throw.

import { readFileSync, statSync, readdirSync, openSync, readSync, closeSync } from 'node:fs';
import { join, isAbsolute, normalize, resolve } from 'node:path';
import { homedir } from 'node:os';
import { getDb } from '../kb/db.mjs';
import { filteredRepoAllowlist, repoRootGranted } from '../kb/projects.mjs';
import { config } from '../core/config.mjs';
import { parseChatMemoryFacts } from './memory-writer.mjs';
import { factStamp } from '../core/fact-key.mjs';
import { memoryLedgerFor, ledgerKey } from '../kb/memory-ledger.mjs';
import { termTokens } from '../core/text-tokens.mjs';
import { ensureOwnFolder } from './self-improvement-folder.mjs';
import { STALE_NOTE, staleFactChecker } from './memory-check.mjs';
import { chatMemoryReadPaths, memoryDir, legacyMemoryDir, legacySystemDir, legacySystemMemoryDir, systemDir, graphIndexFile, SYSTEM_DIR } from './paths.mjs';

// Expand a leading `~`/`~/` to the home directory. The Mac client sends
// home-relative repo paths (homeRelativePath → "~/Developer/foo"), but the
// reader and the allow-list both work in absolute terms — without this, every
// home-dir repo's memory was silently dropped at the isAbsolute() gate. The
// server is always local (clients only reach 127.0.0.1:3456), so the server's
// home equals the client's. Exported for testing.
export function expandTilde(p, home = homedir()) {
  if (typeof p !== 'string') return p;
  if (p === '~') return home;
  if (p.startsWith('~/')) return join(home, p.slice(2));
  return p;
}

const PER_FILE_CHARS = config.memory.perFileChars;
// chat-memory.md is READ at the writer's full file cap (chatStoreChars) rather
// than PER_FILE_CHARS — otherwise every curated fact past the first few KB was
// silently dropped before it could even be ranked, and a short read can slice
// the last bullet in half. What actually reaches the prompt is a much smaller,
// relevance-selected subset (CHAT_INJECT_CHARS below), so a large store costs
// disk, not tokens. The shared TOTAL_CHARS budget still bounds the whole block.
const CHAT_STORE_CHARS = config.memory.chatStoreChars;
const CHAT_INJECT_CHARS = config.memory.chatInjectChars;
const TOTAL_CHARS = config.memory.totalChars;
const MAX_FAULT_FILES = 8;
const MAX_QA_FILES = 8;
// Cap the number of repos whose memory we inline. The list comes from
// agentContext.indexedRepos but Graphify memory is heavy — surfacing
// more than two repos at once dilutes the signal and bloats the prompt.
const MAX_REPOS = config.memory.maxRepos;

// Relative-age phrase for a file mtime. Pure + exported for unit tests.
// Facts only: a future/non-finite delta (clock skew, bad input) clamps to
// "just now" rather than emitting a negative or NaN age.
export function relativeAge(mtimeMs, nowMs = Date.now()) {
  const delta = nowMs - mtimeMs;
  if (!Number.isFinite(delta) || delta < 60_000) return 'just now';
  const mins = Math.floor(delta / 60_000);
  if (mins < 60) return `~${mins} minute${mins === 1 ? '' : 's'} ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `~${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.floor(hours / 24);
  return `~${days} day${days === 1 ? '' : 's'} ago`;
}

// Newest mtime (epoch ms) across the given paths, or null if none stat.
// Best-effort: a missing/unstattable file is skipped, never throws.
function newestMtimeMs(paths) {
  let newest = null;
  for (const p of paths) {
    try {
      const ms = statSync(p).mtimeMs;
      if (newest === null || ms > newest) newest = ms;
    } catch { /* missing / unstattable — skip */ }
  }
  return newest;
}

// Strip a single trailing U+FFFD. The bounded fd read below decodes the first N
// bytes; if byte N lands inside a multibyte character, toString('utf8') appends
// one replacement char. Only the tail is affected, so drop exactly that.
// Exported for unit testing. An interior U+FFFD (genuinely in the content) is
// left alone.
export function trimReplacementTail(s) {
  return typeof s === 'string' && s.endsWith('�') ? s.slice(0, -1) : s;
}

export function safeRead(path, maxChars) {
  try {
    const st = statSync(path);
    if (!st.isFile()) return null;
    // Small file: read it whole and slice. Large file: read only the
    // first maxChars bytes via a bounded fd read rather than loading a
    // multi-MB memory file into RAM just to slice the head off it.
    if (st.size <= maxChars * 4) {
      return readFileSync(path, 'utf8').slice(0, maxChars);
    }
    const fd = openSync(path, 'r');
    try {
      const buf = Buffer.alloc(maxChars);
      const n = readSync(fd, buf, 0, maxChars, 0);
      // A multibyte char clipped at the byte boundary would otherwise leave a
      // U+FFFD glyph at the tail — strip it so no garbage reaches the prompt.
      return trimReplacementTail(buf.toString('utf8', 0, n));
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

// The NEWEST `max` markdown files in `dir`, still in chronological order.
// Fault reports and saved Q&A are written with an ISO-timestamp filename
// prefix, so a plain ascending sort puts the oldest first — taking the head
// would pin the agent to the first 8 faults a repo ever recorded and hide
// everything since. Take the tail instead.
// Markdown files across `dirs` (the project location first, then the pre-D1
// repo location as an N-1 fallback). A name present in both keeps the first.
function listMdFiles(dirs, max) {
  const byName = new Map();
  for (const dir of dirs) {
    try {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.isFile() && e.name.endsWith('.md') && !byName.has(e.name)) byName.set(e.name, join(dir, e.name));
      }
    } catch { /* missing dir: nothing to read */ }
  }
  return [...byName.keys()].sort().slice(-max).map((name) => byName.get(name));
}

// macOS APFS in its default mode is case-insensitive — '/Users/Alice'
// and '/Users/alice' point at the same directory. The allowlist set
// uses literal-string equality, so a user registered with one casing
// and indexedRepos sent with another would silently fail the gate
// and produce an empty memory section. Lowercase the lookup key on
// darwin (Linux/Windows servers stay case-sensitive — these would
// almost never serve a Mac client in any case, but stay strict).
function normalizeForCompare(p) {
  return process.platform === 'darwin' ? p.toLowerCase() : p;
}

// Tenancy + traversal gate, shared by the reader and the chat-memory writer
// (memory-writer.mjs). Given a client-supplied repo path and the user's
// allow-set, return the absolute, allow-listed repo root — or null if the path
// is relative, contains a `..` segment, or is not in the allow-list.
//
// This is the single security boundary for ALL filesystem access into a repo's
// generated-knowledge tree: anything that resolves a repo path to disk MUST go
// through here so a hostile/buggy client can't drive reads or writes outside
// the user's registered repos.
export function resolveAllowedRepoRoot(repoPath, allowedRoots) {
  if (typeof repoPath !== 'string' || !repoPath) return null;
  // The Mac client sends home-relative paths ("~/…"); expand to absolute.
  const expanded = expandTilde(repoPath);
  // Defense-in-depth: reject an unresolved parent-traversal segment. (resolve()
  // collapses it and the allow-list gates the result anyway, but fail fast.)
  if (expanded.split(/[/\\]/).includes('..')) return null;
  // Only honor absolute paths post-expansion. A still-relative path would be
  // ambiguous server-side.
  if (!isAbsolute(expanded)) return null;
  // Tenancy gate: the path must be in the user's registered repo allow-list.
  // resolve() is applied to both sides so `/foo/../bar` and `/bar` compare
  // equal. Pass through normalizeForCompare so APFS case-variants match.
  const root = resolve(normalize(expanded));
  if (!allowedRoots.has(normalizeForCompare(root))) return null;
  return root;
}

// A client-supplied workspace root is trusted for memory ONLY if it's a sane
// project root: absolute, no `..`, and not over-broad ('/' or $HOME). Same
// posture as repo-files.mjs — the user explicitly opened it, but reads/writes
// still stay rooted under it (resolveAllowedRepoRoot collapses `..`).
function isSafeWorkspaceRoot(p) {
  if (typeof p !== 'string' || !p) return false;
  const expanded = expandTilde(p);
  if (expanded.split(/[/\\]/).includes('..')) return false;
  if (!isAbsolute(expanded)) return false;
  const real = resolve(normalize(expanded));
  if (real === '/' || real === resolve(normalize(homedir()))) return false;
  if (real.split(/[/\\]/).filter(Boolean).length <= 1) return false;
  return true;
}

// Build the per-user allow-set, normalised the same way resolveAllowedRepoRoot
// normalises candidate paths, so the .has() comparison is symmetric. Includes
// the DB repo allow-list (trusted) plus the open workspace folder when given
// (client-supplied but validated by isSafeWorkspaceRoot) so project memory
// works for the folder the user has open even when it isn't formally indexed.
// A user with no registered repos and no workspace gets an empty set → every
// repo fails the gate. Returns null on a DB error with no usable workspace
// fallback, so callers can fail closed.
function hubRefusesRoot(userId, workspaceRoot) {
  if (!config.hub) return false;
  // Only a granted project (or a folder inside one): an unregistered folder on the hub host is no member's.
  try { return !repoRootGranted(getDb(), userId, workspaceRoot, { hub: true }); } catch { return true; } // fail closed
}

export function buildAllowedRoots(userId, workspaceRoot) {
  if (!userId) return null;
  const set = new Set();
  try {
    // R-034 #2: on a hub this drops another project's roots the caller has no grant on.
    for (const p of filteredRepoAllowlist(getDb(), userId)) {
      // Expand tilde defensively in case a legacy allow-list entry is home-relative.
      if (typeof p === 'string' && p) set.add(normalizeForCompare(resolve(normalize(expandTilde(p)))));
    }
  } catch {
    // DB hiccup — a valid workspace root can still seed the set; otherwise fail closed.
    if (!isSafeWorkspaceRoot(workspaceRoot)) return null;
  }
  // The client names workspaceRoot. On a hub it must pass the same project-grant rule as the allow-list entries
  // above, or a member could read, adopt into or delete another project's memory by naming its folder.
  if (isSafeWorkspaceRoot(workspaceRoot) && !hubRefusesRoot(userId, workspaceRoot)) {
    set.add(normalizeForCompare(resolve(normalize(expandTilde(workspaceRoot)))));
  }
  return set;
}

// Truncate `text` to at most `room` chars WITHOUT cutting a line mid-way, so a
// memory fact / bullet is never split mid-sentence. Slice to room, then back
// up to the last newline — but only if that boundary keeps a reasonable amount
// (>60% of room); otherwise the content is one long line and a hard cut is the
// best we can do. Pure + exported for unit tests.
const TRUNC_MARKER = '\n…(truncated)';
export function clipToBoundary(text, room) {
  if (text.length <= room) return text;
  // Reserve space for the marker so the RESULT (body + marker) is always
  // ≤ room — otherwise the appended marker pushed the output ~13 chars past
  // the caller's budget, so a block could overshoot its char cap.
  const bodyRoom = Math.max(0, room - TRUNC_MARKER.length);
  const head = text.slice(0, bodyRoom);
  const nl = head.lastIndexOf('\n');
  const body = nl > bodyRoom * 0.6 ? head.slice(0, nl) : head;
  return `${body.trimEnd()}${TRUNC_MARKER}`;
}

// Tiny stopword set so query tokens like "how"/"the"/"does" don't create
// spurious overlap with every fact. Not exhaustive — just the high-frequency
// English glue words that would otherwise dominate the score.
const STOPWORDS = new Set([
  'the', 'and', 'for', 'this', 'that', 'with', 'how', 'does', 'what', 'are',
  'you', 'can', 'why', 'when', 'where', 'which', 'was', 'were', 'has', 'have',
  'our', 'use', 'used', 'using', 'from', 'into', 'about', 'they', 'them',
]);

function queryTokens(userMessage) {
  if (typeof userMessage !== 'string') return new Set();
  return new Set(termTokens(userMessage).filter((t) => !STOPWORDS.has(t)));
}

// Rank chat-memory facts by relevance to the current question and greedily pack
// the ones that fit `room`, most-relevant first. Score = sum of IDF weights
// (log(1 + N/df)) of the distinct query tokens the fact contains — rare tokens
// dominate ubiquitous ones. Ties break toward the NEWER fact (facts arrive
// oldest->newest, so a higher index is newer). With no query tokens, this
// degrades to pure newest-first — which already fixes the old raw-clip that
// kept the OLDEST facts and dropped the newest. Pure + exported for unit
// tests. Returns a `- fact` bullet body (no header), or ''.
export function selectChatMemoryFacts(content, { userMessage = '', room = 0, ledger = null, isStale = null } = {}) {
  const facts = parseChatMemoryFacts(content);
  if (facts.length === 0 || room <= 0) return '';
  const ranked = rankFactsByRelevance(facts, { userMessage, ledger });
  // A fact whose cited files are all gone (memory-check.mjs) goes last and says so: it is still shown, because it
  // may be the only record of something, but it never crowds out a fact the code still supports.
  const stale = typeof isStale === 'function' ? new Set(ranked.filter((f) => isStale(f))) : new Set();
  const scored = [...ranked.filter((f) => !stale.has(f)), ...ranked.filter((f) => stale.has(f))];
  const chosen = [];
  let used = 0;
  for (const fact of scored) {
    const line = `- ${fact}${stale.has(fact) ? STALE_NOTE : ''}`;
    const cost = line.length + (chosen.length > 0 ? 1 : 0); // +1 for the joining newline
    if (used + cost > room) continue;   // skip; a later shorter fact may still fit
    chosen.push(line);
    used += cost;
  }
  // `chosen` is already in relevance order, so the agent sees the most
  // relevant facts first.
  return chosen.join('\n');
}

/**
 * Rank facts by relevance to `userMessage`, most relevant first. Pure.
 *
 * Lifted out of `selectChatMemoryFacts` so the memory EXTRACTOR can use the
 * same ranking: it shows the model a slice of what is already known, and a
 * blind `.slice(0, N)` there meant the facts most likely to be contradicted
 * by the current turn were the ones least likely to be shown. One ranker,
 * two callers — the alternative was a second scoring implementation that
 * would drift.
 */
export function rankFactsByRelevance(facts, opts = {}) {
  return scoreFactsByRelevance(facts, opts).map((e) => e.fact);
}

// Same ranking with each fact's score (0 = no query-token overlap), for a
// caller that needs to tell "relevant" from "merely next in line".
// `ledger` (kb/memory-ledger.mjs memoryLedgerFor, optional): among facts of
// EQUAL relevance, the one confirmed most recently wins — its last
// confirmation counts as recency even when the file's stamp is old (a
// restatement deliberately leaves the file alone) — then the one confirmed
// more often. Relevance always decides first.
export function scoreFactsByRelevance(facts, { userMessage = '', ledger = null } = {}) {
  if (!Array.isArray(facts) || facts.length === 0) return [];
  const q = queryTokens(userMessage);
  // IDF weighting: a query token carried by few facts is far more
  // discriminating than one carried by most ("pnpm" vs "uses"). With ~100
  // facts max this is a trivial in-process computation — no index needed.
  // This assumes maxFacts (config.memory.maxFacts, default 100, clamped to
  // [1, 2000]) stays in the low hundreds; O(facts × query_tokens) work runs
  // on every agent request, so if the 2000 ceiling is ever approached in
  // practice, revisit this approach (e.g. an actual index) rather than
  // assuming it's still "trivial."
  const factTokenSets = facts.map(
    (fact) => new Set(termTokens(fact)),
  );
  const idf = new Map();
  if (q.size > 0) {
    for (const t of q) {
      let df = 0;
      for (const toks of factTokenSets) if (toks.has(t)) df += 1;
      if (df > 0) idf.set(t, Math.log(1 + facts.length / df));
    }
  }
  const scored = facts.map((fact, i) => {
    let score = 0;
    if (q.size > 0) {
      const factToks = factTokenSets[i];
      for (const [t, w] of idf) if (factToks.has(t)) score += w;
    }
    // '' sorts below any real YYYY-MM-DD under localeCompare, which is how
    // an unstamped legacy fact ends up last among equally-relevant facts.
    const seen = ledger ? ledger.get(ledgerKey(fact)) : undefined;
    const stamp = factStamp(fact) || '';
    const confirmedDay = typeof seen?.lastConfirmedAt === 'string' ? seen.lastConfirmedAt.slice(0, 10) : '';
    return {
      fact, score, index: i,
      stamp: confirmedDay > stamp ? confirmedDay : stamp,
      confirmations: seen?.confirmations ?? 0,
    };
  });
  // Most relevant first; newer wins ties. Recency is the fact's own
  // `(t:YYYY-MM-DD)` stamp (graphkit/memory-writer.mjs), NOT its position in
  // the file. Position was the old proxy and it read an updated fact
  // backwards: an update keeps its slot on purpose (diff-friendly), so a fact
  // the model kept correcting or re-confirming held a LOW index and therefore
  // lost every tie — while the writer's overflow eviction, which drops from
  // the front, deleted it first. Both now key off the stamp.
  //
  // A fact stored before stamping existed has no stamp and sorts last among
  // equally-relevant facts: we genuinely do not know when it was learned, and
  // it earns a real date the next time it is added or corrected. That is
  // deliberately not backfilled — a fabricated date would rank stale facts as
  // fresh, which is the bug this replaces, pointing the other way.
  // Same-day (or same-missing) stamps fall back to position, preserving the
  // previous within-day ordering.
  scored.sort((a, b) => (b.score - a.score)
    || (a.stamp === b.stamp
      ? (b.confirmations - a.confirmations) || (b.index - a.index)
      : String(b.stamp).localeCompare(String(a.stamp))));
  return scored;
}

// `stableOnly` keeps just the files that change rarely — repo.md, the
// environment note, the graph overview — with no "(updated …)" age, for the v2
// per-session summary that is re-sent whenever its text changes (engine.mjs).
export function repoMemoryBlock(repo, budget, allowedRoots, stats, userMessage, { stableOnly = false, userId = null } = {}) {
  if (!repo) return null;
  const root = resolveAllowedRepoRoot(repo.path, allowedRoots);
  if (!root) return null;
  // Learned knowledge copied from another project waits in the inbox and never reaches a prompt unreviewed.
  if (!stableOnly) ensureOwnFolder(root);
  const memDir = memoryDir(root);
  const sysDir = systemDir(root);
  const repoName = repo.name || 'Repository';

  // Read a canonical memory file, falling back to its pre-consolidation location
  // for a repo the Mac app hasn't regenerated since the move. Read-only — see
  // paths.mjs; nothing writes to the legacy tree any more.
  // D1: `memDir` is the PROJECT's system/memory. The pre-D1 `<repo>/system/memory`
  // and the pre-consolidation `graphify-out/memory` are read-only fallbacks.
  const readMemoryFile = (name, maxChars) =>
    safeRead(join(memDir, name), maxChars)
    ?? safeRead(join(legacySystemMemoryDir(root), name), maxChars)
    ?? safeRead(join(legacyMemoryDir(root), name), maxChars);

  // Compute the block header up front so its length counts against `budget` —
  // otherwise the header + inter-part joins were unbudgeted and a block could
  // overshoot `budget` by ~header size. mtime is a cheap stat read; doing it
  // here (vs at the end) lets `used` reflect the real rendered size.
  // Freshness tracks the GENERATED artifacts only — the hand-authored
  // system/repo.md is edited on human timescales and would otherwise report a
  // repo whose graph is weeks stale as "updated just now".
  const mtime = newestMtimeMs([
    graphIndexFile(root),
    join(memDir, 'graph-notes.md'),
    join(memDir, 'doc-notes.md'),
    join(legacyMemoryDir(root), 'graph-notes.md'),
  ]);
  const ageClause = mtime != null && !stableOnly ? ` (updated ${relativeAge(mtime)})` : '';
  const header = `## ${repoName} — memory${ageClause}\n_(from \`${root}/${SYSTEM_DIR}/\`)_`;

  const parts = [];
  // Seed with the header + the `\n\n` that will join it to the first part, so
  // `used` tracks the ACTUAL rendered length, not just the part bodies.
  let used = header.length + 2;
  // `maxRoom` optionally caps how much of the remaining budget one file may
  // take, so a fat earlier file can't starve a reserved-floor file added later.
  const tryAdd = (label, body, maxRoom = Infinity) => {
    if (!body) return;
    const trimmed = body.trim();
    if (!trimmed) return;
    const room = Math.min(budget - used, maxRoom);
    if (room <= 200) return; // not worth a header for a tiny remainder
    // Clip the BODY to leave room for its `### label\n` prefix (label.length +
    // "### " + "\n" = label.length + 5), so the whole part fits within `room`.
    const clipped = clipToBoundary(trimmed, room - (label.length + 5));
    const part = `### ${label}\n${clipped}`;
    parts.push(part);
    // Actual rendered cost: the part plus the `\n\n` join before it (every part
    // after the first is preceded by a join).
    used += part.length + (parts.length > 1 ? 2 : 0);
    // Observability: record what actually reached the agent (file, injected
    // size, and whether it was truncated to fit the budget). Optional — only
    // populated when the caller passes a `stats` sink.
    if (Array.isArray(stats)) {
      stats.push({ repo: repoName, file: label, chars: clipped.length, truncated: clipped !== trimmed });
    }
  };

  // chat-memory.md is the LLM-CURATED half (conventions/decisions the assistant
  // learned) — the highest-signal, hardest-to-regenerate content. Select the
  // facts most relevant to THIS question and reserve a budget FLOOR for them so
  // a fat repo.md can't crowd them out (the old order added repo.md first with
  // the full budget, starving chat-memory within — and across — repos).
  // The typed ledger refines the ranking (re-confirmed facts first among
  // equals); a ledger failure must never cost the turn its memory.
  let ledger = null;
  if (!stableOnly && userId) {
    try { ledger = memoryLedgerFor(userId, root); } catch { ledger = null; }
  }
  const chatBody = stableOnly ? '' : selectChatMemoryFacts(
    // The same ordered list the viewer/writer reads (paths.mjs), so a moved memory file is never missed here.
    chatMemoryReadPaths(root).reduce((found, path) => found ?? safeRead(path, CHAT_STORE_CHARS), null),
    { userMessage, room: Math.min(budget, CHAT_INJECT_CHARS), ledger, isStale: stableOnly ? null : staleFactChecker(root) },
  );
  const chatFloor = Math.min(Math.floor(budget * 0.5), chatBody.length);

  // Order = priority: the memory budget is fixed, so add the highest-signal,
  // most token-efficient content FIRST.
  //
  // `system/repo.md` is HAND-AUTHORED project facts (stack, conventions,
  // gotchas) — the highest-signal memory there is, and the one thing no
  // generator can reproduce — so it leads. It shares the `budget - chatFloor`
  // cap with the generated overview so neither can starve the curated facts.
  tryAdd('system/repo.md', safeRead(join(sysDir, 'repo.md'), PER_FILE_CHARS)
    ?? safeRead(join(legacySystemDir(root), 'repo.md'), PER_FILE_CHARS), budget - chatFloor);
  // This machine's runtime facts (virtualenv, PATH additions, project files) —
  // written by the Mac app, so "how do I run the tests here?" is answered from
  // memory instead of rediscovered with tool calls. Small (well under 1k) and
  // high-signal, so it goes ahead of the bulk files that can fill the budget.
  tryAdd('environment.md', readMemoryFile('environment.md', PER_FILE_CHARS), budget - chatFloor);
  // The impact-ranked repo overview, read from the ONE file that owns it —
  // the code graph's own index.md. This used to be a second, byte-identical
  // `repo.md` copied into the memory dir on every generation; the copy is gone.
  tryAdd('graph/index.md', safeRead(graphIndexFile(root), PER_FILE_CHARS), budget - chatFloor);
  if (stableOnly) return parts.length ? `${header}\n\n${parts.join('\n\n')}` : null;
  // Auto-captured facts the Code Assistant learned in prior chats about this
  // project (written by memory-writer.mjs after each turn). Same dir, same
  // gate — recall is free because this reader already runs every request.
  tryAdd('chat-memory.md', chatBody);
  tryAdd('graph-notes.md', readMemoryFile('graph-notes.md', PER_FILE_CHARS));
  tryAdd('doc-notes.md', readMemoryFile('doc-notes.md', PER_FILE_CHARS));

  const faults = listMdFiles([join(sysDir, 'faults'), join(legacySystemDir(root), 'faults')], MAX_FAULT_FILES);
  if (faults.length > 0 && used < budget) {
    const faultBodies = faults
      .map((p) => safeRead(p, Math.floor(PER_FILE_CHARS / 2)))
      .filter(Boolean)
      .join('\n\n---\n\n');
    tryAdd(`faults/ (${faults.length})`, faultBodies);
  }

  const qa = listMdFiles([join(sysDir, 'q&a'), join(legacySystemDir(root), 'q&a')], MAX_QA_FILES);
  if (qa.length > 0 && used < budget) {
    const qaBodies = qa
      .map((p) => safeRead(p, Math.floor(PER_FILE_CHARS / 2)))
      .filter(Boolean)
      .join('\n\n---\n\n');
    tryAdd(`q&a/ (${qa.length})`, qaBodies);
  }

  if (parts.length === 0) {
    // Allow-gate passed but no readable memory: tell the agent explicitly
    // instead of contributing nothing. (The path/tenancy guards above still
    // return null and stay silent — this is NOT one of those cases.)
    return `## ${repoName} — memory\n_No code-graph memory generated for this repo yet._`;
  }
  // `header` was computed up front (and its length budgeted); reuse it.
  return `${header}\n\n${parts.join('\n\n')}`;
}

// `totalChars` (optional) lowers the overall budget for one call — the
// project_memory TOOL passes a smaller one than the always-on injection,
// because its result stays in the chat transcript for every later turn.
// The per-repo blocks fill by priority, so a smaller budget keeps the
// highest-signal parts (hand-authored repo facts, relevant chat facts).
/**
 * The chat facts most relevant to `userMessage` from the first project memory the user may read (indexed repos, then
 * the workspace folder), as `- fact` bullets within `room` characters; '' when there are none. The v2 engine sends
 * this once when a session starts, so curated facts reach the model without a tool call or a per-turn cost.
 */
export function sessionProjectFacts(agentContext, userId, userMessage = '', room = 2000) {
  if (!userId || room <= 0) return '';
  const wsRoot = agentContext?.workspaceRoot;
  const indexed = Array.isArray(agentContext?.indexedRepos) ? agentContext.indexedRepos : [];
  const candidates = [...indexed, ...(typeof wsRoot === 'string' && wsRoot ? [{ path: wsRoot }] : [])];
  const allowed = buildAllowedRoots(userId, wsRoot);
  if (!allowed || allowed.size === 0) return '';
  for (const c of candidates.slice(0, MAX_REPOS)) {
    const root = typeof c?.path === 'string' ? resolveAllowedRepoRoot(c.path, allowed) : null;
    if (!root) continue;
    ensureOwnFolder(root); // copied-in learned files wait in the inbox, never reach a prompt unreviewed
    const content = chatMemoryReadPaths(root).reduce((found, path) => found ?? safeRead(path, CHAT_STORE_CHARS), null);
    if (!content) continue;
    let ledger = null;
    try { ledger = memoryLedgerFor(userId, root); } catch { ledger = null; }
    const body = selectChatMemoryFacts(content, { userMessage, room, ledger, isStale: staleFactChecker(root) });
    if (body) return body;
  }
  return '';
}

export function renderGraphifyMemory(agentContext, userId, stats, userMessage = '', { totalChars = TOTAL_CHARS, stableOnly = false } = {}) {
  if (!userId) return '';   // no anonymous reads
  const indexed = Array.isArray(agentContext?.indexedRepos) ? agentContext.indexedRepos : [];
  const wsRoot = agentContext?.workspaceRoot;

  // Candidates: the indexed repos plus the open workspace folder, so a project
  // that isn't formally indexed still gets project memory. Workspace goes last
  // so an indexed repo wins when both resolve to memory.
  const rawCandidates = [...indexed];
  if (typeof wsRoot === 'string' && wsRoot) rawCandidates.push({ name: 'Workspace', path: wsRoot });
  if (rawCandidates.length === 0) return '';

  // Build the allow-set once (shared helper; see buildAllowedRoots). DB allow-
  // list plus the validated workspace root. Empty set / null → fail closed.
  const allowedRoots = buildAllowedRoots(userId, wsRoot);
  if (!allowedRoots || allowedRoots.size === 0) return '';

  // Dedup by resolved path so the workspace folder doesn't double-render when
  // it's also an indexed repo.
  const seen = new Set();
  const candidates = [];
  for (const c of rawCandidates) {
    if (!c?.path || typeof c.path !== 'string') continue;
    const key = normalizeForCompare(resolve(normalize(expandTilde(c.path))));
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(c);
    if (candidates.length >= MAX_REPOS) break;
  }
  const blocks = [];
  let totalUsed = 0;
  for (const repo of candidates) {
    const remaining = Math.min(TOTAL_CHARS, totalChars) - totalUsed;
    if (remaining <= 500) break;
    const block = repoMemoryBlock(repo, remaining, allowedRoots, stats, userMessage, { stableOnly, userId });
    if (block) {
      blocks.push(block);
      totalUsed += block.length;
    }
  }
  if (blocks.length === 0) return '';

  return ['# Repository memory (Graphify)', ...blocks].join('\n\n');
}
