// Tests for the v2 engine event mapper (llm_agent/sdk/events.mjs).
//
// mapSdkMessage is pure — no SDK objects, no DB, no network — so this suite
// is fully hermetic: it drives fabricated SDK messages and pins the wire
// event shapes the Mac UI depends on.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { mapSdkMessage, mapContextUsage } from '../llm_agent/sdk/events.mjs';

// --- init --------------------------------------------------------------------

test('mapSdkMessage: system/init maps to init with capabilities + mcp servers', () => {
  const events = mapSdkMessage({
    type: 'system',
    subtype: 'init',
    session_id: 'sess-1',
    claude_code_version: '2.1.234',
    model: 'claude-sonnet-5',
    tools: ['Read', 'mcp__llmide__kb_search'],
    capabilities: ['interrupt_receipt_v1', 'some_future_cap'],
    mcp_servers: [{ name: 'llmide', status: 'connected' }],
  });
  assert.equal(events.length, 1);
  const ev = events[0];
  assert.equal(ev.type, 'init');
  assert.equal(ev.sessionId, 'sess-1');
  assert.equal(ev.claudeCodeVersion, '2.1.234');
  assert.deepEqual(ev.capabilities, ['interrupt_receipt_v1', 'some_future_cap']);
  assert.deepEqual(ev.mcpServers, [{ name: 'llmide', status: 'connected' }]);
});

// --- stream events -------------------------------------------------------------

