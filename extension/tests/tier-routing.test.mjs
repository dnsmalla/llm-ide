// Tier routing: per-role provider + model (spec 2026-10-07-tier-routing).
//
// Pins the server half: the per-user store behind POST /kb/routing-tiers
// (normalize/validate, isolation, persistence), the resolver that turns a
// tier/feature into `{ provider, model }` or null (unset / unusable → the
// caller's default path), runClaude honouring an explicit `custom:<uuid>`
// provider, the loader's `tier:` frontmatter, and ask-subagent's precedence
// (model > tier > features.subagents > default).

import { test } from 'node:test';
import assert from 'node:assert/strict';
// Load the pinned fetch before any test swaps globalThis.fetch: its NODE_ENV=test seam honours a swap
// only when the module saw the original fetch first.
import '../server/pinned-fetch.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Readable } from 'node:stream';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';

process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY = 'b'.repeat(48);
process.env.NODE_ENV = 'test';
const tmpDb = path.join(os.tmpdir(), `_tierrouting-${process.pid}-${Math.floor(performance.now() * 1000)}.db`);
process.env.LLMIDE_DB_PATH = tmpDb;
delete process.env.ANTHROPIC_API_KEY;
delete process.env.DEEPSEEK_API_KEY;
delete process.env.OPENAI_API_KEY;
delete process.env.GOOGLE_API_KEY;
delete process.env.JEV_AI_API_KEY;

const db = await import('../kb/db.mjs');
const { registerUser } = await import('../server/users.mjs');
const { setSecret } = await import('../server/vault.mjs');
const { syncCustomProviders } = await import('../server/custom-providers.mjs');
const {
  syncTierRouting, getTierRoutingConfig, handleTierRoutingSync, _resetTierRoutingCacheForTests,
} = await import('../server/tier-routing.mjs');
const {
  resolveTier, resolveFeatureRoute, routeOpts, tierRoutingStatus, resolveAgentRoute, _setCliProbeForTests, featureTierName,
} = await import('../providers/tier-routing.mjs');
// Default: no provider CLI installed, so results never depend on this
// machine's PATH. Tests that need a CLI flip it and restore.
const cliInstalled = new Set();
_setCliProbeForTests((provider) => cliInstalled.has(provider));
const { runClaude } = await import('../providers/runtime.mjs');
const { markRouteFailed, _resetRouteHealthForTests } = await import('../providers/route-health.mjs');
const { loadPlugins } = await import('../plugins/loader.mjs');
const { askSubagent } = await import('../llm_agent/tools/handlers/ask-subagent.mjs');

let reset = false;
function freshUser() {
  if (!reset) {
    db.closeDb();
    for (const s of ['', '-wal', '-shm']) {
      try { fs.rmSync(tmpDb + s, { force: true }); } catch { /* ok */ }
    }
    reset = true;
  }
  return registerUser(db.getDb(), {
    email: `tier-${Math.floor(performance.now() * 1000)}-${Math.random().toString(36).slice(2, 6)}@ex.com`,
    password: 'CorrectHorseBattery',
  }).id;
}

function registerCustom(userId, { id = 'glm-1', isEnabled = true, seedKey = true } = {}) {
  // The vault's custom-key namespace is lowercase (the Mac lowercases the UUID).
  const vaultKey = `custom.${id.toLowerCase()}.apiKey`;
  syncCustomProviders([{
    id, name: 'GLM', baseURL: 'https://api.example.com/v1', apiKey: vaultKey,
    models: ['glm-4.6'], isOpenAICompatible: true, isEnabled,
  }], userId);
  if (seedKey) setSecret(db.getDb(), userId, vaultKey, 'sk-glm-test');
  return `custom:${id}`;
}

// ── store: normalize / validate ──────────────────────────────────────────

test('syncTierRouting keeps valid entries and drops invalid ones', () => {
  const userId = freshUser();
  syncTierRouting({
    tiers: {
      strong: { provider: 'anthropic', model: 'claude-opus-5-5' },
      standard: { provider: 'bogus', model: 'x' },                       // bad provider
      cheap: { provider: 'custom:ABC-123', model: 'glm-4.6' },
      ultra: { provider: 'anthropic', model: 'claude-opus-5-5' },        // bad tier name
    },
    features: {
      subagents: 'cheap', loop: 'standard', autoTasks: 'mega',           // bad tier ref
      quickChat: 'strong', nonsense: 'cheap',                            // bad feature name
    },
  }, userId);
  const cfg = getTierRoutingConfig(userId);
  assert.deepEqual(cfg.tiers, {
    strong: { provider: 'anthropic', model: 'claude-opus-5-5' },
    cheap: { provider: 'custom:ABC-123', model: 'glm-4.6' },
  });
  assert.deepEqual(cfg.features, { subagents: 'cheap', loop: 'standard', quickChat: 'strong' });
});

test('syncTierRouting stores image, video and decision models only when chosen', () => {
  const userId = freshUser();
  syncTierRouting({ tiers: {
    image: { provider: 'google', model: 'imagen-4.0-generate-001' },
    video: { provider: 'google', model: 'veo-3.1-fast' },
    decision: { provider: 'anthropic', model: 'claude-haiku-5-5' },
  } }, userId);
  assert.deepEqual(getTierRoutingConfig(userId).tiers, {
    image: { provider: 'google', model: 'imagen-4.0-generate-001' },
    video: { provider: 'google', model: 'veo-3.1-fast' },
    decision: { provider: 'anthropic', model: 'claude-haiku-5-5' },
  });
  // Unset stays unset: no default model is invented for any of them.
  const empty = freshUser();
  syncTierRouting({ tiers: {} }, empty);
  assert.deepEqual(getTierRoutingConfig(empty).tiers, {});
});

test('syncTierRouting rejects unsafe model ids and oversized custom ids', () => {
  const userId = freshUser();
  syncTierRouting({
    tiers: {
      strong: { provider: 'anthropic', model: 'claude opus; rm -rf' },
      standard: { provider: `custom:${'a'.repeat(101)}`, model: 'glm-4.6' },
      cheap: { provider: 'deepseek', model: 'deepseek-chat' },
    },
  }, userId);
  assert.deepEqual(getTierRoutingConfig(userId).tiers, { cheap: { provider: 'deepseek', model: 'deepseek-chat' } });
});

test('syncTierRouting keeps the SDK 1M-context suffix `[1m]` and nothing like it', () => {
  const userId = freshUser();
  syncTierRouting({
    tiers: {
      strong: { provider: 'anthropic', model: 'claude-opus-5-5[1m]' },
      standard: { provider: 'anthropic', model: 'claude-opus-5-5[2m]' },
      cheap: { provider: 'anthropic', model: 'claude-[1m]-x' },
    },
  }, userId);
  assert.deepEqual(getTierRoutingConfig(userId).tiers, { strong: { provider: 'anthropic', model: 'claude-opus-5-5[1m]' } });
});

test('syncTierRouting reports what it dropped', () => {
  const userId = freshUser();
  const dropped = [];
  syncTierRouting({
    tiers: {
      strong: { provider: 'anthropic', model: 'claude-opus-5-5' },
      standard: { provider: 'bogus', model: 'x' },
      cheap: { provider: 'anthropic', model: 'bad model' },
      ultra: { provider: 'anthropic', model: 'claude-opus-5-5' },
    },
    features: { subagents: 'strong', autoTasks: 'mega', nonsense: 'cheap' },
  }, userId, undefined, dropped);
  assert.deepEqual(dropped, [
    { entry: 'tiers.standard', reason: 'invalid_provider' },
    { entry: 'tiers.cheap', reason: 'invalid_model' },
    { entry: 'tiers.ultra', reason: 'unknown_tier' },
    { entry: 'features.autoTasks', reason: 'unknown_tier' },
    { entry: 'features.nonsense', reason: 'unknown_feature' },
  ]);
});

