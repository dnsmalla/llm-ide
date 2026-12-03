// Token metering for the Agent engine and the claude -p fallback.
//
// A v2 turn's totals must come from the SDK's own per-model accounting
// (result.modelUsage): streamed, each content block arrives as its own
// assistant message carrying the SAME usage snapshot, so summing them counted
// cache reads ~3x over and caught only a partial output count. The CLI
// fallback (mode classifier, memory extraction) used to meter runs with no
// tokens at all.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY  = 'b'.repeat(48);
process.env.NODE_ENV = 'test';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tmpDb = path.join(__dirname, '_agent-v2-usage-metering-test.db');
process.env.LLMIDE_DB_PATH = tmpDb;
for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpDb + s); } catch { /* ok */ } }

const { runAgentV2Turn, normalizeModelUsage } = await import('../llm_agent/sdk/engine.mjs');
const { ledgerRowsForTurn } = await import('../routes/agent-v2.mjs');
const { parseCliJsonResult } = await import('../providers/runtime.mjs');

function scriptedQuery({ sessionId, modelUsage, totalCostUsd }) {
  return () => (async function* () {
    yield { type: 'system', subtype: 'init', session_id: sessionId, tools: [], capabilities: [] };
    // Streamed: two content blocks of ONE API response, each its own
    // assistant message carrying the SAME usage snapshot.
    for (let i = 0; i < 2; i++) {
      yield { type: 'assistant', session_id: sessionId,
        message: { id: 'msg_1', content: [], usage: { input_tokens: 3, output_tokens: 1,
          cache_read_input_tokens: 1000, cache_creation_input_tokens: 100 } } };
    }
    yield { type: 'result', subtype: 'success', session_id: sessionId,
      ...(modelUsage ? { modelUsage } : {}),
      ...(totalCostUsd != null ? { total_cost_usd: totalCostUsd } : {}) };
  })();
}

function turn({ resume = null, events = [], ...script }) {
  return runAgentV2Turn({
    message: 'hi', userId: 'u-meter', mode: 'execute',
    agentContext: { workspaceRoot: process.cwd() },
    resumeSdkSessionId: resume,
    allowAmbientAuth: true, onEvent: (e) => events.push(e),
    queryFactory: scriptedQuery(script),
  }, { readSkill: () => null, roots: () => [], sessionMemory: () => [], persistMemory: async () => null });
}

test('usage totals come from result.modelUsage, not from summing streamed messages', async () => {
  const { usageTotals } = await turn({
    sessionId: 'sdk-u1',
    modelUsage: {
      'claude-opus-5': { inputTokens: 3, outputTokens: 420, cacheReadInputTokens: 1000, cacheCreationInputTokens: 100, costUSD: 0.02 },
      'claude-haiku-4-5': { inputTokens: 50, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.0001 },
    },
  });
  // The two streamed messages alone would have summed to 2000 cache reads.
  assert.equal(usageTotals.cacheReadTokens, 1000);
  assert.equal(usageTotals.outputTokens, 425);
  assert.equal(usageTotals.byModel.length, 2);
});

test('without modelUsage the streamed fallback counts each API response once', async () => {
  const { usageTotals } = await turn({ sessionId: 'sdk-u2' });
  // Two content blocks of one response (msg_1) carry the same snapshot.
  assert.equal(usageTotals.cacheReadTokens, 1000);
  assert.equal(usageTotals.byModel, undefined);
});

