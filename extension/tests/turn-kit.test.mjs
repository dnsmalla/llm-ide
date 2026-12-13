// The provider-neutral turn kit (ADR 0026, phase 1): the Claude engine's prompt is exactly the kit's, and a
// non-Claude driver gets the same turn context (skills, language, attachments) from the same function.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY = 'b'.repeat(48);
process.env.NODE_ENV = 'test';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WS = path.join(__dirname, '_turn-kit-ws-fixture');
fs.mkdirSync(WS, { recursive: true });
const tmpDb = path.join(__dirname, '_turn-kit-test.db');
process.env.LLMIDE_DB_PATH = tmpDb;
for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpDb + s); } catch { /* ok */ } }

after(() => {
  fs.rmSync(WS, { recursive: true, force: true });
  for (const x of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpDb + x); } catch { /* ok */ } }
});

const { buildTurnKit } = await import('../llm_agent/turn/turn-kit.mjs');
const { buildEngineOptions } = await import('../llm_agent/sdk/engine.mjs');

const request = {
  userId: 'u', mode: 'execute', language: 'Japanese', message: 'look at the attached file',
  skills: ['family/one'], agentContext: { workspaceRoot: WS },
  attachments: [{ path: 'notes.txt', content: 'hello from the file' }],
};
const deps = { readSkill: () => ({ name: 'one', content: '# One\ninstructions' }), roots: () => [WS] };

test('the Claude engine sends exactly the kit: same prompt, same system text, same delivered state', () => {
  const kit = buildTurnKit({ ...request, engine: 'agent' }, deps);
  const engine = buildEngineOptions(request, deps);
  assert.equal(engine.prompt, kit.prompt);
  assert.deepEqual(engine.meta, kit.meta);
  assert.equal(engine.queryOptions.systemPrompt.append, kit.systemParts.join('\n\n'));
});

test('another driver gets the same turn context from the kit', () => {
  const agent = buildTurnKit({ ...request, engine: 'agent' }, deps);
  const provider = buildTurnKit({ ...request, engine: 'provider' }, deps);
  assert.equal(provider.prompt, agent.prompt, 'skills, attachments and context are driver-neutral');
  assert.match(provider.prompt, /# One\ninstructions/, 'the invoked skill rides in the message');
  assert.match(provider.prompt, /hello from the file/, 'the attachment rides in the message');
  assert.ok(provider.systemParts.includes('Always respond in Japanese.'));
  assert.equal(provider.resolvedMode, 'execute');
});
