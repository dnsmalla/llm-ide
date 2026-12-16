// Zoom/Teams CC toggle: matcher and state decision (src/content/cc-toggle.ts).
// Run: npm test -- tests/cc-toggle.test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isCcLabel, ccToggleState, shouldClickCc, ccAttemptKey } from '../src/content/cc-toggle.ts';

test('isCcLabel matches whole-word caption labels', () => {
  assert.equal(isCcLabel('Turn on captions'), true);
  assert.equal(isCcLabel('Show closed captions'), true);
  assert.equal(isCcLabel('CC'), true);
  assert.equal(isCcLabel('closed-caption-button'), true);
  assert.equal(isCcLabel('cc-button'), true);
});

test('isCcLabel rejects substring false positives and menus', () => {
  assert.equal(isCcLabel('Accessibility'), false);
  assert.equal(isCcLabel('Account'), false);
  assert.equal(isCcLabel('Accept'), false);
  assert.equal(isCcLabel('Success'), false);
  assert.equal(isCcLabel('Open caption settings'), false);
  assert.equal(isCcLabel('Caption font size'), false);
  assert.equal(isCcLabel('Hide captions'), false);
  assert.equal(isCcLabel('Share screen'), false);
  assert.equal(isCcLabel(''), false);
});

test('ccToggleState prefers aria-pressed, falls back to aria-checked, else unknown', () => {
  assert.equal(ccToggleState('true', null), 'on');
  assert.equal(ccToggleState('false', null), 'off');
  assert.equal(ccToggleState(null, 'false'), 'off');
  assert.equal(ccToggleState(null, 'true'), 'on');
  assert.equal(ccToggleState('true', 'false'), 'on');
  assert.equal(ccToggleState(null, null), 'unknown');
  assert.equal(ccToggleState('mixed', null), 'unknown');
});

test('shouldClickCc clicks only when the state is positively off', () => {
  assert.equal(shouldClickCc('off'), true);
  assert.equal(shouldClickCc('on'), false);
  assert.equal(shouldClickCc('unknown'), false);
});

test('ccAttemptKey changes per platform and per meeting path', () => {
  assert.notEqual(ccAttemptKey('zoom', '/j/1'), ccAttemptKey('zoom', '/j/2'));
  assert.notEqual(ccAttemptKey('zoom', '/j/1'), ccAttemptKey('teams', '/j/1'));
  assert.equal(ccAttemptKey('meet', '/abc'), ccAttemptKey('meet', '/abc'));
});