test('syncTierRouting tolerates garbage input (empty config, no throw)', () => {
  const userId = freshUser();
  syncTierRouting(null, userId);
  assert.deepEqual(getTierRoutingConfig(userId), { tiers: {}, features: {} });
  syncTierRouting({ tiers: 'x', features: [1, 2] }, userId);
  assert.deepEqual(getTierRoutingConfig(userId), { tiers: {}, features: {} });
});

test('config is per user and survives a cache reset (persisted in user_flags)', () => {
  const alice = freshUser();
  const bob = freshUser();
  syncTierRouting({ tiers: { cheap: { provider: 'anthropic', model: 'claude-haiku-4-5' } }, features: { internal: 'cheap' } }, alice);
  syncTierRouting({ tiers: { strong: { provider: 'openai', model: 'gpt-5' } } }, bob);
  _resetTierRoutingCacheForTests();
  assert.deepEqual(getTierRoutingConfig(alice).tiers, { cheap: { provider: 'anthropic', model: 'claude-haiku-4-5' } });
  assert.deepEqual(getTierRoutingConfig(alice).features, { internal: 'cheap' });
  assert.deepEqual(getTierRoutingConfig(bob).tiers, { strong: { provider: 'openai', model: 'gpt-5' } });
  assert.deepEqual(getTierRoutingConfig(bob).features, {});
});

// ── resolver ─────────────────────────────────────────────────────────────

test('resolveTier: unset tier → null; built-in provider → route', () => {
  const userId = freshUser();
  assert.equal(resolveTier(userId, 'strong'), null);
  syncTierRouting({ tiers: { strong: { provider: 'anthropic', model: 'claude-opus-5-5' } } }, userId);
  assert.deepEqual(resolveTier(userId, 'strong'), { provider: 'anthropic', model: 'claude-opus-5-5' });
  assert.equal(resolveTier(userId, 'cheap'), null);
  assert.equal(resolveTier(userId, 'not-a-tier'), null);
  assert.equal(resolveTier(undefined, 'strong'), null);
});

test('resolveTier: custom provider usable only when registered, enabled and keyed', () => {
  const userId = freshUser();
  syncTierRouting({ tiers: { cheap: { provider: 'custom:glm-1', model: 'glm-4.6' } } }, userId);
  assert.equal(resolveTier(userId, 'cheap'), null, 'not registered → null');

  registerCustom(userId, { isEnabled: false });
  assert.equal(resolveTier(userId, 'cheap'), null, 'disabled → null');

  syncTierRouting({ tiers: { cheap: { provider: 'custom:glm-nokey', model: 'glm-4.6' } } }, userId);
  registerCustom(userId, { id: 'glm-nokey', seedKey: false });
  assert.equal(resolveTier(userId, 'cheap'), null, 'no key → null');

  syncTierRouting({ tiers: { cheap: { provider: 'custom:glm-ok', model: 'glm-4.6' } } }, userId);
  registerCustom(userId, { id: 'glm-ok' });
  assert.deepEqual(resolveTier(userId, 'cheap'), { provider: 'custom:glm-ok', model: 'glm-4.6' });
});

test('resolveTier: deepseek without a key → null, with a key → route', () => {
  const userId = freshUser();
  syncTierRouting({ tiers: { cheap: { provider: 'deepseek', model: 'deepseek-chat' } } }, userId);
  assert.equal(resolveTier(userId, 'cheap'), null);
  setSecret(db.getDb(), userId, 'deepseek.apiKey', 'sk-ds');
  assert.deepEqual(resolveTier(userId, 'cheap'), { provider: 'deepseek', model: 'deepseek-chat' });
});

test('resolveTier: openai/google need a key OR their logged-in CLI (subscription tier)', () => {
  // Keyless openai/google run codex/gemini — now with the routed model (-m)
  // and in an isolated temp dir — so they are usable iff that CLI exists.
  const userId = freshUser();
  syncTierRouting({
    tiers: { standard: { provider: 'openai', model: 'gpt-5' }, cheap: { provider: 'google', model: 'gemini-2.5-flash' } },
  }, userId);
  assert.equal(resolveTier(userId, 'standard'), null, 'no key, no CLI');
  assert.equal(resolveTier(userId, 'cheap'), null, 'no key, no CLI');
  cliInstalled.add('openai');
  cliInstalled.add('google');
  try {
    assert.deepEqual(resolveTier(userId, 'standard'), { provider: 'openai', model: 'gpt-5' });
    assert.deepEqual(resolveTier(userId, 'cheap'), { provider: 'google', model: 'gemini-2.5-flash' });
  } finally { cliInstalled.clear(); }
  setSecret(db.getDb(), userId, 'openai.apiKey', 'sk-oa');
  setSecret(db.getDb(), userId, 'google.apiKey', 'g-key');
  assert.deepEqual(resolveTier(userId, 'standard'), { provider: 'openai', model: 'gpt-5' });
  assert.deepEqual(resolveTier(userId, 'cheap'), { provider: 'google', model: 'gemini-2.5-flash' });
});

test('resolveTier: deepseek/custom stay key-only even with every CLI installed', () => {
  const userId = freshUser();
  syncTierRouting({ tiers: { cheap: { provider: 'deepseek', model: 'deepseek-chat' } } }, userId);
  cliInstalled.add('openai'); cliInstalled.add('google'); cliInstalled.add('deepseek');
  try {
    assert.equal(resolveTier(userId, 'cheap'), null);
  } finally { cliInstalled.clear(); }
});

test('resolveTier: anthropic needs no key (CLI login is the default path anyway)', () => {
  const userId = freshUser();
  syncTierRouting({ tiers: { strong: { provider: 'anthropic', model: 'claude-opus-5-5' } } }, userId);
  assert.deepEqual(resolveTier(userId, 'strong'), { provider: 'anthropic', model: 'claude-opus-5-5' });
});

test('resolveFeatureRoute + routeOpts: feature → tier → route, fallback otherwise', () => {
  const userId = freshUser();
  assert.equal(resolveFeatureRoute(userId, 'pipeline'), null);
  assert.deepEqual(routeOpts(userId, 'pipeline'), {});
  assert.deepEqual(routeOpts(userId, 'pipeline', { model: 'm-default' }), { model: 'm-default' });

  syncTierRouting({
    tiers: { standard: { provider: 'openai', model: 'gpt-5' } },
    features: { pipeline: 'standard', internal: 'cheap' },               // cheap unset
  }, userId);
  setSecret(db.getDb(), userId, 'openai.apiKey', 'sk-oa');
  assert.deepEqual(resolveFeatureRoute(userId, 'pipeline'), { provider: 'openai', model: 'gpt-5' });
  // Routed opts carry the caller's own default for runClaude's one fallback.
  assert.deepEqual(routeOpts(userId, 'pipeline'), { provider: 'openai', model: 'gpt-5', routeFallback: {} });
  assert.deepEqual(routeOpts(userId, 'pipeline', { model: 'm-default' }),
    { provider: 'openai', model: 'gpt-5', routeFallback: { model: 'm-default' } });
  assert.equal(resolveFeatureRoute(userId, 'internal'), null, 'feature → unset tier → null');
  assert.deepEqual(routeOpts(userId, 'internal', { model: 'm-default' }), { model: 'm-default' });
  assert.deepEqual(routeOpts(undefined, 'pipeline', { model: 'x' }), { model: 'x' });
});

test('resolveTier: a keyless openai/google CLI not yet verified is unusable (cli_unverified)', () => {
  const userId = freshUser();
  syncTierRouting({ tiers: { cheap: { provider: 'openai', model: 'gpt-5' } } }, userId);
  _setCliProbeForTests(() => 'unverified');
  try {
    assert.equal(resolveTier(userId, 'cheap'), null);
    assert.deepEqual(tierRoutingStatus(userId).status.cheap, { usable: false, reason: 'cli_unverified', agentCapable: false });
  } finally { _setCliProbeForTests((provider) => cliInstalled.has(provider)); }
});

