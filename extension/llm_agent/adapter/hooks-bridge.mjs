// Plugin hooks on a provider-adapter turn (ADR 0026). The trusted plugins' command hooks are the very callbacks the
// Claude engine hands the Agent SDK: buildUserPluginDelivery with native loading off translates every trusted plugin
// (the same trust, catalog switches and per-plugin gates). We run them at the three points the adapter has: the prompt,
// before a tool and after it. A hook sees a tool under the name the Claude engine gives it (`mcp__llmide__run-bash`,
// `mcp__<server>__<tool>`), so one plugin matcher behaves the same on every provider.
import { buildUserPluginDelivery } from '../skills/index.mjs';

/** The tool name a hook matches on, as on a Claude turn: our registry tools sit behind the llmide MCP server. */
export function hookToolName(name) {
  return String(name).startsWith('mcp__') ? String(name) : `mcp__llmide__${name}`;
}

/** Claude Code's matcher: empty or `*` is every tool, otherwise a regex over the whole tool name. */
function matches(matcher, toolName) {
  if (!matcher || matcher === '*') return true;
  try { return new RegExp(`^(?:${matcher})$`).test(toolName); } catch { return false; }
}

/**
 * The hooks of one turn. `promptBlocked(prompt)` and the wrapped tools resolve to a hook's stop reason (exit 2) or
 * run on; a hook that fails or times out never stops the turn (runHookCommand resolves it to `continue`).
 *
 * @param {string} userId
 * @param {{ cwd?: string, sessionId: string, onNote?: (note: string) => void, deliver?: Function }} o
 */
export function providerHooks(userId, { cwd, sessionId, onNote = (note) => console.warn(note), deliver = buildUserPluginDelivery } = {}) {
  let hooks = {};
  try { hooks = deliver(userId, { nativeEnabled: false, cwd, onNote })?.hooks ?? {}; } catch { hooks = {}; }
  const base = (event) => ({ hook_event_name: event, session_id: sessionId, cwd: cwd || process.cwd() });

  /** Every matching callback of `event`, in order; the first stop wins. */
  async function fire(event, input, toolName) {
    for (const group of hooks[event] ?? []) {
      if (toolName !== undefined && !matches(group.matcher, toolName)) continue;
      for (const callback of group.hooks ?? []) {
        const r = await callback(input);
        if (r && r.continue === false) return r.stopReason || 'blocked by a plugin hook';
      }
    }
    return null;
  }

  return {
    any: Object.values(hooks).some((groups) => Array.isArray(groups) && groups.length > 0),
    promptBlocked: (prompt) => fire('UserPromptSubmit', { ...base('UserPromptSubmit'), prompt }),
    /** PreToolUse can refuse a call (the model gets the reason); PostToolUse's reason is added to the result. */
    wrapTools: (tools) => tools.map((t) => ({
      ...t,
      execute: async (input, ctx) => {
        const name = hookToolName(t.name);
        const refused = await fire('PreToolUse', { ...base('PreToolUse'), tool_name: name, tool_input: input }, name);
        if (refused) return { error: `Blocked by a plugin hook: ${refused}` };
        const out = await t.execute(input, ctx);
        const feedback = await fire('PostToolUse', { ...base('PostToolUse'), tool_name: name, tool_input: input, tool_response: out }, name);
        if (!feedback) return out;
        return typeof out === 'string' ? `${out}\n\n[plugin hook] ${feedback}` : { ...(out && typeof out === 'object' ? out : { result: out }), pluginHook: feedback };
      },
    })),
  };
}
