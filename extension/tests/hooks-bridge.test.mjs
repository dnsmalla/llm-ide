// Plugin hooks on a provider-adapter turn (ADR 0026): the trusted plugins' callbacks, run around tools and the prompt.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { providerHooks, hookToolName } from '../llm_agent/adapter/hooks-bridge.mjs';

const stop = (reason) => async () => ({ continue: false, stopReason: reason });
const pass = (seen) => async (input) => { seen?.push(input); return { continue: true }; };
const withHooks = (hooks) => providerHooks('u', { cwd: '/ws', sessionId: 's1', deliver: () => ({ hooks }) });
const tool = (name, out = 'ran') => ({ name, execute: async () => out });

test('a hook sees our tools under the Claude engine names, so one matcher fits both paths', () => {
  assert.equal(hookToolName('run-bash'), 'mcp__llmide__run-bash');
  assert.equal(hookToolName('mcp__srv__echo'), 'mcp__srv__echo');
});

test('PreToolUse can refuse a matching call; the tool never runs and the model gets the reason', async () => {
  let ran = false;
  const h = withHooks({ PreToolUse: [{ matcher: 'mcp__llmide__run-bash', hooks: [stop('no shell here')] }] });
  const [bash, read] = h.wrapTools([{ name: 'run-bash', execute: async () => { ran = true; return 'x'; } }, tool('read-file')]);
  assert.deepEqual(await bash.execute({ command: 'ls' }), { error: 'Blocked by a plugin hook: no shell here' });
  assert.equal(ran, false);
  assert.equal(await read.execute({ path: 'a' }), 'ran', 'a tool the matcher does not name runs');
});

test('PostToolUse feedback is added to the result; inputs carry the event, tool and session', async () => {
  const seen = [];
  const h = withHooks({ PreToolUse: [{ hooks: [pass(seen)] }], PostToolUse: [{ matcher: '*', hooks: [stop('lint failed')] }] });
  const [t] = h.wrapTools([tool('update-file', { ok: true })]);
  assert.deepEqual(await t.execute({ path: 'a' }), { ok: true, pluginHook: 'lint failed' });
  assert.deepEqual(seen[0], { hook_event_name: 'PreToolUse', session_id: 's1', cwd: '/ws', tool_name: 'mcp__llmide__update-file', tool_input: { path: 'a' } });
});

test('UserPromptSubmit can stop the message; no hooks, or a plugin delivery that fails, changes nothing', async () => {
  assert.equal(await withHooks({ UserPromptSubmit: [{ hooks: [stop('secret in prompt')] }] }).promptBlocked('hi'), 'secret in prompt');
  const none = withHooks({});
  assert.equal(none.any, false);
  assert.equal(await none.promptBlocked('hi'), null);
  const broken = providerHooks('u', { sessionId: 's', deliver: () => { throw new Error('boom'); } });
  assert.equal(await broken.promptBlocked('hi'), null);
});

test('only what plugin delivery hands over runs: untrusted plugins are its job, with native loading off', async () => {
  let opts;
  providerHooks('u1', { cwd: '/ws', sessionId: 's', deliver: (uid, o) => { opts = { uid, ...o }; return { hooks: {} }; } });
  assert.equal(opts.uid, 'u1');
  assert.equal(opts.nativeEnabled, false, 'every trusted plugin is translated, none handed to an SDK');
  assert.equal(opts.cwd, '/ws');
});