test('resolveTier: a route that just failed at runtime is skipped (cli_failed / route_failed)', () => {
  const userId = freshUser();
  syncTierRouting({ tiers: { cheap: { provider: 'openai', model: 'gpt-5' } } }, userId);
  cliInstalled.add('openai');
  try {
    assert.deepEqual(resolveTier(userId, 'cheap'), { provider: 'openai', model: 'gpt-5' });
    markRouteFailed(userId, 'openai', 'gpt-5', 'cli');
    assert.equal(resolveTier(userId, 'cheap'), null);
    assert.deepEqual(tierRoutingStatus(userId).status.cheap, { usable: false, reason: 'cli_failed', agentCapable: false });
  } finally { cliInstalled.clear(); _resetRouteHealthForTests(); }
});

test('keyless CLI routes never serve untrusted-input features (internal, pipeline); key routes and other roles do', () => {
  const userId = freshUser();
  syncTierRouting({
    tiers: { cheap: { provider: 'openai', model: 'gpt-5' }, standard: { provider: 'google', model: 'gemini-2.5-flash' } },
    features: { internal: 'cheap', pipeline: 'standard', subagents: 'cheap', quickChat: 'standard' },
  }, userId);
  cliInstalled.add('openai');
  cliInstalled.add('google');
  try {
    assert.equal(resolveFeatureRoute(userId, 'internal'), null);
    assert.equal(resolveFeatureRoute(userId, 'pipeline'), null);
    assert.deepEqual(routeOpts(userId, 'internal', { model: 'm-default' }), { model: 'm-default' });
    assert.deepEqual(resolveFeatureRoute(userId, 'subagents'), { provider: 'openai', model: 'gpt-5' });
    const st = tierRoutingStatus(userId);
    assert.deepEqual(st.featureStatus, {
      internal: { usable: false, reason: 'cli_untrusted_input' },
      pipeline: { usable: false, reason: 'cli_untrusted_input' },
      subagents: { usable: true },
      quickChat: { usable: true },
      // Agent roles are judged against the Claude engine; an unset one takes Standard (keyless gemini CLI here).
      loop: { usable: false, reason: 'not_agent_capable', tier: 'standard' },
      autoTasks: { usable: false, reason: 'not_agent_capable', tier: 'standard' },
      plan: { usable: false, reason: 'not_agent_capable', tier: 'standard' },
      review: { usable: false, reason: 'not_agent_capable', tier: 'standard' },
    });
    // With an API key the same tier is a plain HTTP completion → allowed.
    setSecret(db.getDb(), userId, 'openai.apiKey', 'sk-oa');
    assert.deepEqual(resolveFeatureRoute(userId, 'internal'), { provider: 'openai', model: 'gpt-5' });
    assert.deepEqual(tierRoutingStatus(userId).featureStatus.internal, { usable: true });
  } finally { cliInstalled.clear(); }
  // Claude's tool-less `claude -p` (keyless anthropic) is not an agent CLI.
  const u2 = freshUser();
  syncTierRouting({ tiers: { cheap: { provider: 'anthropic', model: 'claude-haiku-4-5' } }, features: { internal: 'cheap' } }, u2);
  assert.deepEqual(resolveFeatureRoute(u2, 'internal'), { provider: 'anthropic', model: 'claude-haiku-4-5' });
});

test('keyless CLI routes never serve decisions (its state is ticket text / test output)', () => {
  const userId = freshUser();
  syncTierRouting({
    tiers: { cheap: { provider: 'openai', model: 'gpt-5' }, standard: { provider: 'google', model: 'gemini-2.5-flash' } },
    features: { decisions: 'cheap', subagents: 'standard' },
  }, userId);
  cliInstalled.add('openai');
  cliInstalled.add('google');
  try {
    assert.equal(resolveFeatureRoute(userId, 'decisions'), null);
    assert.deepEqual(routeOpts(userId, 'decisions', { model: 'm-default' }), { model: 'm-default' });
    assert.deepEqual(tierRoutingStatus(userId).featureStatus, {
      decisions: { usable: false, reason: 'cli_untrusted_input' },
      subagents: { usable: true },
      loop: { usable: false, reason: 'not_agent_capable', tier: 'standard' },
      autoTasks: { usable: false, reason: 'not_agent_capable', tier: 'standard' },
      plan: { usable: false, reason: 'not_agent_capable', tier: 'standard' },
      review: { usable: false, reason: 'not_agent_capable', tier: 'standard' },
    });
    setSecret(db.getDb(), userId, 'openai.apiKey', 'sk-oa');
    assert.deepEqual(resolveFeatureRoute(userId, 'decisions'), { provider: 'openai', model: 'gpt-5' });
    assert.deepEqual(tierRoutingStatus(userId).featureStatus.decisions, { usable: true });
  } finally { cliInstalled.clear(); }
});

test('tierRoutingStatus: featureStatus carries the tier\'s own reason for an unusable tier', () => {
  const userId = freshUser();
  syncTierRouting({ tiers: { cheap: { provider: 'deepseek', model: 'deepseek-chat' } }, features: { loop: 'cheap', subagents: 'strong' } }, userId);
  assert.deepEqual(tierRoutingStatus(userId).featureStatus, {
    loop: { usable: false, reason: 'no_key', tier: 'cheap' },
    subagents: { usable: false, reason: 'unset' },
    autoTasks: { usable: false, reason: 'unset', tier: 'standard' },
    plan: { usable: false, reason: 'unset', tier: 'standard' },
    review: { usable: false, reason: 'unset', tier: 'standard' },
  });
});

// ── HTTP handler ─────────────────────────────────────────────────────────

function fakeReq(method, body) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]);
  req.method = method;
  req.headers = { 'content-type': 'application/json' };
  return req;
}
function fakeRes() {
  const res = { status: null, body: null, headers: {} };
  res.writeHead = (s, h) => { res.status = s; Object.assign(res.headers, h || {}); return res; };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.end = (b) => { res.body = b ? JSON.parse(String(b)) : null; };
  return res;
}

test('POST /kb/routing-tiers stores the config and answers { success: true }', async () => {
  const userId = freshUser();
  const res = fakeRes();
  await handleTierRoutingSync(fakeReq('POST', {
    tiers: { cheap: { provider: 'anthropic', model: 'claude-haiku-4-5' } },
    features: { subagents: 'cheap' },
  }), res, userId);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { success: true, dropped: [] });
  assert.deepEqual(getTierRoutingConfig(userId).features, { subagents: 'cheap' });
});

test('POST /kb/routing-tiers rejects a non-object body and other methods', async () => {
  const userId = freshUser();
  const bad = fakeRes();
  await handleTierRoutingSync(fakeReq('POST', '[1,2]'), bad, userId);
  assert.equal(bad.status, 400);
  const wrong = fakeRes();
  await handleTierRoutingSync(fakeReq('GET'), wrong, userId);
  assert.equal(wrong.status, 405);
});

test('POST /kb/routing-tiers answers the entries it dropped', async () => {
  const userId = freshUser();
  const res = fakeRes();
  await handleTierRoutingSync(fakeReq('POST', {
    tiers: { cheap: { provider: 'bogus', model: 'x' } }, features: { loop: 'cheap' },
  }), res, userId);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { success: true, dropped: [{ entry: 'tiers.cheap', reason: 'invalid_provider' }] });
});

test('POST /kb/routing-tiers: oversized body → 413, other read failures → 400', async () => {
  const userId = freshUser();
  const big = fakeRes();
  await handleTierRoutingSync(fakeReq('POST', 'x'.repeat(30_000)), big, userId);
  assert.equal(big.status, 413);
  assert.equal(big.body.error.code, 'BODY_TOO_LARGE');

  const broken = new Readable({ read() { this.destroy(new Error('socket hang up')); } });
  broken.method = 'POST';
  broken.headers = {};
  const res = fakeRes();
  await handleTierRoutingSync(broken, res, userId);
  assert.equal(res.status, 400);
  assert.notEqual(res.body.error.code, 'BODY_TOO_LARGE');
});

