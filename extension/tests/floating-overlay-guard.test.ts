// Floating overlay: the shadow root is closed and the click handler ignores synthetic clicks.
// Source-level guard: the module runs on import and touches window/document/chrome at load.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../src/content/floating-overlay.ts', import.meta.url), 'utf8');

test('the shadow root is closed, so page scripts cannot reach the bar through element.shadowRoot', () => {
  assert.match(source, /attachShadow\(\{ mode: 'closed' \}\)/);
  assert.doesNotMatch(source, /attachShadow\(\{ mode: 'open' \}\)/);
  // A closed root reads as null from the host, so the module must keep its own reference.
  assert.doesNotMatch(source, /barEl\??\.shadowRoot/);
  assert.match(source, /let shadowRoot: ShadowRoot \| null = null;/);
});

test('the click handler ignores events the page dispatched itself', () => {
  assert.match(source, /if \(!e\.isTrusted\) return;/);
});

test('recording window events are unchanged', () => {
  assert.match(source, /'llmide:recording-start'/);
  assert.match(source, /'llmide:recording-stop'/);
});
