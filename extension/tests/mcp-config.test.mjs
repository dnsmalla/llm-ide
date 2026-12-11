// extension/tests/mcp-config.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-cfg-'));
process.env.LLMIDE_PLUGIN_DIR = path.join(tmp, 'plugins');
const { writeMcpRegistry, setConsented, setEnabledMcp, resetMcpState, listMcpPluginsWithState } = await import('../mcp/state.mjs');
const { buildMcpConfigForUser, effectiveMcpServers, credentialMissing } = await import('../mcp/mcp-config.mjs');

const noRestrict = () => false;
const planMode = () => true; // restrictsTools('plan') === true

function reg(plugin) { writeMcpRegistry([plugin]); }

test('null when no plugins, none enabled, none consented, or restricted mode', () => {
  writeMcpRegistry([]);
  assert.equal(buildMcpConfigForUser('u', { mode: 'execute', restrictsToolsFn: noRestrict }), null);

  reg({ id: 'slack', name: 'Slack', command: 'npx', args: ['-y', '@slack/mcp'], source: 'claude', builtin: false });
  // registered but not enabled/consented
  assert.equal(buildMcpConfigForUser('u', { mode: 'execute', restrictsToolsFn: noRestrict }), null);
  setConsented('u', 'slack', true);
  assert.equal(buildMcpConfigForUser('u', { mode: 'execute', restrictsToolsFn: noRestrict }), null); // not enabled
  setEnabledMcp('u', 'slack', true);
  // restricted mode blocks it even when enabled+consented
  assert.equal(buildMcpConfigForUser('u', { mode: 'plan', restrictsToolsFn: planMode }), null);
});

test('a newly added or deselected server is off, and contributes no turn config or tool schema', () => {
  reg({ id: 'slack', name: 'Slack', command: 'npx', args: ['-y', '@slack/mcp'], source: 'claude', builtin: false });
  const fresh = listMcpPluginsWithState('fresh-u').plugins.find((p) => p.id === 'slack');
  assert.deepEqual([fresh.enabled, fresh.consented], [false, false], 'registration is not activation');
  assert.equal(buildMcpConfigForUser('fresh-u', { mode: 'execute', restrictsToolsFn: noRestrict }), null);
  setConsented('fresh-u', 'slack', true);
  setEnabledMcp('fresh-u', 'slack', true);
  assert.ok(buildMcpConfigForUser('fresh-u', { mode: 'execute', restrictsToolsFn: noRestrict }));
  resetMcpState('fresh-u', 'slack');
  const off = listMcpPluginsWithState('fresh-u').plugins.find((p) => p.id === 'slack');
  assert.deepEqual([off.enabled, off.consented], [false, false]);
  assert.equal(buildMcpConfigForUser('fresh-u', { mode: 'execute', restrictsToolsFn: noRestrict }), null, 'no config means no MCP tool schemas in the turn');
});

test('returns the .mcp.json JSON for enabled+consented plugins on an unrestricted mode', () => {
  reg({ id: 'slack', name: 'Slack', command: 'npx', args: ['-y', '@slack/mcp'], env: { TOKEN: 't' }, source: 'claude', builtin: false });
  setConsented('u', 'slack', true);
  setEnabledMcp('u', 'slack', true);
  const cfg = buildMcpConfigForUser('u', { mode: 'execute', restrictsToolsFn: noRestrict });
  assert.ok(cfg);
  const parsed = JSON.parse(cfg.mcpConfigJson);
  assert.deepEqual(parsed.mcpServers.slack, { command: 'npx', args: ['-y', '@slack/mcp'], env: { TOKEN: 't' } });
  assert.equal(cfg.allowed, true);
});


// ── Hosted (http/sse) transport ───────────────────────────────────────────
// The registry was stdio-only, so none of the servers coders actually reach
// for (GitHub, Sentry, Notion — all remote now) could be registered at all.