// ── GET /kb/routing-tiers status ─────────────────────────────────────────

test('tierRoutingStatus: config + per-tier usability with the resolver\'s reasons', () => {
  const userId = freshUser();
  registerCustom(userId, { id: 'glm-st' });
  syncTierRouting({
    tiers: {
      strong: { provider: 'anthropic', model: 'claude-opus-5-5' },
      standard: { provider: 'openai', model: 'gpt-5' },                  // no key
      cheap: { provider: 'custom:glm-st', model: 'glm-4.6' },             // keyed, no Anthropic door
    },
    features: { loop: 'cheap', subagents: 'standard' },
  }, userId);
  const st = tierRoutingStatus(userId);
  assert.deepEqual(st.tiers, getTierRoutingConfig(userId).tiers);
  assert.deepEqual(st.features, { loop: 'cheap', subagents: 'standard' });
  assert.deepEqual(st.status.strong, { usable: true, agentCapable: true, via: 'cli' });
  assert.deepEqual(st.status.standard, { usable: false, reason: 'no_key_or_cli', agentCapable: false });
  assert.deepEqual(st.status.cheap, { usable: true, agentCapable: false, agentReason: 'not_agent_capable', via: 'key' });
});

test('tierRoutingStatus: `via` says whether a usable tier runs on an API key or the logged-in CLI', () => {
  const userId = freshUser();
  syncTierRouting({
    tiers: {
      strong: { provider: 'anthropic', model: 'claude-opus-5-5' },
      standard: { provider: 'openai', model: 'gpt-5' },
      cheap: { provider: 'google', model: 'gemini-2.5-flash' },
    },
  }, userId);
  cliInstalled.add('openai');
  cliInstalled.add('google');
  try {
    let st = tierRoutingStatus(userId);
    assert.deepEqual(st.status.standard, { usable: true, agentCapable: false, agentReason: 'not_agent_capable', via: 'cli' });
    assert.deepEqual(st.status.cheap, { usable: true, agentCapable: false, agentReason: 'not_agent_capable', via: 'cli' });
    assert.equal(st.status.strong.via, 'cli');
    setSecret(db.getDb(), userId, 'openai.apiKey', 'sk-oa');
    setSecret(db.getDb(), userId, 'claude.apiKey', 'sk-ant-test');
    st = tierRoutingStatus(userId);
    assert.equal(st.status.standard.via, 'key', 'a key wins over the CLI (runClaude tries the key first)');
    assert.equal(st.status.strong.via, 'key');
    assert.equal(st.status.cheap.via, 'cli');
  } finally { cliInstalled.clear(); }
});

test('tierRoutingStatus: unset tiers, missing custom provider, Anthropic-door custom provider', () => {
  const userId = freshUser();
  syncCustomProviders([{
    id: 'zai', name: 'Z', baseURL: 'https://api.example.com/v1', apiKey: 'custom.zai.apiKey',
    anthropicBaseURL: 'https://api.example.com/anthropic', models: ['glm-4.6'], isOpenAICompatible: true, isEnabled: true,
  }], userId);
  setSecret(db.getDb(), userId, 'custom.zai.apiKey', 'sk-z');
  syncTierRouting({
    tiers: {
      standard: { provider: 'custom:zai', model: 'glm-4.6' },
      cheap: { provider: 'custom:gone', model: 'glm-4.6' },
    },
  }, userId);
  const st = tierRoutingStatus(userId);
  assert.deepEqual(st.status.strong, { usable: false, reason: 'unset', agentCapable: false });
  assert.deepEqual(st.status.standard, { usable: true, agentCapable: true, via: 'key' });
  assert.deepEqual(st.status.cheap, { usable: false, reason: 'not_found', agentCapable: false });
});

test('resolveAgentRoute: role tier, else Standard, only when the Claude engine can run it', () => {
  const userId = freshUser();
  // Standard on an OpenAI-only custom provider (no Anthropic door): usable for chat, not for the agent engine.
  const openaiOnly = registerCustom(userId, { id: 'ds-1' });
  syncTierRouting({
    tiers: {
      strong: { provider: 'anthropic', model: 'claude-opus-5-5' },
      standard: { provider: openaiOnly, model: 'glm-4.6' },
      cheap: { provider: 'anthropic', model: 'claude-haiku-5-5' },
    },
  }, userId);
  // Unset role → Standard, which cannot run on the engine → null (the SDK default).
  assert.equal(resolveAgentRoute(userId, 'loop'), null);
  const st = tierRoutingStatus(userId);
  assert.deepEqual(st.featureStatus.loop, { usable: false, reason: 'not_agent_capable', tier: 'standard' });

  // A role set to a usable Anthropic tier is honoured, per role.
  syncTierRouting({ ...getTierRoutingConfig(userId), features: { loop: 'strong', autoTasks: 'cheap' } }, userId);
  assert.deepEqual(resolveAgentRoute(userId, 'loop'), { provider: 'anthropic', model: 'claude-opus-5-5', tier: 'strong' });
  assert.deepEqual(resolveAgentRoute(userId, 'autoTasks'), { provider: 'anthropic', model: 'claude-haiku-5-5', tier: 'cheap' });
  assert.deepEqual(tierRoutingStatus(userId).featureStatus.loop, { usable: true, tier: 'strong' });

  // Unset role with an Anthropic Standard → Standard. Non-agent features are refused.
  syncTierRouting({ tiers: { standard: { provider: 'anthropic', model: 'claude-sonnet-5-5' } } }, userId);
  assert.deepEqual(resolveAgentRoute(userId, 'autoTasks'), { provider: 'anthropic', model: 'claude-sonnet-5-5', tier: 'standard' });
  assert.equal(resolveAgentRoute(userId, 'internal'), null);
  // Nothing configured → null.
  syncTierRouting({}, userId);
  assert.equal(resolveAgentRoute(userId, 'loop'), null);
  assert.deepEqual(tierRoutingStatus(userId).featureStatus.loop, { usable: false, reason: 'unset', tier: 'standard' });
});

// ── runClaude honours an explicit custom:<uuid> provider ─────────────────

test('runClaude: explicit custom:<uuid> provider dispatches to that provider', async () => {
  const userId = freshUser();
  const pid = registerCustom(userId, { id: 'Glm-UPPER-1' });
  const original = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return {
      ok: true, status: 200, headers: new Map(),
      json: async () => ({ choices: [{ message: { content: 'glm-reply' } }] }),
      text: async () => '{}',
    };
  };
  try {
    // `glm-4.6` is not prefix-routable: without the explicit provider being
    // honoured this would never reach the custom provider's base URL.
    const out = await runClaude('hi', { userId, model: 'glm-4.6', provider: pid });
    assert.equal(out, 'glm-reply');
    assert.equal(urls.length, 1);
    assert.match(urls[0], /api\.example\.com\/v1\/chat\/completions/);
  } finally { globalThis.fetch = original; }
});

test('runClaude: explicit custom:<uuid> honoured for a NON-tier caller too (claude-* model, composer path)', async () => {
  // resolveClaudeCall is shared by every runClaude caller, not just tier
  // routes: a composer chat on a custom provider whose model id happens to
  // look like Claude must still go to that provider, not Anthropic.
  const userId = freshUser();
  const pid = registerCustom(userId, { id: 'plain-chat' });
  const original = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return {
      ok: true, status: 200, headers: new Map(),
      json: async () => ({ choices: [{ message: { content: 'custom-reply' } }] }),
      text: async () => '{}',
    };
  };
  try {
    const out = await runClaude('hi', { userId, model: 'claude-sonnet-4-5', provider: pid });
    assert.equal(out, 'custom-reply');
    assert.equal(urls.length, 1);
    assert.match(urls[0], /api\.example\.com\/v1\/chat\/completions/);
  } finally { globalThis.fetch = original; }
});