// Since SDK 0.3.277 a resumed session's modelUsage is the chat's RUNNING
// total: metering it as-is would count every earlier turn again each turn.
test('a resumed turn meters the difference from where its session last ended', async () => {
  const opus = (inp, out, cr, cw) => ({ 'claude-opus-5': { inputTokens: inp, outputTokens: out, cacheReadInputTokens: cr, cacheCreationInputTokens: cw, costUSD: 0 } });
  const first = await turn({ sessionId: 'sdk-r1', modelUsage: opus(10, 100, 5000, 2000) });
  assert.equal(first.usageTotals.outputTokens, 100, 'a fresh session starts from zero');
  const second = await turn({ resume: 'sdk-r1', sessionId: 'sdk-r1', modelUsage: opus(13, 160, 12000, 2300) });
  assert.deepEqual(
    [second.usageTotals.inputTokens, second.usageTotals.outputTokens, second.usageTotals.cacheReadTokens, second.usageTotals.cacheCreationTokens],
    [3, 60, 7000, 300], 'only this turn, not the chat so far');
});

test('a resumed turn with no baseline (server restarted) falls back to its streamed usage', async () => {
  const { usageTotals } = await turn({
    resume: 'sdk-unknown', sessionId: 'sdk-unknown',
    modelUsage: { 'claude-opus-5': { inputTokens: 999, outputTokens: 99999, cacheReadInputTokens: 9_000_000, cacheCreationInputTokens: 0 } },
  });
  assert.equal(usageTotals.cacheReadTokens, 1000, 'the streamed response, not the whole chat');
  assert.equal(usageTotals.byModel, undefined);
});

// R-012#4: costUsd starts at null, not 0. A resumed session's total_cost_usd is the chat's running
// total and cannot be split without a baseline, so the cost is UNKNOWN (null) — recording 0 claimed the
// turn was free and under-counted the member's monthly cap.
test('a resumed turn with no baseline reports an unknown cost as null, never 0', async () => {
  const { usageTotals } = await turn({
    resume: 'sdk-cost', sessionId: 'sdk-cost', totalCostUsd: 0.42,
    modelUsage: { 'claude-opus-5': { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } },
  });
  assert.equal(usageTotals.costUsd, null);
  assert.equal(ledgerRowsForTurn('claude-opus-5', usageTotals)[0].costUsd, null);
});

test('a fresh turn keeps the SDK total_cost_usd, and a turn with none stays null', async () => {
  const fresh = await turn({ sessionId: 'sdk-cost-fresh', totalCostUsd: 0.42 });
  assert.equal(fresh.usageTotals.costUsd, 0.42);
  const none = await turn({ sessionId: 'sdk-cost-none' });
  assert.equal(none.usageTotals.costUsd, null, 'no reported cost is unknown, not free');
});

test('usageDelta: a model whose running total went down (a /clear) is taken whole', async () => {
  const { usageDelta } = await import('../llm_agent/sdk/usage-baseline.mjs');
  const row = (model, o) => ({ model, inputTokens: 0, outputTokens: o, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0 });
  assert.deepEqual(usageDelta([row('a', 50)], [row('a', 20)]), [{ ...row('a', 30) }]);
  assert.deepEqual(usageDelta([row('a', 5)], [row('a', 20)]), [row('a', 5)]);
  assert.deepEqual(usageDelta([row('a', 20), row('b', 7)], [row('a', 20)]), [row('b', 7)], 'unchanged models drop out');
});

test('normalizeModelUsage drops malformed entries and never meters a negative', () => {
  assert.deepEqual(normalizeModelUsage(null), []);
  assert.deepEqual(normalizeModelUsage({ x: null }), []);
  assert.deepEqual(normalizeModelUsage({ m: { inputTokens: -5, outputTokens: 2 } }), [
    { model: 'm', inputTokens: 0, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0, contextWindow: 0, maxOutputTokens: 0 },
  ]);
});

