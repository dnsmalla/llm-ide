// Writes (and edits) the Code Assistant's auto-captured project memory:
// `<repo>/system/memory/chat-memory.md` (see graphkit/paths.mjs for the full
// layout). This is the WRITE half of the repo-memory loop — memory.mjs reads
// chat-memory.md back into the agent prompt every request, so anything persisted
// here is recalled next turn for free.
//
// Project memory is durable and NEVER auto-deleted by a chat session's
// lifecycle — only the viewer's explicit per-fact edit/delete touches it.
// Session-scoped memory that IS deleted when its session ends lives in a
// separate store (kb/session-memory.mjs, a real DB table) — see
// llm_agent/memory/memory-persist.mjs, which populates both from the same
// extraction pass. (Before this, project memory carried a session-attribution
// sidecar used to prune it on session delete — removed: that contradicted
// project memory being edit-only, and duplicated what the DB table now does.)
//
// Security: callers MUST pass a `root` already resolved through
// resolveAllowedRepoRoot (memory.mjs) — this module does no path gating itself.
// All disk I/O is best-effort: a read/write error collapses to a safe value
// (empty list / no-op), never throws into the caller.

import { readFileSync, mkdirSync, renameSync, unlinkSync, existsSync } from 'node:fs';
import { config } from '../core/config.mjs';
import { writeFileAtomic } from '../core/atomic-write.mjs';
import {
  chatMemoryFile, chatMemoryReadPaths, legacyChatMemoryFile, previousChatMemoryFile, selfImprovementDir,
} from './paths.mjs';
import { ensureOwnFolder, noteAppWrite } from './self-improvement-folder.mjs';

// How many facts the store may hold. The reader ranks these against the current
// question and inlines only the most relevant, so this is a disk budget, not a
// per-prompt one.
const MAX_FACTS = config.memory.maxFacts;
// Same value as the reader's chat-memory READ cap (config.memory.chatStoreChars)
// — one source of truth, so the reader can never slice a bullet the writer
// stored. What the reader INJECTS into a prompt is a smaller, relevance-ranked
// subset (config.memory.chatInjectChars), which is what lets this store be big.
const MAX_FILE_CHARS = config.memory.chatStoreChars;
const MAX_FACT_CHARS = 280; // one durable fact, not a paragraph

const HEADER = [
  '# Chat memory',
  '_Auto-captured by the Code Assistant from prior chats about this project._',
  '_Recalled automatically next session. View or clear these in the app._',
  '',
].join('\n');

// The canonical file — see graphkit/paths.mjs. The only path ever WRITTEN.
function memFilePath(root) {
  return chatMemoryFile(root);
}

// `factKey` / `factIndex` moved to core/fact-key.mjs so kb/ (L1) can share the
// same fact identity without importing graphkit (L3). Re-exported here because
// this module and the graphkit barrel are their established import path.
// Imported, not just re-exported: this module calls both internally, and a
// bare `export … from` would not bind them in local scope.
import {
  factKey, factIndex, stripFactStamp, factStamp,
} from '../core/fact-key.mjs';

// Local date, not UTC: the stamp is read by a human in the memory viewer, and
// "learned yesterday" should mean the user's yesterday. Matches the deliberate
// datetime('now','localtime') choice in the usage tables.
function todayStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const withStamp = (fact, stamp) => `${stripFactStamp(fact).trimEnd()} (t:${stamp})`;
export { factKey, factIndex };

// Pull the `- ` bullet lines out of the markdown body. Pure + exported so the
// viewer endpoint and tests can parse a file's content without disk I/O.
export function parseChatMemoryFacts(content) {
  if (typeof content !== 'string' || !content) return [];
  const out = [];
  const seen = new Set();
  for (const raw of content.split('\n')) {
    const m = /^\s*-\s+(.*\S)\s*$/.exec(raw);
    if (!m) continue;
    const fact = m[1].trim();
    if (!fact) continue;
    const key = factIndex(fact);
    if (seen.has(key)) continue; // a file edited by hand may have dupes
    seen.add(key);
    out.push(fact);
  }
  return out;
}