test('mapSdkMessage: stream deltas map to delta / tool_use_start / tool_args_delta', () => {
  assert.deepEqual(
    mapSdkMessage({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hi' } } }),
    [{ type: 'delta', text: 'Hi' }],
  );
  assert.deepEqual(
    mapSdkMessage({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', id: 'tu_1', name: 'mcp__llmide__kb_search' } } }),
    // `index` mirrors the block index tool_args_delta carries — it is how a
    // partial-args delta is matched to its tool call. See schema/agent-v2/.
    [{ type: 'tool_use_start', index: 0, id: 'tu_1', name: 'mcp__llmide__kb_search' }],
  );
  // No explicit index (single-tool turn) defaults to block index 0.
  assert.deepEqual(
    mapSdkMessage({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"query":"a' } } }),
    [{ type: 'tool_args_delta', index: 0, partialJson: '{"query":"a' }],
  );
  // Non-content stream events (message_start, message_delta, …) stay quiet —
  // the Mac shouldn't render them.
  assert.deepEqual(
    mapSdkMessage({ type: 'stream_event', event: { type: 'message_start' } }),
    [],
  );
});

// --- tool results --------------------------------------------------------------

test('mapSdkMessage: user tool_result maps with truncation flag', () => {
  const big = 'x'.repeat(25_000);
  const events = mapSdkMessage({
    type: 'user',
    message: { content: [
      { type: 'tool_result', tool_use_id: 'tu_1', is_error: false, content: [{ type: 'text', text: big }] },
    ] },
  });
  assert.equal(events.length, 1);
  const ev = events[0];
  assert.equal(ev.type, 'tool_result');
  assert.equal(ev.toolUseId, 'tu_1');
  assert.equal(ev.isError, false);
  assert.equal(ev.text.length, 20_000);
  assert.equal(ev.truncated, true);
});

// --- usage + result + passthrough ----------------------------------------------

test('mapSdkMessage: result maps cost/turns/session; unknown types pass through raw', () => {
  const [res] = mapSdkMessage({
    type: 'result', subtype: 'success', total_cost_usd: 0.42, num_turns: 3,
    duration_ms: 9000, session_id: 'sess-1', stop_reason: 'end_turn',
  });
  assert.equal(res.type, 'result');
  assert.equal(res.costUsd, 0.42);
  assert.equal(res.numTurns, 3);
  assert.equal(res.sessionId, 'sess-1');

  const [passthrough] = mapSdkMessage({ type: 'system', subtype: 'compact_boundary', foo: 'bar' });
  assert.equal(passthrough.type, 'sdk');
  assert.equal(passthrough.subtype, 'compact_boundary');
  assert.equal(passthrough.raw.foo, 'bar');

  assert.deepEqual(mapSdkMessage(null), []);
  assert.deepEqual(mapSdkMessage('nope'), []);
});

test('tool_args_delta carries the block index for multi-tool turns', () => {
  assert.deepEqual(
    mapSdkMessage({ type: 'stream_event', event: { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"q"' } } }),
    [{ type: 'tool_args_delta', index: 2, partialJson: '{"q"' }],
  );
});

test('assistant message maps to a usage event from message.message.usage', () => {
  const [ev] = mapSdkMessage({
    type: 'assistant',
    message: { content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 100, output_tokens: 5, cache_read_input_tokens: 40 } },
  });
  assert.equal(ev.type, 'usage');
  assert.equal(ev.inputTokens, 100);
  assert.equal(ev.outputTokens, 5);
  assert.equal(ev.cacheReadTokens, 40);
});

// --- usage edge cases ----------------------------------------------------------

test('assistant message without usage is dropped, not passed through', () => {
  // The streamed deltas already carried the text; a complete assistant
  // message without a usage block adds nothing to the wire.
  assert.deepEqual(
    mapSdkMessage({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } }),
    [],
  );
});

test('mapContextUsage: SDK values pass through verbatim; maxTokens is rawMaxTokens', () => {
  const ev = mapContextUsage({
    model: 'claude-sonnet-5', totalTokens: 10460, maxTokens: 967000, rawMaxTokens: 1000000, percentage: 1,
    categories: [
      { name: 'System tools', tokens: 1809, color: 'x', kind: 'used' },
      { name: 'Autocompact buffer', tokens: 33000, color: 'y', kind: 'buffer' },
      { name: 'Brand new thing', tokens: 5, color: 'z', kind: 'mystery' },
    ],
    gridRows: [], memoryFiles: [], mcpTools: [], agents: [],
  });
  assert.deepEqual(ev, {
    type: 'context_usage', totalTokens: 10460, maxTokens: 1000000, percentage: 1,
    categories: [
      { name: 'System tools', kind: 'used', tokens: 1809 },
      { name: 'Autocompact buffer', kind: 'buffer', tokens: 33000 },
      { name: 'Brand new thing', kind: 'mystery', tokens: 5 },
    ],
  }, 'no model field: the route treats any event model as the metered model');
});

test('mapContextUsage: missing numbers → null; bad rows dropped; missing kind → used', () => {
  assert.equal(mapContextUsage(null), null);
  assert.equal(mapContextUsage({ totalTokens: 5 }), null, 'no rawMaxTokens');
  assert.equal(mapContextUsage({ totalTokens: 'x', rawMaxTokens: 10 }), null);
  const ev = mapContextUsage({
    totalTokens: 5, rawMaxTokens: 10,
    categories: [null, { name: 'A', tokens: 2 }, { name: 7, tokens: 1 }, { name: 'B', tokens: 'n' }],
  });
  assert.equal(ev.percentage, 0, 'a missing percentage is 0, not NaN');
  assert.deepEqual(ev.categories, [{ name: 'A', kind: 'used', tokens: 2 }]);
  assert.deepEqual(mapContextUsage({ totalTokens: 5, rawMaxTokens: 10 }).categories, []);
});

test('mapContextUsage: fractional SDK numbers are rounded (the wire schema and the Mac decode integers)', () => {
  // A fractional value would make the Mac's Int decode fail and drop the whole event.
  const ev = mapContextUsage({
    totalTokens: 10460.6, rawMaxTokens: 1000000, percentage: 1.046,
    categories: [{ name: 'A', kind: 'used', tokens: 2.4 }],
  });
  assert.equal(ev.totalTokens, 10461);
  assert.equal(ev.percentage, 1);
  assert.equal(ev.categories[0].tokens, 2);
});

test('summarized thinking deltas become `thinking` events; an omitted display (empty text) and thinking blocks emit nothing', () => {
  const delta = (d) => ({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: d } });
  assert.deepEqual(mapSdkMessage(delta({ type: 'thinking_delta', thinking: 'Checking the parser' })), [{ type: 'thinking', text: 'Checking the parser' }]);
  assert.deepEqual(mapSdkMessage(delta({ type: 'thinking_delta', thinking: '' })), []);
  assert.deepEqual(mapSdkMessage(delta({ type: 'signature_delta', signature: 'abc' })), []);
  assert.deepEqual(mapSdkMessage({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } }), []);
});