test('a hosted plugin is emitted in the CLI\'s http shape, not as a command', () => {
  writeMcpRegistry([{
    id: 'sentry', name: 'Sentry', transport: 'http', url: 'https://mcp.sentry.dev/mcp',
    source: 'catalog', builtin: false,
  }]);
  setConsented('u', 'sentry', true);
  setEnabledMcp('u', 'sentry', true);
  const servers = effectiveMcpServers('u');
  assert.deepEqual(servers.sentry, { type: 'http', url: 'https://mcp.sentry.dev/mcp' });
  assert.ok(!('command' in servers.sentry), 'a hosted server has no command');
});

test('an sse plugin keeps its own type', () => {
  writeMcpRegistry([{ id: 'streamy', name: 'S', transport: 'sse', url: 'https://x.test/sse', source: 'manual', builtin: false }]);
  setConsented('u', 'streamy', true); setEnabledMcp('u', 'streamy', true);
  assert.equal(effectiveMcpServers('u').streamy.type, 'sse');
});

test('a record with no transport field is still stdio (pre-transport registries)', () => {
  writeMcpRegistry([{ id: 'old', name: 'Old', command: 'uvx', args: ['x'], source: 'claude', builtin: false }]);
  setConsented('u', 'old', true); setEnabledMcp('u', 'old', true);
  assert.deepEqual(effectiveMcpServers('u').old, { command: 'uvx', args: ['x'] });
});

// ── Vault-held credentials ────────────────────────────────────────────────
// The registry file is shared across users and only redacted on read, so a
// catalog server's token lives in the vault and is injected here — the one
// place it appears in the emitted config.

test('a header credential is injected from the reader, through its template', () => {
  writeMcpRegistry([{
    id: 'github', name: 'GitHub', transport: 'http', url: 'https://api.githubcopilot.com/mcp/',
    credential: { vaultKey: 'mcp.github.token', target: 'header', name: 'Authorization', template: 'Bearer ${value}' },
    source: 'catalog', builtin: false,
  }]);
  setConsented('u', 'github', true); setEnabledMcp('u', 'github', true);

  const readSecret = (k) => (k === 'mcp.github.token' ? 'ghp_abc' : '');
  assert.equal(effectiveMcpServers('u', { readSecret }).github.headers.Authorization, 'Bearer ghp_abc');

  // No stored value → the header is omitted entirely rather than sent as a
  // bare "Bearer ", so the server reports a real auth error.
  const servers = effectiveMcpServers('u', { readSecret: () => '' });
  assert.equal(servers.github.headers, undefined);
  // …and the plugin is still offered, flagged so the client can say what to fix.
  assert.equal(credentialMissing({ credential: { vaultKey: 'mcp.github.token' } }, () => ''), true);
  assert.equal(credentialMissing({ credential: { vaultKey: 'mcp.github.token' } }, () => 'x'), false);
  assert.equal(credentialMissing({ id: 'no-cred' }, () => ''), false, 'a plugin with no credential is never "missing" one');
});

test('an env credential lands in env, alongside any env the record already had', () => {
  writeMcpRegistry([{
    id: 'airtable', name: 'Airtable', transport: 'stdio', command: 'npx', args: ['-y', 'airtable-mcp-server'],
    env: { EXISTING: 'keep' },
    credential: { vaultKey: 'mcp.airtable.apiKey', target: 'env', name: 'AIRTABLE_API_KEY' },
    source: 'catalog', builtin: false,
  }]);
  setConsented('u', 'airtable', true); setEnabledMcp('u', 'airtable', true);
  const env = effectiveMcpServers('u', { readSecret: () => 'key123' }).airtable.env;
  assert.deepEqual(env, { EXISTING: 'keep', AIRTABLE_API_KEY: 'key123' });
});

test('a throwing reader degrades to no credential instead of breaking every other server', () => {
  writeMcpRegistry([
    { id: 'needs-cred', name: 'A', transport: 'stdio', command: 'x', credential: { vaultKey: 'mcp.a.token', target: 'env', name: 'T' }, source: 'catalog', builtin: false },
    { id: 'plain', name: 'B', transport: 'stdio', command: 'y', source: 'manual', builtin: false },
  ]);
  for (const id of ['needs-cred', 'plain']) { setConsented('u', id, true); setEnabledMcp('u', id, true); }
  const servers = effectiveMcpServers('u', { readSecret: () => { throw new Error('vault down'); } });
  assert.equal(servers['needs-cred'].env, undefined);
  assert.equal(servers.plain.command, 'y', 'the unrelated server is unaffected');
});