// Oldest→newest ranking shared by BOTH overflow evictors below (fact count
// and char budget): an unstamped fact is treated as the OLDEST kind there is
// — we genuinely don't know when it was learned — then ascending stamp date,
// then ascending original position as the tie-break for a same-day (or
// same-missing) group. That last rule matches selectChatMemoryFacts' own
// tie-break convention (graphkit/memory.mjs: `b.index - a.index`, "higher
// position is newer"), so both readers agree on direction. Returns original
// indices into `list`, oldest first — NOT a re-sort of `list` itself, so
// callers can filter the original array and keep survivors in file order.
function rankOldestFirst(list) {
  return list
    .map((f, i) => ({ i, stamp: factStamp(f) }))
    .sort((a, b) => {
      if (a.stamp === b.stamp) return a.i - b.i;
      if (a.stamp === null) return -1;
      if (b.stamp === null) return 1;
      return a.stamp < b.stamp ? -1 : 1;
    })
    .map((x) => x.i);
}

// Cap a stored line to `maxChars` WITHOUT ever slicing into its trailing
// `(t:YYYY-MM-DD)` stamp (15 chars). A fact whose TEXT+stamp length landed in
// [maxChars-14, maxChars-1] used to have the stamp cut mid-string by a blind
// `.slice(0, maxChars)` — e.g. "...(t:2026-09-0" with no closing paren, which
// stripFactStamp's regex can't match, so the garbage tail glued itself onto
// the fact text permanently and stayed visible to both the model and the
// memory viewer. Strip whatever stamp is present, cap the TEXT, then
// re-append the stamp — the stamp itself can never be a truncation casualty.
function capFactPreservingStamp(raw, maxChars) {
  const s = String(raw).trim();
  const stamp = factStamp(s);
  if (stamp === null) return s.slice(0, maxChars);
  const suffix = ` (t:${stamp})`;
  const textRoom = Math.max(0, maxChars - suffix.length);
  return `${stripFactStamp(s).slice(0, textRoom)}${suffix}`;
}