test('ledgerRowsForTurn: the main model carries the turn, others are metered as internal', () => {
  const byModel = normalizeModelUsage({
    'claude-opus-5[1m]': { inputTokens: 1, outputTokens: 400, cacheReadInputTokens: 900, cacheCreationInputTokens: 90 },
    'claude-haiku-4-5': { inputTokens: 50, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
  });
  const rows = ledgerRowsForTurn('claude-opus-5', { byModel });
  assert.equal(rows.length, 2);
  assert.deepEqual([rows[0].model, rows[0].endpoint, rows[0].outputTokens], ['claude-opus-5', '/agent/v2/stream', 400]);
  assert.deepEqual([rows[1].model, rows[1].endpoint], ['claude-haiku-4-5', '/agent/v2/stream:internal']);
  // No per-model data: the single summed row it always was.
  assert.deepEqual(ledgerRowsForTurn('m', { inputTokens: 1, outputTokens: 2 }).map((r) => r.endpoint), ['/agent/v2/stream']);
});

test('parseCliJsonResult reads the CLI result object and falls back on anything else', () => {
  const out = JSON.stringify({
    type: 'result', result: 'pong', is_error: false,
    usage: { input_tokens: 397, output_tokens: 63 },
    modelUsage: { 'claude-haiku-4-5-20251001': { inputTokens: 397, outputTokens: 63, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } },
  });
  assert.deepEqual(parseCliJsonResult(out), { text: 'pong', usage: [
    { model: 'claude-haiku-4-5-20251001', inputTokens: 397, outputTokens: 63, cacheReadTokens: 0, cacheCreationTokens: 0 },
  ] });
  assert.equal(parseCliJsonResult('plain text reply'), null);
  assert.equal(parseCliJsonResult('{"not":"a result"}'), null);
  assert.equal(parseCliJsonResult('{broken'), null);
});

// The Mac sums every usage event of a turn into the chat's token footnote.
// The SDK's per-content-block snapshots (two here, for one API response)
// made it count each response ~3×; the turn now emits ONE usage event with
// the metered totals, before its result.
test('a turn emits exactly one usage event, with the metered totals, before the result', async () => {
  const events = [];
  const { usageTotals } = await turn({ sessionId: 'sdk-one', events });
  const usage = events.filter((e) => e.type === 'usage');
  assert.equal(usage.length, 1);
  assert.equal(usage[0].cacheReadTokens, usageTotals.cacheReadTokens);
  assert.equal(usage[0].cacheReadTokens, 1000, 'one API response, counted once');
  assert.ok(events.findIndex((e) => e.type === 'usage') < events.findIndex((e) => e.type === 'result'));
});

test('a turn that fails after real work still reports the usage it spent', async () => {
  const events = [];
  const failing = () => (async function* () {
    yield { type: 'system', subtype: 'init', session_id: 'sdk-fail', tools: [], capabilities: [] };
    yield { type: 'stream_event', session_id: 'sdk-fail', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'working' } } };
    yield { type: 'assistant', session_id: 'sdk-fail', message: { id: 'msg_f', content: [], usage: { input_tokens: 4, output_tokens: 7, cache_read_input_tokens: 500, cache_creation_input_tokens: 50 } } };
    throw new Error('boom mid-turn');
  })();
  await assert.rejects(runAgentV2Turn({
    message: 'hi', userId: 'u-meter', mode: 'execute', agentContext: { workspaceRoot: process.cwd() },
    allowAmbientAuth: true, onEvent: (e) => events.push(e), queryFactory: failing,
  }, { readSkill: () => null, roots: () => [], sessionMemory: () => [], persistMemory: async () => null }), /boom/);
  const usage = events.filter((e) => e.type === 'usage');
  assert.equal(usage.length, 1);
  assert.equal(usage[0].cacheReadTokens, 500);
});

test('usage snapshots without a message id count as one response, not one each', async () => {
  const events = [];
  const noIds = () => (async function* () {
    yield { type: 'system', subtype: 'init', session_id: 'sdk-noid', tools: [], capabilities: [] };
    for (let i = 0; i < 3; i++) {
      yield { type: 'assistant', session_id: 'sdk-noid', message: { content: [], usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 900, cache_creation_input_tokens: 0 } } };
    }
    yield { type: 'result', subtype: 'success', session_id: 'sdk-noid' };
  })();
  const { usageTotals } = await runAgentV2Turn({
    message: 'hi', userId: 'u-meter', mode: 'execute', agentContext: { workspaceRoot: process.cwd() },
    allowAmbientAuth: true, onEvent: (e) => events.push(e), queryFactory: noIds,
  }, { readSkill: () => null, roots: () => [], sessionMemory: () => [], persistMemory: async () => null });
  assert.equal(usageTotals.cacheReadTokens, 900);
});