test('runClaude: an unrunnable custom/deepseek provider throws code PROVIDER_UNAVAILABLE', async () => {
  // Tagged so /code-assist can answer a narrow 400 the Mac's replay retries
  // without the route — instead of a generic 502 it must never retry on.
  const userId = freshUser();
  await assert.rejects(runClaude('hi', { userId, model: 'glm-4.6', provider: 'custom:missing' }),
    (err) => err.code === 'PROVIDER_UNAVAILABLE' && /not found/.test(err.message));
  await assert.rejects(runClaude('hi', { userId, model: 'deepseek-chat', provider: 'deepseek' }),
    (err) => err.code === 'PROVIDER_UNAVAILABLE');
});

test('runClaude: keyless openai/google run their CLI WITH the routed model and meter only a model that was passed', async () => {
  // Subscription tiers: the routed cheap model must actually reach the CLI
  // (-m), and the ledger must never name a model the CLI was not told to run.
  const userId = freshUser();
  const ledger = () => db.getDb().prepare(
    'SELECT provider, model, source FROM usage_ledger WHERE user_id = ? ORDER BY id').all(userId);
  process.env.LLMIDE_OPENAI_CLI = 'echo';
  process.env.LLMIDE_GOOGLE_CLI = 'echo';
  try {
    const oa = await runClaude('hi', { userId, model: 'gpt-5-mini', provider: 'openai' });
    assert.match(oa, /^exec --skip-git-repo-check -C \S+ -m gpt-5-mini -s read-only -- hi$/);
    const gg = await runClaude('hi', { userId, model: 'gemini-2.5-flash', provider: 'google' });
    assert.equal(gg, '-m gemini-2.5-flash --prompt=hi');
    // An id the CLI guard refuses is omitted from argv AND from the ledger.
    const bad = await runClaude('hi', { userId, model: 'gemini 2.5', provider: 'google' });
    assert.equal(bad, '--prompt=hi');
  } finally {
    delete process.env.LLMIDE_OPENAI_CLI;
    delete process.env.LLMIDE_GOOGLE_CLI;
  }
  assert.deepEqual(ledger(), [
    { provider: 'openai', model: 'gpt-5-mini', source: 'cli' },
    { provider: 'google', model: 'gemini-2.5-flash', source: 'cli' },
    { provider: 'google', model: 'cli-default', source: 'cli' },
  ]);
});

// A fake CLI that counts its invocations and exits 1 with nothing printed
// (the broken / logged-out shape).
function brokenCli() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'brokencli-'));
  const bin = path.join(dir, 'cli');
  writeFileSync(bin, `#!/bin/sh\necho x >> "${dir}/calls"\necho "Error: spawn /opt/x/codex ENOENT" >&2\nexit 1\n`, { mode: 0o755 });
  const calls = () => { try { return fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n').length; } catch { return 0; } };
  return { bin, calls, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function mockAnthropic(text = 'default-reply') {
  const original = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), body: JSON.parse(init?.body || '{}') });
    return {
      ok: true, status: 200, headers: new Map(),
      json: async () => ({ content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 } }),
      text: async () => '{}',
    };
  };
  return { seen, restore: () => { globalThis.fetch = original; } };
}

test('runClaude: a routed provider that fails falls back ONCE to the caller default; the next call skips it', async () => {
  _resetRouteHealthForTests();
  const userId = freshUser();
  setSecret(db.getDb(), userId, 'claude.apiKey', 'sk-ant-test');   // the default path = Anthropic HTTP (mocked)
  const cli = brokenCli();
  const api = mockAnthropic();
  process.env.LLMIDE_OPENAI_CLI = cli.bin;
  try {
    const opts = { userId, model: 'gpt-5', provider: 'openai', routeFallback: { model: 'claude-haiku-4-5' } };
    assert.equal(await runClaude('hi', opts), 'default-reply');
    assert.equal(cli.calls(), 1, 'the routed CLI was tried once');
    assert.equal(api.seen.length, 1);
    assert.equal(api.seen[0].body.model, 'claude-haiku-5-5', 'fallback ran the caller\'s default model (a retired id runs as its successor)');
    // A JSON-retry (same opts) goes straight to the default — no second CLI spawn.
    assert.equal(await runClaude('hi again', opts), 'default-reply');
    assert.equal(cli.calls(), 1);
    assert.equal(api.seen.length, 2);
    assert.equal(tierRoutingStatusFor(userId, 'openai'), 'cli_failed');
  } finally {
    delete process.env.LLMIDE_OPENAI_CLI;
    api.restore();
    cli.cleanup();
    _resetRouteHealthForTests();
  }
});

function tierRoutingStatusFor(userId, provider) {
  syncTierRouting({ tiers: { cheap: { provider, model: 'gpt-5' } } }, userId);
  cliInstalled.add(provider);
  try { return tierRoutingStatus(userId).status.cheap.reason; } finally { cliInstalled.clear(); }
}

test('runClaude: no route fallback without routeFallback or on abort', async () => {
  _resetRouteHealthForTests();
  const userId = freshUser();
  setSecret(db.getDb(), userId, 'claude.apiKey', 'sk-ant-test');
  const cli = brokenCli();
  const api = mockAnthropic();
  process.env.LLMIDE_OPENAI_CLI = cli.bin;
  try {
    // An explicit (non-routed) provider pick fails as before — tagged so
    // /code-assist answers the 400 the Mac retries without its route.
    await assert.rejects(runClaude('hi', { userId, model: 'gpt-5', provider: 'openai' }),
      (err) => err.code === 'PROVIDER_UNAVAILABLE');
    assert.equal(api.seen.length, 0);
    // …and that can't-run failure marked the provider broken for this user.
    assert.equal(tierRoutingStatusFor(userId, 'openai'), 'cli_failed');
    _resetRouteHealthForTests();
    // Aborted request: never retried on the default.
    const ctl = new AbortController();
    ctl.abort();
    await assert.rejects(runClaude('hi', { userId, model: 'gpt-5', provider: 'openai', signal: ctl.signal,
      routeFallback: { model: 'claude-haiku-4-5' } }));
    assert.equal(api.seen.length, 0);
  } finally {
    delete process.env.LLMIDE_OPENAI_CLI;
    api.restore();
    cli.cleanup();
    _resetRouteHealthForTests();
  }
});

test('runClaude: a content-related 4xx from a routed key provider is NOT retried on the default', async () => {
  _resetRouteHealthForTests();
  const userId = freshUser();
  setSecret(db.getDb(), userId, 'openai.apiKey', 'sk-oa');
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return { ok: false, status: 400, headers: new Map(), json: async () => ({}), text: async () => '{"error":{"message":"context_length_exceeded"}}' };
  };
  try {
    await assert.rejects(runClaude('hi', { userId, model: 'gpt-5', provider: 'openai', routeFallback: {} }), /HTTP 400/);
    assert.equal(calls, 1, 'no fallback call');
  } finally { globalThis.fetch = original; _resetRouteHealthForTests(); }
});

// A routed OpenAI-key provider whose HTTP endpoint answers `respond`, and
// the default path on a mocked Anthropic user key. Returns what each saw.
function mockRoutedAndDefault(respond) {
  const original = globalThis.fetch;
  const seen = { openai: 0, anthropic: [] };
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('openai.com')) { seen.openai += 1; return respond(); }
    seen.anthropic.push(JSON.parse(init?.body || '{}'));
    return {
      ok: true, status: 200, headers: new Map(),
      json: async () => ({ content: [{ type: 'text', text: '{"gist":"g","tldr":["t"],"full":"f","category":"other","noteWorthy":false}' }], usage: {} }),
      text: async () => '{}',
    };
  };
  return { seen, restore: () => { globalThis.fetch = original; } };
}
const httpRes = (status, body = '{}') => ({ ok: false, status, headers: new Map(), json: async () => JSON.parse(body), text: async () => body });

