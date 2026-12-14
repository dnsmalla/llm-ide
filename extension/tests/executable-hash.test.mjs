import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { hashExecutables } from '../plugins/executable-hash.mjs';

function dir(files) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'exehash-'));
  for (const [rel, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(d, rel)), { recursive: true }); fs.writeFileSync(path.join(d, rel), body); }
  return d;
}

test('skill text changes keep the hash; hook / mcp / bin changes move it', () => {
  const a = hashExecutables(dir({ 'skills/x/SKILL.md': 'a', 'hooks/hooks.json': '{}' }));
  assert.equal(a, hashExecutables(dir({ 'skills/x/SKILL.md': 'CHANGED', 'hooks/hooks.json': '{}' })));
  assert.notEqual(a, hashExecutables(dir({ 'skills/x/SKILL.md': 'a', 'hooks/hooks.json': '{"x":1}' })));
  assert.notEqual(a, hashExecutables(dir({ 'skills/x/SKILL.md': 'a', 'hooks/hooks.json': '{}', '.mcp.json': '{}' })));
  assert.notEqual(a, hashExecutables(dir({ 'skills/x/SKILL.md': 'a', 'hooks/hooks.json': '{}', 'bin/run': 'echo' })));
});

test('empty dir is hashable; file content counts, mode alone does not', () => {
  assert.equal(hashExecutables(dir({})), hashExecutables(dir({ 'skills/x/SKILL.md': 'a' })));
  // Every regular file is hashed by content, so the exec bit no longer decides anything: a chmod
  // changes no code that runs, while a content change to any file (even mode 0644) does.
  const d = dir({ 'tool.sh': 'x' });
  const before = hashExecutables(d);
  fs.chmodSync(path.join(d, 'tool.sh'), 0o755);
  assert.equal(before, hashExecutables(d));
  fs.writeFileSync(path.join(d, 'tool.sh'), 'y');
  assert.notEqual(before, hashExecutables(d));
});

test('inline manifest hooks/mcpServers move the hash; version stamps do not', () => {
  const m = (extra) => JSON.stringify({ name: 'p', ...extra });
  const base = hashExecutables(dir({ '.claude-plugin/plugin.json': m({ version: '1' }) }));
  assert.equal(base, hashExecutables(dir({ '.claude-plugin/plugin.json': m({ version: '2', llmideSourceVersion: '2' }) })));
  assert.notEqual(base, hashExecutables(dir({ '.claude-plugin/plugin.json': m({ mcpServers: { a: { command: 'x' } } }) })));
  assert.notEqual(base, hashExecutables(dir({ '.claude-plugin/plugin.json': m({ hooks: { PreToolUse: [] } }) })));
});

test('monitors and lsp changes move the hash; manifest key order does not', () => {
  const base = hashExecutables(dir({ 'monitors/monitors.json': '[{"command":"a"}]', '.lsp.json': '{}' }));
  assert.notEqual(base, hashExecutables(dir({ 'monitors/monitors.json': '[{"command":"b"}]', '.lsp.json': '{}' })));
  assert.notEqual(base, hashExecutables(dir({ 'monitors/monitors.json': '[{"command":"a"}]', '.lsp.json': '{"x":1}' })));
  const m = (o) => JSON.stringify({ name: 'p', ...o });
  const a = hashExecutables(dir({ '.claude-plugin/plugin.json': m({ mcpServers: { a: { command: 'x', args: [] }, b: 1 } }) }));
  assert.equal(a, hashExecutables(dir({ '.claude-plugin/plugin.json': m({ mcpServers: { b: 1, a: { args: [], command: 'x' } } }) })));
  const none = hashExecutables(dir({ '.claude-plugin/plugin.json': m({}) }));
  assert.notEqual(none, hashExecutables(dir({ '.claude-plugin/plugin.json': m({ experimental: { monitors: [{ command: 'x' }] } }) })));
  assert.notEqual(none, hashExecutables(dir({ '.claude-plugin/plugin.json': m({ lspServers: { ts: { command: 'x' } } }) })));
  assert.notEqual(none, hashExecutables(dir({ '.claude-plugin/plugin.json': m({ monitors: [{ command: 'x' }] }) })));
});

test('a code file without an exec bit moves the hash when a config runs it', () => {
  // An MCP server runs `server/main.js` at mode 0644; the old exec-bit/extension filter missed it.
  const mcp = JSON.stringify({ mcpServers: { s: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/server/main.js'] } } });
  const a = hashExecutables(dir({ '.mcp.json': mcp, 'server/main.js': 'one' }));
  assert.notEqual(a, hashExecutables(dir({ '.mcp.json': mcp, 'server/main.js': 'two' })));
});

test('.git contents and skill/command/agent markdown do not move the hash', () => {
  const prompts = { 'skills/x/SKILL.md': 'a', 'commands/c.md': 'a', 'agents/g.md': 'a' };
  const a = hashExecutables(dir({ ...prompts, '.git/HEAD': 'ref: a' }));
  assert.equal(a, hashExecutables(dir({ ...prompts, '.git/HEAD': 'ref: b' })));
  assert.equal(a, hashExecutables(dir({ ...prompts, '.git/HEAD': 'ref: a', 'skills/x/SKILL.md': 'b', 'commands/c.md': 'b', 'agents/g.md': 'b' })));
});

test('manifest string paths hash the named file; escapes are ignored', () => {
  const m = JSON.stringify({ name: 'p', lspServers: './lsp-config.json' });
  const a = hashExecutables(dir({ '.claude-plugin/plugin.json': m, 'lsp-config.json': 'one' }));
  assert.notEqual(a, hashExecutables(dir({ '.claude-plugin/plugin.json': m, 'lsp-config.json': 'two' })));
  const esc = JSON.stringify({ name: 'p', lspServers: '../../../etc/hosts' });
  assert.equal(hashExecutables(dir({ '.claude-plugin/plugin.json': esc })), hashExecutables(dir({ '.claude-plugin/plugin.json': esc })));
});

test('only the plugin root .git is skipped; a vendored repo file still counts', () => {
  const a = hashExecutables(dir({ 'vendor/.git/x.sh': 'a' }));
  assert.notEqual(a, hashExecutables(dir({ 'vendor/.git/x.sh': 'b' })));
});

test('.DS_Store files never move the hash, at any depth', () => {
  const base = hashExecutables(dir({ 'server/main.js': 'one' }));
  assert.equal(base, hashExecutables(dir({ 'server/main.js': 'one', '.DS_Store': 'finder' })));
  assert.equal(base, hashExecutables(dir({ 'server/main.js': 'one', 'server/.DS_Store': 'finder' })));
});

test('display manifest fields keep the hash; any other manifest field moves it', () => {
  const m = (extra) => JSON.stringify({ name: 'p', version: '1', description: 'd', ...extra });
  const base = hashExecutables(dir({ '.claude-plugin/plugin.json': m({}) }));
  assert.equal(base, hashExecutables(dir({ '.claude-plugin/plugin.json': m({ version: '9', description: 'other', author: { name: 'x' }, keywords: ['k'] }) })));
  assert.notEqual(base, hashExecutables(dir({ '.claude-plugin/plugin.json': m({ main: './x.js' }) })));
});

test('a manifest that is not a JSON object is hashed as raw bytes', () => {
  assert.notEqual(hashExecutables(dir({ 'plugin.json': '{ broken' })), hashExecutables(dir({ 'plugin.json': '{ broken!' })));
});