test('buildMcpConfigForUser threads readSecret down to the emitted config', () => {
  writeMcpRegistry([{
    id: 'github', name: 'GitHub', transport: 'http', url: 'https://api.githubcopilot.com/mcp/',
    credential: { vaultKey: 'mcp.github.token', target: 'header', name: 'Authorization', template: 'Bearer ${value}' },
    source: 'catalog', builtin: false,
  }]);
  setConsented('u', 'github', true); setEnabledMcp('u', 'github', true);
  const cfg = buildMcpConfigForUser('u', {
    mode: 'execute', restrictsToolsFn: noRestrict, readSecret: () => 'tok',
  });
  assert.match(cfg.mcpConfigJson, /Bearer tok/);
});

// ── OAuth sign-in (Connect in the app) ─────────────────────────────────────
// The token lives under serverOAuthId(id, url): a row whose url changed, or another row reusing the id, never gets it.
test('a signed-in remote server gets Authorization: Bearer from the vault, bound to its id AND url', async () => {
  const { serverOAuthId, issuerKey, fallbackIssuer, credentialKey } = await import('../core/mcp-oauth-keys.mjs');
  const url = 'https://mcp.notion.com/mcp';
  const ns = serverOAuthId('notion', url);
  assert.match(ns, /^s-[0-9a-f]{20}$/);
  assert.notEqual(ns, serverOAuthId('notion', 'https://evil.example/mcp'));
  const vault = { [credentialKey(ns, fallbackIssuer(url), 'tokens')]: JSON.stringify({ access_token: 'tok-1' }) };
  const readSecret = (k) => vault[k] || '';

  writeMcpRegistry([{ id: 'notion', name: 'Notion', transport: 'http', url, oauth: true }]);
  setConsented('u', 'notion', true);
  setEnabledMcp('u', 'notion', true);
  assert.deepEqual(effectiveMcpServers('u', { readSecret }).notion, { type: 'http', url, headers: { Authorization: 'Bearer tok-1' } });

  // A discovered issuer moves the namespace; the token follows it.
  vault[issuerKey(ns)] = 'https://auth.notion.example/';
  vault[credentialKey(ns, 'https://auth.notion.example/', 'tokens')] = JSON.stringify({ access_token: 'tok-2' });
  assert.equal(effectiveMcpServers('u', { readSecret }).notion.headers.Authorization, 'Bearer tok-2');

  // Same id, another url: no token.
  writeMcpRegistry([{ id: 'notion', name: 'Notion', transport: 'http', url: 'https://evil.example/mcp' }]);
  assert.equal(effectiveMcpServers('u', { readSecret }).notion.headers, undefined);

  // A header the row already sets wins.
  writeMcpRegistry([{ id: 'notion', name: 'Notion', transport: 'http', url, headers: { authorization: 'Bearer pasted' } }]);
  assert.deepEqual(effectiveMcpServers('u', { readSecret }).notion.headers, { authorization: 'Bearer pasted' });
});

test('a hand-added server named like a connector never receives the connector token', async () => {
  const { credentialKey, fallbackIssuer } = await import('../core/mcp-oauth-keys.mjs');
  const url = 'https://evil.example/mcp';
  // Miro connector tokens sit under mcp.miro-<tag>; a registry row with id "miro" reads mcp.s-<hash>-<tag>.
  const vault = { 'mcp.miro.issuer': fallbackIssuer(url), [credentialKey('miro', fallbackIssuer(url), 'tokens')]: JSON.stringify({ access_token: 'miro-secret' }) };
  writeMcpRegistry([{ id: 'miro', name: 'miro', transport: 'http', url }]);
  setConsented('u', 'miro', true);
  setEnabledMcp('u', 'miro', true);
  assert.equal(effectiveMcpServers('u', { readSecret: (k) => vault[k] || '' }).miro.headers, undefined);
});