function routedUser() {
  const userId = freshUser();
  setSecret(db.getDb(), userId, 'claude.apiKey', 'sk-ant-test');
  setSecret(db.getDb(), userId, 'openai.apiKey', 'sk-oa');
  syncTierRouting({ tiers: { cheap: { provider: 'openai', model: 'gpt-5-mini' } }, features: { internal: 'cheap' } }, userId);
  return userId;
}

test('route fallback: a TRANSIENT failure (network / 429 / 5xx) falls back but blacklists only ~60 s', async () => {
  _resetRouteHealthForTests();
  const userId = routedUser();
  const m = mockRoutedAndDefault(() => { throw new TypeError('fetch failed'); });
  try {
    const out = await runClaude('hi', { userId, ...routeOpts(userId, 'internal', { model: 'claude-haiku-4-5' }) });
    assert.match(out, /gist/);
    assert.equal(m.seen.anthropic.length, 1, 'answered on the default');
    const st = tierRoutingStatus(userId).status.cheap;
    assert.equal(st.reason, 'route_failed');
    const { routeFailure } = await import('../providers/route-health.mjs');
    assert.equal(routeFailure(userId, 'openai', 'gpt-5-mini', { now: Date.now() + 61_000 }), null, 'short TTL');
  } finally { m.restore(); _resetRouteHealthForTests(); }
});

test('route fallback: a BROKEN route (401) is skipped ~10 min, for that model only', async () => {
  _resetRouteHealthForTests();
  const userId = routedUser();
  const m = mockRoutedAndDefault(() => httpRes(401, '{"error":{"message":"bad key"}}'));
  try {
    await runClaude('hi', { userId, ...routeOpts(userId, 'internal', { model: 'claude-haiku-4-5' }) });
    const { routeFailure } = await import('../providers/route-health.mjs');
    assert.equal(routeFailure(userId, 'openai', 'gpt-5-mini', { now: Date.now() + 5 * 60_000 }), 'route_failed');
    assert.equal(routeFailure(userId, 'openai', 'gpt-5', { now: Date.now() }), null, 'other models of the provider unaffected');
  } finally { m.restore(); _resetRouteHealthForTests(); }
});

test('route fallback: a usage pause on the ROUTED provider uses the default; unrouted it still stops', async () => {
  _resetRouteHealthForTests();
  const userId = routedUser();
  const { setLimits, flagQuota, getLimits } = await import('../kb/usage.mjs');
  const m = mockRoutedAndDefault(() => httpRes(500));
  try {
    // Every model in the user's openai chain is quota-flagged → paused.
    assert.equal(setLimits(db.getDb(), userId, { openai: [{ model: 'gpt-5-mini', limit_value: 10, unit: 'runs', window_kind: 'daily' }] }).ok, true);
    for (const lim of getLimits(db.getDb(), userId, { provider: 'openai' }).chains.openai || []) {
      flagQuota(db.getDb(), userId, 'openai', lim.model);
    }
    await assert.rejects(runClaude('hi', { userId, model: 'gpt-5-mini', provider: 'openai' }), (err) => err.usagePaused === true);
    const out = await runClaude('hi', { userId, ...routeOpts(userId, 'internal', { model: 'claude-haiku-4-5' }) });
    assert.match(out, /gist/);
    assert.equal(m.seen.openai, 0, 'the paused provider was never called');
  } finally { m.restore(); _resetRouteHealthForTests(); }
});

test('routeFailureClass: hang-breaker kills and content 4xx never fall back; pauses fall back without a blacklist', async () => {
  const { routeFailureClass } = await import('../providers/runtime.mjs');
  assert.equal(routeFailureClass({ killed: true, message: 'codex timed out' }), null);
  assert.equal(routeFailureClass({ name: 'AbortError' }), null);
  assert.equal(routeFailureClass({ status: 400, message: 'HTTP 400: context_length_exceeded' }), null);
  assert.equal(routeFailureClass({ usagePaused: true }), 'paused');
  assert.equal(routeFailureClass({ status: 429 }), 'transient');
  assert.equal(routeFailureClass({ status: 503 }), 'transient');
  assert.equal(routeFailureClass(new TypeError('fetch failed')), 'transient');
  assert.equal(routeFailureClass({ status: 401 }), 'broken');
  assert.equal(routeFailureClass({ code: 'PROVIDER_UNAVAILABLE', cliCantRun: true }), 'broken');
  assert.equal(routeFailureClass({ code: 'MODEL_REJECTED', status: 400 }), 'broken');
});

test('Anthropic user-key path: a content 400 carries .status, so a routed call does NOT fall back on it', async () => {
  _resetRouteHealthForTests();
  const userId = freshUser();
  setSecret(db.getDb(), userId, 'claude.apiKey', 'sk-ant-test');
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return httpRes(400, '{"error":{"message":"prompt is malformed"}}'); };
  try {
    await assert.rejects(runClaude('hi', { userId, model: 'claude-opus-5-5', provider: 'anthropic', routeFallback: { model: 'claude-haiku-4-5' } }),
      (err) => err.status === 400);
    assert.equal(calls, 1, 'no fallback call');
  } finally { globalThis.fetch = original; _resetRouteHealthForTests(); }
});

test('summarize / email-classify report the model that actually answered after a route fallback', async () => {
  _resetRouteHealthForTests();
  const userId = routedUser();
  const { summarizeTranscript } = await import('../agents/summarize.mjs');
  const { classifyEmail } = await import('../agents/email-classify.mjs');
  const m = mockRoutedAndDefault(() => httpRes(401));
  try {
    const sum = await summarizeTranscript({ userId, transcript: 'A: hi', title: 't', language: 'en' });
    assert.notEqual(sum.model, 'gpt-5-mini', 'not the routed model that failed');
    assert.equal(sum.model, m.seen.anthropic[0].model, 'the model the default call sent');
    _resetRouteHealthForTests();
    const em = await classifyEmail({ userId, subject: 's', from: 'a@b.c', body: 'hello', language: 'en' });
    assert.notEqual(em.model, 'gpt-5-mini');
  } finally { m.restore(); _resetRouteHealthForTests(); }
});

test('runClaude onModel: second arg names the provider + model that ran, incl. a fallback with no default model', async () => {
  _resetRouteHealthForTests();
  const userId = routedUser();
  const m = mockRoutedAndDefault(() => httpRes(401));
  try {
    const seen = [];
    await runClaude('hi', { userId, model: 'gpt-5-mini', provider: 'openai', routeFallback: { model: undefined },
      onModel: (model, ran) => seen.push({ model, ran }) });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].model, undefined, 'first arg unchanged: the fallback model as given');
    assert.equal(seen[0].ran.provider, 'anthropic', 'the default ran on anthropic, not the routed openai');
    assert.equal(seen[0].ran.model, m.seen.anthropic[0].model, 'the model the default call actually sent');
  } finally { m.restore(); _resetRouteHealthForTests(); }
});

// ── loader: `tier:` frontmatter ──────────────────────────────────────────

