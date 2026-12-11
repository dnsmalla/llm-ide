// The client's per-turn USD ceiling (maxTurnUsd): a valid one lowers the turn's budget, an invalid one is ignored.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY = 'b'.repeat(48);
process.env.LLMIDE_HOST_APPROVAL_KEY = 'c'.repeat(64);
process.env.NODE_ENV = 'test';

const { turnUsdCeiling } = await import('../routes/agent-v2.mjs');
const { capTurnBudget } = await import('../llm_agent/sdk/engine.mjs');

test('a valid ceiling is a finite number above zero', () => {
  assert.equal(turnUsdCeiling(0.75), 0.75);
  assert.equal(turnUsdCeiling(3), 3);
});

test('an invalid ceiling is ignored (null): not a number, zero, negative, infinite or NaN', () => {
  for (const bad of [undefined, null, '0.75', 0, -1, Number.NaN, Number.POSITIVE_INFINITY, true]) {
    assert.equal(turnUsdCeiling(bad), null, String(bad));
  }
});

test('the ceiling lowers the user budget, and never raises it', () => {
  assert.equal(capTurnBudget(5, 1), 1);
  assert.equal(capTurnBudget(0.5, 2), 0.5);
  assert.equal(capTurnBudget(null, 2), 2);
});

test('with no ceiling, or an invalid one, the user budget stands', () => {
  for (const bad of [undefined, null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(capTurnBudget(5, bad), 5, String(bad));
    assert.equal(capTurnBudget(null, bad), null, String(bad));
  }
});

test('the agent-v2 request schema documents maxTurnUsd beside planIntake', () => {
  const schema = JSON.parse(fs.readFileSync(new URL('../../schema/http/agent.schema.json', import.meta.url), 'utf8'));
  const findBody = (node) => {
    if (!node || typeof node !== 'object') return null;
    if (node.properties?.planIntake && node.properties?.maxTurnUsd) return node.properties.maxTurnUsd;
    for (const v of Object.values(node)) { const hit = findBody(v); if (hit) return hit; }
    return null;
  };
  const prop = findBody(schema);
  assert.ok(prop, 'a request body lists both planIntake and maxTurnUsd');
  assert.equal(prop.type, 'number');
  assert.equal(prop['x-optional'], true);
});