// Render a complete chat-memory.md from a fact list (header + bullets), with
// caps applied: when over MAX_FACTS or MAX_FILE_CHARS, the OLDEST facts by
// their own `(t:YYYY-MM-DD)` stamp are dropped first (undated facts count as
// oldest) — never by array position, since an in-place UPDATE deliberately
// keeps a fact's slot (see appendChatMemory). Survivors keep their original
// file order (diff-friendly). Pure + exported.
export function renderChatMemoryFile(facts) {
  let list = (Array.isArray(facts) ? facts : [])
    .map((f) => capFactPreservingStamp(f, MAX_FACT_CHARS))
    .filter(Boolean);
  // Dedup (keep first occurrence) then keep the NEWEST MAX_FACTS.
  const seen = new Set();
  list = list.filter((f) => {
    const k = factIndex(f);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  // Overflow eviction #1 (fact count). This used to be `list.slice(list.length
  // - MAX_FACTS)` — a pure position-FIFO trim. Commit 919f4595 claimed "both
  // readers" of position-as-recency were fixed; this one was not — a fact
  // re-confirmed today but still sitting near index 0 (updates preserve slot)
  // was still the first one evicted once the store passed config.memory.max
  // Facts. Rank by stamp instead and keep the newest MAX_FACTS.
  if (list.length > MAX_FACTS) {
    const oldestFirst = rankOldestFirst(list);
    const keep = new Set(oldestFirst.slice(oldestFirst.length - MAX_FACTS));
    list = list.filter((_, i) => keep.has(i)); // filtering the ORIGINAL array preserves file order
  }
  // Overflow eviction #2 (char budget). Same recency rule as #1, so the two
  // caps can never disagree about which facts are "old" — walked oldest to
  // newest and accumulated from the newest end in one pass (no O(n^2)
  // re-join per dropped fact); only the metric driving the walk changed, from
  // array position to recency rank.
  const budget = MAX_FILE_CHARS - HEADER.length;
  const oldestFirst = rankOldestFirst(list);
  let keepCount = 0;
  if (list.length > 0) {
    keepCount = 1;
    let total = list[oldestFirst[oldestFirst.length - 1]].length + 2;
    for (let i = oldestFirst.length - 2; i >= 0; i--) {
      const added = list[oldestFirst[i]].length + 2 + 1; // "- " prefix + joining newline
      if (total + added > budget) break;
      total += added;
      keepCount++;
    }
  }
  const keep = new Set(oldestFirst.slice(oldestFirst.length - keepCount));
  list = list.filter((_, i) => keep.has(i)); // filtering the ORIGINAL array preserves file order
  const body = list.map((f) => `- ${f}`).join('\n');
  return list.length ? `${HEADER}${body}\n` : '';
}

// Read the current fact list for a repo. Best-effort → [] on any error.
//
// Reads the first file that exists in `chatMemoryReadPaths` (the same list the prompt reader uses). Found at an
// older location, the facts are migrated at once: written to the canonical self-improvement/memory.md, read back,
// and only then is the old file retired (see writeChatMemoryFacts). A failed migration still returns the facts.
export function readChatMemoryFacts(root) {
  ensureOwnFolder(root); // a folder copied from another project goes to the inbox before it is read
  for (const path of chatMemoryReadPaths(root)) {
    let text;
    try { text = readFileSync(path, 'utf8'); } catch { continue; }
    const facts = parseChatMemoryFacts(text);
    if (path !== memFilePath(root) && facts.length > 0) writeChatMemoryFacts(root, facts);
    return facts;
  }
  return [];
}

// What the store holds right now, read without migrating: the first readable file of `chatMemoryReadPaths`.
function storedFacts(root) {
  for (const path of chatMemoryReadPaths(root)) {
    try { return parseChatMemoryFacts(readFileSync(path, 'utf8')); } catch { /* try the next location */ }
  }
  return [];
}

// Overwrite the file with exactly `facts` (after caps/dedup). Returns `{ ok, facts }`, where `facts` is what the store
// holds afterwards: on a failed write (read-only folder, full disk) that is what was there BEFORE, with `ok: false`,
// so no caller can report a save, a delete or a clear that did not reach the disk. Never throws.
export function saveChatMemoryFacts(root, facts) {
  const content = renderChatMemoryFile(facts);
  const target = memFilePath(root);
  try {
    mkdirSync(selfImprovementDir(root), { recursive: true });
    ensureOwnFolder(root);
    noteAppWrite(selfImprovementDir(root));
    // Atomic write: write to a temp file in the SAME directory (so the rename
    // stays on one filesystem and is atomic), then rename over the target. A
    // crash mid-write can only leave the temp file — never a half-written
    // chat-memory.md that the reader would then parse as truncated facts. The
    // temp name carries the pid so a second server process writing the same
    // repo can't clobber our temp; writes within one process are synchronous
    // and sequential, so a fixed pid suffix can't collide with itself.
    writeFileAtomic(target, content, { tmp: `${target}.tmp-${process.pid}` });
    // The canonical file now holds these facts (including any read forward from
    // an old location), so retire the old ones — only AFTER the write is read back
    // intact, so a failure can never leave the facts nowhere. The graphify-out copy
    // is deleted (as before); the pre-folder system/memory/chat-memory.md is kept as
    // `.bak`. A cloned repo's own `<repo>/system/memory` is never written to.
    if (readFileSync(target, 'utf8') !== content) return { ok: false, facts: storedFacts(root) };
    const legacy = legacyChatMemoryFile(root);
    if (existsSync(legacy)) {
      try { unlinkSync(legacy); } catch { /* leave it; the canonical file wins on read */ }
    }
    const previous = previousChatMemoryFile(root);
    if (existsSync(previous)) {
      try { renameSync(previous, `${previous}.bak`); } catch { /* leave it; the canonical file wins on read */ }
    }
    return { ok: true, facts: parseChatMemoryFacts(content) };
  } catch {
    // A failed write leaves the previous file intact. It is only a failure when that differs from what was asked
    // for: clearing a store that is already empty (a project with no memory folder) needed no write.
    const stored = storedFacts(root);
    return { ok: JSON.stringify(stored) === JSON.stringify(parseChatMemoryFacts(content)), facts: stored };
  }
}

// `saveChatMemoryFacts` for a caller that only needs the resulting list (the store's real content either way).
export function writeChatMemoryFacts(root, facts) {
  return saveChatMemoryFacts(root, facts).facts;
}

// UPSERT new facts into the existing file and drop superseded ones.
//
// `factKey` is the index. A fact whose key is already stored is not a
// duplicate to discard — it's an UPDATE: the new text replaces the stored one
// IN PLACE, keeping its position in the file. Previously the incoming copy was
// dropped, so a fact whose value had changed ("the server binds to :3456" →
// "…:4000") could only ever be corrected via the extractor's `superseded`
// path, and any re-worded restatement was silently thrown away — the stale
// version won forever.
//
// Position is preserved rather than moving an updated fact to the end: it keeps
// the file diff-friendly. That decision stands, but the reasoning it shipped
// with ("the newest-wins overflow eviction effectively never fires") was the
// weak part — eviction fires at config.memory.maxFacts (1000), which a
// long-lived project reaches — and it left position doing a job it could not
// do. Both readers of position treated it as RECENCY and so read an updated
// fact backwards: selectChatMemoryFacts breaks score ties with
// `b.index - a.index` ("newer wins"), and renderChatMemoryFile's fact-count
// evictor dropped `list.slice(list.length - MAX_FACTS)` off the FRONT. A fact
// the model kept re-confirming therefore ranked LOWEST and was deleted FIRST —
// the opposite of this path's whole purpose. (The commit that introduced the
// stamp said it fixed "both readers of position" — it fixed selectChat
// MemoryFacts and left renderChatMemoryFile's evictor exactly as broken as
// before; that evictor is now stamp-based too, see rankOldestFirst above.)
//
// So position is no longer the recency signal: each fact carries an explicit
// `(t:YYYY-MM-DD)` stamp, refreshed on add and on update. Day granularity is
// deliberate — a fact re-confirmed twice in one day must not churn the file —
// and core/fact-key.mjs peels the stamp before keying, so a re-stamp can never
// be mistaken for a new fact.
//
// `remove` entries are matched by factKey too — the same normalization the
// index uses — so a paraphrase of a stored fact still removes it. Returns the
// resulting persisted fact list; no-op (returns existing) when nothing was
// added, updated, or removed. `meta.failed` is true when the write did not reach the disk.
//
// Project memory has no session attribution and is never auto-pruned by a
// session's lifecycle — it's durable, edit-only (see the viewer's per-fact
// delete). Session-scoped, session-deletable memory is a separate store —
// see kb/session-memory.mjs — populated from the SAME extracted facts by
// llm_agent/memory/memory-persist.mjs.
export function appendChatMemory({ root, facts, remove, meta }) {
  const incoming = (Array.isArray(facts) ? facts : [])
    .map((f) => String(f).trim())
    .filter(Boolean);
  const removeKeys = new Set((Array.isArray(remove) ? remove : [])
    .map((f) => factKey(f))
    .filter(Boolean));
  let existing = readChatMemoryFacts(root);
  let removedCount = 0;
  if (removeKeys.size > 0) {
    const before = existing.length;
    existing = existing.filter((f) => !removeKeys.has(factKey(f)));
    removedCount = before - existing.length;
  }

  const merged = [...existing];
  // First occurrence wins as the slot for a key, matching parseChatMemoryFacts'
  // own dedup order for a hand-edited file that contains duplicates.
  const slotByKey = new Map();
  merged.forEach((f, i) => {
    const k = factIndex(f);
    if (k && !slotByKey.has(k)) slotByKey.set(k, i);
  });
  let added = 0;
  let updated = 0;
  // One stamp for the whole batch: every fact in a turn is learned at the same
  // moment, and re-deriving it per fact could straddle midnight mid-loop.
  const stamp = todayStamp();
  for (const fact of incoming) {
    const k = factIndex(fact);
    if (!k) continue;
    const stamped = withStamp(fact, stamp);
    const slot = slotByKey.get(k);
    if (slot === undefined) {
      slotByKey.set(k, merged.length);
      merged.push(stamped);
      added++;
    } else if (stripFactStamp(merged[slot]) !== stripFactStamp(fact)) {
      // Same index, new data → update in place (position preserved) and
      // re-stamp, so recency reflects the update rather than the first write.
      merged[slot] = stamped;
      updated++;
    }
    // A byte-identical restatement stays a NO-OP, deliberately. Re-stamping on
    // every mention looked like the right "re-confirmation is recency" move
    // and is in fact self-defeating: the extractor re-emits the same durable
    // facts most turns, so it would rewrite the whole file constantly AND
    // converge every stamp on today — erasing the very signal the stamp
    // exists to carry. The stamp records when a fact was ADDED or CHANGED.
  }

  if (added === 0 && updated === 0 && removedCount === 0) {
    if (meta && typeof meta === 'object') {
      meta.evicted = 0; meta.added = 0; meta.updated = 0; meta.removed = 0;
    }
    return existing; // nothing new, nothing changed, nothing superseded
  }
  const { ok, facts: saved } = saveChatMemoryFacts(root, merged);
  if (meta && typeof meta === 'object') {
    // A write that did not reach the disk changed nothing: say so instead of counting facts that were not saved.
    meta.failed = !ok;
    meta.evicted = ok ? Math.max(0, merged.length - saved.length) : 0;
    meta.added = ok ? added : 0;
    meta.updated = ok ? updated : 0;
    meta.removed = ok ? removedCount : 0;
  }
  return saved;
}