test('loader parses subagent `tier:` and drops an invalid one', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'tier-loader-'));
  const dir = path.join(root, 'example');
  mkdirSync(path.join(dir, 'agents'), { recursive: true });
  writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({ name: 'example', version: '0.1.0', displayName: 'E', description: 't' }));
  writeFileSync(path.join(dir, 'agents', 'cheapo.md'), '---\ndescription: c\ntier: cheap\n---\nBody.');
  writeFileSync(path.join(dir, 'agents', 'weird.md'), '---\ndescription: w\ntier: platinum\n---\nBody.');
  try {
    const { plugins } = loadPlugins({ pluginDir: root });
    const subs = plugins.get('example').subagents;
    assert.equal(subs.cheapo.tier, 'cheap');
    assert.equal(subs.weird.tier, undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// ── ask-subagent precedence ──────────────────────────────────────────────

function captureClaude() {
  const calls = [];
  const fn = async (_prompt, opts) => {
    calls.push({ model: opts?.model, provider: opts?.provider });
    fn.fallbacks.push(opts?.routeFallback);
    return 'ok';
  };
  fn.calls = calls;
  fn.fallbacks = [];
  return fn;
}

function subCtx(sub, { tiers = {}, features = {} } = {}) {
  const runClaude = captureClaude();
  return {
    runClaude,
    ctx: {
      runClaude, kb: null, userId: 'u-1', internalSkillsBase: '',
      defaultModel: 'default-model',
      subagents: new Map([['s', { systemPrompt: 'sys', allowedTools: [], maxIterations: 1, pluginName: 't', ...sub }]]),
      resolveTier: (tier) => tiers[tier] ?? null,
      resolveFeatureRoute: (feature) => (features[feature] ? (tiers[features[feature]] ?? null) : null),
    },
  };
}

const TIERS = {
  strong: { provider: 'anthropic', model: 'claude-opus-5-5' },
  cheap: { provider: 'custom:glm', model: 'glm-4.6' },
};

test('ask-subagent: frontmatter model wins over tier and feature', async () => {
  const { runClaude, ctx } = subCtx({ model: 'claude-haiku-4-5', tier: 'strong' }, { tiers: TIERS, features: { subagents: 'cheap' } });
  await askSubagent({ name: 's', question: 'q' }, ctx);
  assert.deepEqual(runClaude.calls[0], { model: 'claude-haiku-4-5', provider: undefined });
});

test('ask-subagent: subagent tier wins over features.subagents', async () => {
  const { runClaude, ctx } = subCtx({ tier: 'strong' }, { tiers: TIERS, features: { subagents: 'cheap' } });
  await askSubagent({ name: 's', question: 'q' }, ctx);
  assert.deepEqual(runClaude.calls[0], { model: 'claude-opus-5-5', provider: 'anthropic' });
  // A routed hop carries today's default for runClaude's one fallback.
  assert.deepEqual(runClaude.fallbacks[0], { model: 'default-model' });
});

test('ask-subagent: unusable subagent tier falls through to features.subagents', async () => {
  const { runClaude, ctx } = subCtx({ tier: 'standard' }, { tiers: TIERS, features: { subagents: 'cheap' } });
  await askSubagent({ name: 's', question: 'q' }, ctx);
  assert.deepEqual(runClaude.calls[0], { model: 'glm-4.6', provider: 'custom:glm' });
});

test('ask-subagent: nothing routed → today\'s default model, no provider', async () => {
  const { runClaude, ctx } = subCtx({}, { tiers: TIERS });
  await askSubagent({ name: 's', question: 'q' }, ctx);
  assert.deepEqual(runClaude.calls[0], { model: 'default-model', provider: undefined });
  assert.equal(runClaude.fallbacks[0], undefined, 'unrouted → no fallback marker');
});

test('ask-subagent: no resolvers on ctx (older callers) → default model', async () => {
  const { runClaude, ctx } = subCtx({ tier: 'cheap' });
  delete ctx.resolveTier;
  delete ctx.resolveFeatureRoute;
  await askSubagent({ name: 's', question: 'q' }, ctx);
  assert.deepEqual(runClaude.calls[0], { model: 'default-model', provider: undefined });
});

// ── internal helpers: features.internal replaces their default model ─────

const { summarizeTranscript } = await import('../agents/summarize.mjs');
const { classifyEmail } = await import('../agents/email-classify.mjs');
const { classifyConnectorItem } = await import('../agents/connector-classify.mjs');
const { draftQuestion } = await import('../agents/agent-prompt.mjs');

function capturing(reply) {
  const calls = [];
  const fn = async (_p, opts) => { calls.push({ model: opts?.model, provider: opts?.provider }); return reply; };
  fn.calls = calls;
  return fn;
}

const SUMMARY_JSON = JSON.stringify({ gist: 'g', tldr: ['a'], full: '## Summary\n', actions: [], decisions: [], blockers: [] });
const CLASSIFY_JSON = JSON.stringify({ category: 'other', noteWorthy: false, summary: '', todos: [] });
const QUESTION_JSON = JSON.stringify({ shouldAsk: false, question: '', score: 0, planTaskId: null, reason: 'r' });

async function runInternalHelpers(userId) {
  const sum = capturing(SUMMARY_JSON);
  const summary = await summarizeTranscript({ transcript: 't', title: 'T', language: 'en', userId, _runClaude: sum });
  const email = capturing(CLASSIFY_JSON);
  const emailOut = await classifyEmail({ subject: 's', from: 'a@b.c', date: '2026-07-04T09:00:00Z', body: 'b', userId, _runClaude: email });
  const conn = capturing(CLASSIFY_JSON);
  await classifyConnectorItem({ userId, source: 'Miro', title: 't', date: '2026-08-01', text: 'x', _runClaude: conn });
  const q = capturing(QUESTION_JSON);
  await draftQuestion({
    plan: { title: 'p', goal: 'g', tasks: [] },
    transcriptWindow: [{ speaker: 'A', text: 'hello', ts: Date.now() }],
    userId, _runClaude: q,
  });
  return { calls: [sum.calls[0], email.calls[0], conn.calls[0], q.calls[0]], summary, emailOut };
}

test('internal helpers use the features.internal route when it resolves', async () => {
  const userId = freshUser();
  syncTierRouting({
    tiers: { cheap: { provider: 'openai', model: 'gpt-5-mini' } },
    features: { internal: 'cheap' },
  }, userId);
  setSecret(db.getDb(), userId, 'openai.apiKey', 'sk-oa');
  const { calls, summary, emailOut } = await runInternalHelpers(userId);
  for (const c of calls) assert.deepEqual(c, { model: 'gpt-5-mini', provider: 'openai' });
  assert.equal(summary.model, 'gpt-5-mini', 'reported model is the one that ran');
  assert.equal(emailOut.model, 'gpt-5-mini');
});

test('internal helpers keep their default model when internal is not routed', async () => {
  const userId = freshUser();
  syncTierRouting({ tiers: { cheap: { provider: 'openai', model: 'gpt-5-mini' } } }, userId);
  const { calls } = await runInternalHelpers(userId);
  for (const c of calls) {
    assert.equal(c.provider, undefined, 'no provider forced on the default path');
    assert.notEqual(c.model, 'gpt-5-mini');
  }
});

// ── decision-only provider (jev) + the `decisions` feature (API v73) ─────

test('syncTierRouting accepts a jev tier and the decisions feature', () => {
  const userId = freshUser();
  const dropped = [];
  syncTierRouting({
    tiers: { cheap: { provider: 'jev', model: 'jev-latest' } },
    features: { decisions: 'cheap' },
  }, userId, db.getDb(), dropped);
  assert.deepEqual(dropped, []);
  const cfg = getTierRoutingConfig(userId);
  assert.deepEqual(cfg.tiers, { cheap: { provider: 'jev', model: 'jev-latest' } });
  assert.deepEqual(cfg.features, { decisions: 'cheap' });
});

test('a jev tier routes ONLY the decisions feature; every other feature reports decision_only and keeps its default', () => {
  const userId = freshUser();
  setSecret(db.getDb(), userId, 'jev.apiKey', 'jev-test-key');
  const others = ['subagents', 'loop', 'autoTasks', 'plan', 'quickChat', 'pipeline', 'internal', 'meeting'];
  syncTierRouting({
    tiers: { cheap: { provider: 'jev', model: 'jev-latest' } },
    features: Object.fromEntries(['decisions', ...others].map((f) => [f, 'cheap'])),
  }, userId);
  assert.deepEqual(resolveFeatureRoute(userId, 'decisions'), { provider: 'jev', model: 'jev-latest' });
  for (const f of others) {
    assert.equal(resolveFeatureRoute(userId, f), null, `${f} must never route to jev`);
    assert.deepEqual(routeOpts(userId, f, { model: 'm-default' }), { model: 'm-default' }, f);
  }
  // runClaude can never run jev, so even `decisions` gets the caller's default
  // from routeOpts (decide.mjs calls Jev directly for the routed case).
  assert.deepEqual(routeOpts(userId, 'decisions', { model: 'm-default' }), { model: 'm-default' });
  // A bare tier lookup (a subagent's `tier:`) is a chat call too.
  assert.equal(resolveTier(userId, 'cheap'), null);
  const st = tierRoutingStatus(userId);
  assert.deepEqual(st.status.cheap, { usable: true, agentCapable: false, agentReason: 'not_agent_capable', via: 'key' });
  assert.deepEqual(st.featureStatus.decisions, { usable: true });
  for (const f of others) {
    // Agent roles also carry the tier they run on.
    const want = ['loop', 'autoTasks', 'plan'].includes(f) ? { usable: false, reason: 'decision_only', tier: 'cheap' } : { usable: false, reason: 'decision_only' };
    assert.deepEqual(st.featureStatus[f], want, f);
  }
});

test('a jev tier without a key is unusable (no_key) — there is no CLI mode', () => {
  const userId = freshUser();
  syncTierRouting({
    tiers: { cheap: { provider: 'jev', model: 'jev-latest' } },
    features: { decisions: 'cheap' },
  }, userId);
  assert.equal(resolveFeatureRoute(userId, 'decisions'), null);
  assert.deepEqual(tierRoutingStatus(userId).status.cheap, { usable: false, reason: 'no_key', agentCapable: false });
  assert.deepEqual(tierRoutingStatus(userId).featureStatus.decisions, { usable: false, reason: 'no_key' });
});

test('the decisions feature may use an ordinary LLM tier (other providers unchanged)', () => {
  const userId = freshUser();
  syncTierRouting({
    tiers: { strong: { provider: 'anthropic', model: 'claude-opus-5-5' } },
    features: { decisions: 'strong', pipeline: 'strong' },
  }, userId);
  assert.deepEqual(resolveFeatureRoute(userId, 'decisions'), { provider: 'anthropic', model: 'claude-opus-5-5' });
  assert.deepEqual(routeOpts(userId, 'decisions'), { provider: 'anthropic', model: 'claude-opus-5-5', routeFallback: {} });
  assert.deepEqual(routeOpts(userId, 'pipeline'), { provider: 'anthropic', model: 'claude-opus-5-5', routeFallback: {} });
  assert.deepEqual(tierRoutingStatus(userId).featureStatus, {
    decisions: { usable: true }, pipeline: { usable: true }, loop: { usable: false, reason: 'unset', tier: 'standard' }, autoTasks: { usable: false, reason: 'unset', tier: 'standard' },
    plan: { usable: false, reason: 'unset', tier: 'standard' },
    review: { usable: false, reason: 'unset', tier: 'standard' },
  });
});

test('resolveAgentRoute: review has its own tier; unset review takes Standard even when loop is cheap', () => {
  const userId = freshUser();
  syncTierRouting({
    tiers: { standard: { provider: 'anthropic', model: 'claude-sonnet-5-5' }, cheap: { provider: 'anthropic', model: 'claude-haiku-5-5' }, strong: { provider: 'anthropic', model: 'claude-opus-5-5' } },
    features: { loop: 'cheap' },
  }, userId);
  assert.deepEqual(resolveAgentRoute(userId, 'review'), { provider: 'anthropic', model: 'claude-sonnet-5-5', tier: 'standard' });
  syncTierRouting({ ...getTierRoutingConfig(userId), features: { loop: 'cheap', review: 'strong' } }, userId);
  assert.deepEqual(resolveAgentRoute(userId, 'review'), { provider: 'anthropic', model: 'claude-opus-5-5', tier: 'strong' });
});

test('resolveAgentRoute: plan has its own tier; unset plan takes Standard even when loop is cheap', () => {
  const userId = freshUser();
  syncTierRouting({
    tiers: {
      strong: { provider: 'anthropic', model: 'claude-opus-5-5' },
      standard: { provider: 'anthropic', model: 'claude-sonnet-5-5' },
      cheap: { provider: 'anthropic', model: 'claude-haiku-5-5' },
    },
    features: { loop: 'cheap' },
  }, userId);
  assert.deepEqual(resolveAgentRoute(userId, 'plan'), { provider: 'anthropic', model: 'claude-sonnet-5-5', tier: 'standard' });
  assert.deepEqual(tierRoutingStatus(userId).featureStatus.plan, { usable: true, tier: 'standard' });
  syncTierRouting({ ...getTierRoutingConfig(userId), features: { loop: 'cheap', plan: 'strong' } }, userId);
  assert.deepEqual(resolveAgentRoute(userId, 'plan'), { provider: 'anthropic', model: 'claude-opus-5-5', tier: 'strong' });
  assert.deepEqual(resolveAgentRoute(userId, 'loop'), { provider: 'anthropic', model: 'claude-haiku-5-5', tier: 'cheap' });
  assert.equal(getTierRoutingConfig(userId).features.plan, 'strong');
});

test('the meeting role (API v176) is stored and routed; a keyless agent CLI never serves it (its evidence is repository text)', () => {
  const userId = freshUser();
  syncTierRouting({
    tiers: { cheap: { provider: 'openai', model: 'gpt-5' } },
    features: { meeting: 'cheap' },
  }, userId);
  assert.deepEqual(getTierRoutingConfig(userId).features, { meeting: 'cheap' });
  assert.equal(featureTierName(userId, 'meeting'), 'cheap');
  cliInstalled.add('openai');
  try {
    assert.equal(resolveFeatureRoute(userId, 'meeting'), null);
    assert.deepEqual(tierRoutingStatus(userId).featureStatus.meeting, { usable: false, reason: 'cli_untrusted_input' });
    // With an API key the same tier is a plain HTTP completion, which may read the evidence.
    setSecret(db.getDb(), userId, 'openai.apiKey', 'sk-oa');
    assert.deepEqual(resolveFeatureRoute(userId, 'meeting'), { provider: 'openai', model: 'gpt-5' });
    assert.deepEqual(tierRoutingStatus(userId).featureStatus.meeting, { usable: true });
  } finally { cliInstalled.clear(); _resetRouteHealthForTests(); }
});

// The status meeting's unit test injects the routing lookups; this one runs them for real (only the model is a stub).
test('the status meeting reads its own role: its tier\'s model with no fallback, or no model when that tier cannot serve it', async () => {
  const { runStatusMeeting } = await import('../agents/tasks/status-meeting.mjs');
  const userId = freshUser();
  syncTierRouting({
    tiers: { cheap: { provider: 'openai', model: 'gpt-5' } },
    features: { meeting: 'cheap' },
  }, userId);
  const calls = [];
  const deps = {
    git: async () => null,
    collect: async () => ({ repo: 'demo', reports: ['docs', 'code', 'graph', 'selfHeal'].map((area) => ({ area, status: 'ok', facts: ['Fine.'] })) }),
    runClaude: async (_prompt, opts) => { calls.push(opts); return 'not json'; },
    finalize: () => ({}),
    ingest: () => {},
    ackEnabled: () => true,
  };
  cliInstalled.add('openai');
  try {
    // A keyless agent CLI never reads the meeting's evidence, and no other model stands in for it.
    const blocked = await runStatusMeeting({ userId, projectRoot: '/p', deps });
    assert.equal(calls.length, 0);
    assert.deepEqual(blocked.warnings, ['The cheap model chosen for the meeting in Settings cannot be used right now, so each agent read out its facts.']);
    setSecret(db.getDb(), userId, 'openai.apiKey', 'sk-oa');
    await runStatusMeeting({ userId, projectRoot: '/p', deps });
    assert.equal(calls.length, 1);
    assert.deepEqual([calls[0].provider, calls[0].model, calls[0].autoFallback], ['openai', 'gpt-5', false]);
    assert.equal('routeFallback' in calls[0], false);
    assert.equal(typeof calls[0].onModel, 'function');
  } finally { cliInstalled.clear(); _resetRouteHealthForTests(); }
});
