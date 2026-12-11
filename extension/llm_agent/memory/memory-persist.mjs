// Orchestrates auto project-memory capture for one Code Assistant turn:
// resolve the active repo (through the same allow-list gate as the reader),
// extract durable facts from the turn, and merge them into chat-memory.md.
//
// Called fire-and-forget from handleCodeAssist AFTER the reply is produced, so
// it adds zero latency to the user's response. Fully best-effort: every failure
// path returns null and nothing throws.

import { buildAllowedRoots, resolveAllowedRepoRoot } from '../../graphkit/index.mjs';
import { readChatMemoryFacts, appendChatMemory } from '../../graphkit/index.mjs';
import { extractMemories } from './memory-extract.mjs';
import { appendSessionMemory, listSessionMemory, resolveChatSessionId } from '../../kb/session-memory.mjs';
import { logger } from '../../core/logger.mjs';

import { recordMemoryLedger, pruneMemoryLedger } from '../../kb/memory-ledger.mjs';
// Observability: every turn logs ONE `project_memory` line with `outcome` so
// "is memory working?" is answerable from the log instead of guessing. Skips log
// WHY (no target / no facts); success logs the counts + root; a genuine
// exception logs at warn.
//
// These go through `logger.audit` — an info-level line that is ALSO persisted to
// kb/server.log — NOT plain `logger.info`. The file sink is warn+, so the
// original `info` calls only ever reached stdout, which the Mac app buffers in
// memory and never writes out. The claim above was therefore false for two
// years of `grep project_memory kb/server.log`: it returned nothing whether
// capture had worked, silently skipped, or found nothing durable.
// `model` (optional) rides through to extractMemories — the caller picks the
// turn's own provider fast tier (see route.mjs's utilityModel).
export async function persistTurnMemory({ agentContext, userId, userMessage, reply, runClaude, model }) {
  try {
    if (!userId) {
      logger.audit('project_memory', { outcome: 'skipped', reason: 'no user' });
      return null;
    }
    // Session memory is keyed on the CHAT session (a stable per-conversation
    // UUID owned by the client's session store), not `agentContext.sessionId` —
    // that one is re-minted on every session switch, so facts captured after a
    // switch could never be traced back to the chat the user would delete.
    // Falls back to the agent session id for a client that doesn't send one —
    // see resolveChatSessionId, shared with the read paths in route.mjs and
    // sdk/engine.mjs.
    const sessionId = resolveChatSessionId(agentContext);

    const indexed = Array.isArray(agentContext?.indexedRepos) ? agentContext.indexedRepos : [];
    const wsRoot = agentContext?.workspaceRoot;
    // Candidate write targets for PROJECT memory: indexed repos first
    // (preserves prior behavior), then the open workspace folder so an
    // un-indexed open project still captures memory. Matches what
    // renderGraphifyMemory surfaces. Target the first allow-listed candidate —
    // the same one the reader surfaces first, so a captured fact is recalled
    // from the same place.
    const candidatePaths = [...indexed.map((r) => r?.path), wsRoot].filter(Boolean);
    let root = null;
    if (candidatePaths.length > 0) {
      const allowedRoots = buildAllowedRoots(userId, wsRoot);
      if (allowedRoots && allowedRoots.size > 0) {
        for (const p of candidatePaths) {
          root = resolveAllowedRepoRoot(p, allowedRoots);
          if (root) break;
        }
      }
    }
    // The project root used to gate the WHOLE capture, session memory
    // included — so a chat with no allow-listed project never wrote a single
    // session fact, though session memory needs no root at all. Now each
    // store is written when its own key exists; only having neither skips.
    if (!root && !sessionId) {
      logger.audit('project_memory', {
        outcome: 'skipped', reason: 'no allowed project root and no chat session', candidates: candidatePaths.length,
      });
      return null;
    }

    const existing = root ? readChatMemoryFacts(root) : [];
    // extractMeta.approxTokens is the (estimated) cost of the extraction LLM
    // call — spent whether or not it yields facts, so it's logged on both the
    // no_facts and captured outcomes.
    const extractMeta = {};
    // This chat's own session facts, so the extractor can revise or retire
    // them (memory-extract.mjs MAX_SESSION_LISTED). Best-effort.
    let existingSessionFacts = [];
    if (sessionId) {
      try { existingSessionFacts = listSessionMemory(userId, sessionId); } catch { /* best-effort */ }
    }
    const { facts, sessionFacts, superseded, sessionSuperseded = [] } = await extractMemories({
      userMessage,
      reply,
      existingFacts: existing,
      existingSessionFacts,
      runClaude,
      userId,
      meta: extractMeta,
      model,
    });
    const extractTokens = extractMeta.approxTokens ?? 0;
    if (!facts.length && !superseded.length && !sessionFacts.length && !sessionSuperseded.length) {
      const reason = extractMeta.skipped
        ? 'gated: contentless turn, extraction skipped (no model call)'
        : 'extractor found nothing durable or session-worthy';
      logger.audit('project_memory', {
        outcome: extractMeta.skipped ? 'skipped_extraction' : 'no_facts',
        reason, extractTokens, root, hasSession: Boolean(sessionId),
      });
      return null;
    }

    const meta = {};
    let saved = null;
    if (root && (facts.length || superseded.length)) {
      saved = appendChatMemory({ root, facts, remove: superseded, meta });
      // The typed record beside the file (kb/memory-ledger.mjs): every
      // extracted fact counts as a confirmation — including a restatement the
      // file deliberately ignores — and a superseded one is marked. Best-
      // effort: the file write above already captured the facts.
      // A write that failed saved nothing: warn (kept in the log) and record no confirmation for facts not on disk.
      if (meta.failed) logger.warn('project_memory', { outcome: 'write_failed', root });
      else try {
        recordMemoryLedger(userId, root, { confirmed: facts, removed: superseded, chatSessionId: sessionId });
        if (Array.isArray(saved)) pruneMemoryLedger(userId, root, saved);
      } catch (err) {
        logger.warn('project_memory_ledger', { outcome: 'error', err: err?.message || String(err) });
      }
    }
    // Session-scoped record in a real DB table (kb/session-memory.mjs): the
    // project facts this chat taught PLUS the conversation-state sentences.
    // Unlike project memory this IS deleted wholesale when the session is
    // cleared/removed (routes/agent.mjs's DELETE /kb/agent/session-memory).
    // Best-effort: a failure here must never take down project-memory
    // capture, which already succeeded.
    let sessionWritten = 0;
    if (sessionId && (facts.length || sessionFacts.length || superseded.length || sessionSuperseded.length)) {
      try {
        sessionWritten = appendSessionMemory(userId, sessionId, [...facts, ...sessionFacts], {
          remove: [...superseded, ...sessionSuperseded],
        });
      } catch { /* best-effort */ }
    }
    const savedCount = Array.isArray(saved) ? saved.length : 0;
    const added = meta.added ?? Math.max(0, savedCount - existing.length);
    logger.audit('project_memory', {
      outcome: meta.failed ? 'write_failed' : 'captured', extracted: facts.length, added,
      // `updated` = facts whose index (factKey) was already stored and whose
      // text changed, so the stored copy was replaced in place.
      updated: meta.updated ?? 0,
      removedCount: meta.removed ?? 0, removedFacts: superseded,
      evicted: meta.evicted ?? 0,
      sessionFacts: sessionFacts.length, sessionRemoved: sessionSuperseded.length, sessionWritten,
      extractTokens, total: savedCount, root,
    });
    return saved;
  } catch (err) {
    // Best-effort capture must never break the turn — but a real failure should
    // be visible (warn → persisted to kb/server.log), not swallowed silently.
    logger.warn('project_memory', { outcome: 'error', err: err?.message || String(err) });
    return null;
  }
}
