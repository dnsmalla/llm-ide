// useRemoteSessions: one poll chain at a time, and a malformed answer cannot crash the render.
// Source-level guard: the hook needs React and the DOM, and there is no pure seam to call.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../src/sidepanel/hooks/useRemoteSessions.ts', import.meta.url), 'utf8');

// Returns the text of the function whose header starts with `header`, by matching braces,
// so assertions cannot pass on code that sits elsewhere in the file.
function bodyOf(src: string, header: string): string {
  const start = src.indexOf(header);
  assert.notEqual(start, -1, `missing: ${header}`);
  let depth = 0;
  for (let i = src.indexOf('{', start); i < src.length; i++) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  assert.fail(`unclosed: ${header}`);
}

test('the visibility handler goes through restart, not a bare loop call', () => {
  const onVisible = bodyOf(source, 'const onVisible = () => {');
  assert.match(onVisible, /restart\(\)/);
  assert.doesNotMatch(onVisible, /\bloop\(/);
});

test('restart bumps the generation and clears the pending timer', () => {
  // Without this, each visibility change adds a second chain that re-arms itself forever.
  const restart = bodyOf(source, 'const restart = () => {');
  assert.match(restart, /generation \+= 1;/);
  assert.match(restart, /clearTimeout\(timer\)/);
});

test('an in-flight iteration of a stale chain does not re-arm', () => {
  const loop = bodyOf(source, 'const loop = async (run: number) => {');
  assert.match(loop, /run !== generation/);
});

test('a malformed sessions answer falls back to an empty list', () => {
  assert.match(source, /Array\.isArray\(data\?\.sessions\) \? data\.sessions : \[\]/);
  assert.doesNotMatch(source, /data\.sessions \|\| \[\]/);
});
