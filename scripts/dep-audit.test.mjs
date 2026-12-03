import { test } from 'node:test';
import assert from 'node:assert/strict';
import { advisoriesOf, judge } from './dep-audit.mjs';

const REPORT = { vulnerabilities: {
  parent: { severity: 'critical', via: ['child'] },
  child: { severity: 'critical', via: [{ url: 'https://github.com/advisories/GHSA-aaaa', severity: 'critical', name: 'child' }] },
  low: { severity: 'low', via: [{ url: 'https://github.com/advisories/GHSA-low1', severity: 'low', name: 'low' }] },
} };

test('one advisory per id, however many packages inherit it', () => {
  assert.deepEqual(advisoriesOf(REPORT).map((a) => [a.id, a.severity]), [['GHSA-aaaa', 'critical'], ['GHSA-low1', 'low']]);
  assert.deepEqual(advisoriesOf({}), []);
});

test('high and critical block unless a live allow entry with a reason covers them', () => {
  const adv = advisoriesOf(REPORT);
  assert.deepEqual(judge(adv, [], '2026-12-03').blocking.map((a) => a.id), ['GHSA-aaaa'], 'low never blocks');
  const ok = { id: 'GHSA-aaaa', reason: 'no fix yet', until: '2027-01-15' };
  assert.deepEqual(judge(adv, [ok], '2026-12-03'), { blocking: [], allowed: [adv[0]] });
  assert.equal(judge(adv, [ok], '2027-01-16').blocking.length, 1, 'past its date it blocks again');
  assert.equal(judge(adv, [{ ...ok, reason: ' ' }], '2026-12-03').blocking.length, 1, 'no reason, no allowance');
});