// --- per-turn prompt composition (migration 0040) -------------------------------

test('a turn returns its composition: what LLM-IDE sent, what the SDK loaded, and the first call\'s real size', async () => {
  const twoCalls = () => (async function* () {
    yield { type: 'system', subtype: 'init', session_id: 'sdk-comp', claude_code_version: '2.1.288',
      tools: ['Read', 'Grep', 'mcp__llmide__find-code', 'mcp__llmide__search-kb'], capabilities: [],
      mcp_servers: [{ name: 'llmide', status: 'connected' }], agents: ['a', 'b'], skills: ['s1', 's2', 's3'],
      slash_commands: ['c1'] };
    yield { type: 'assistant', session_id: 'sdk-comp', message: { id: 'msg_a', content: [],
      usage: { input_tokens: 2, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 19566 } } };
    yield { type: 'assistant', session_id: 'sdk-comp', message: { id: 'msg_b', content: [],
      usage: { input_tokens: 3, output_tokens: 9, cache_read_input_tokens: 19566, cache_creation_input_tokens: 400 } } };
    yield { type: 'result', subtype: 'success', session_id: 'sdk-comp' };
  })();
  const { composition } = await runAgentV2Turn({
    message: 'hi there', userId: 'u-meter', mode: 'ask', agentContext: { workspaceRoot: process.cwd() },
    attachments: [{ path: 'a.txt', content: 'x'.repeat(50) }],
    allowAmbientAuth: true, onEvent: () => {}, queryFactory: twoCalls,
  }, { readSkill: () => null, roots: () => [process.cwd()], sessionMemory: () => [], persistMemory: async () => null });
  assert.equal(composition.mode, 'ask');
  assert.equal(composition.resumed, false);
  assert.equal(composition.systemPromptKind, 'preset');
  assert.ok(composition.systemChars > 0);
  assert.ok(composition.promptChars >= 'hi there'.length);
  assert.equal(composition.attachedFiles, 1);
  assert.ok(composition.attachmentChars >= 50);
  assert.equal(composition.tools, 4);
  assert.equal(composition.mcpTools, 2);
  assert.deepEqual(composition.mcpServers, ['llmide']);
  assert.equal(composition.agents, 2);
  assert.equal(composition.skills, 3);
  assert.equal(composition.slashCommands, 1);
  assert.equal(composition.claudeCodeVersion, '2.1.288');
  assert.equal(composition.apiCalls, 2);
  assert.deepEqual(composition.firstCall, { inputTokens: 2, cacheCreationTokens: 19566, cacheReadTokens: 0 },
    'the FIRST API call is the turn\'s prefix size — later calls carry the growing tool loop');
});

test('composition: an id-less gateway snapshot records no first call; no init means zero counts', async () => {
  const idless = () => (async function* () {
    yield { type: 'assistant', session_id: 'sdk-gw', message: { content: [], usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 5, cache_creation_input_tokens: 9 } } };
    yield { type: 'result', subtype: 'success', session_id: 'sdk-gw' };
  })();
  const { composition } = await runAgentV2Turn({
    message: 'hi', userId: 'u-meter', mode: 'execute', agentContext: { workspaceRoot: process.cwd() },
    allowAmbientAuth: true, onEvent: () => {}, queryFactory: idless,
  }, { readSkill: () => null, roots: () => [], sessionMemory: () => [], persistMemory: async () => null });
  assert.equal(composition.firstCall, null);
  assert.equal(composition.tools, 0);
  assert.equal(composition.claudeCodeVersion, null);
});
