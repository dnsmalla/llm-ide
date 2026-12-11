// extension/mcp/mcp-config.mjs
// Build the --mcp-config JSON for a user's enabled+consented MCP plugins,
// gated by mode (restricted modes → null → caller keeps --strict-mcp-config).
import { listMcpPluginsWithState, transportOf } from './state.mjs';
import { readAccessToken, serverOAuthId } from '../core/mcp-oauth-keys.mjs';

// The MCP servers chat effectively runs with: enabled AND consented plugins,
// in the exact { mcpServers } shape the claude CLI reads. Used by
// buildMcpConfigForUser (the live --mcp-config flag) and by other callers
// that need the same effective-server truth (llm_agent/sdk/engine.mjs,
// llm_agent/sdk/engine.mjs).
/**
 * Read a plugin's credential through the caller-supplied reader.
 *
 * `readSecret` is injected rather than imported: the vault lives in `server/`,
 * which this layer must not import (CLAUDE.md "Module Boundaries"). Callers
 * that legitimately can — llm_agent and the route layer — build one with
 * `makeSecretReader(db, userId)` and hand it down. Absent reader means "no
 * credentials available", which degrades to a server that reports its own auth
 * failure rather than to a crash.
 */
function credentialValue(plugin, readSecret) {
  const key = plugin?.credential?.vaultKey;
  if (!key || typeof readSecret !== 'function') return '';
  try { return readSecret(key) || ''; } catch { return ''; }
}

/** True when the plugin declares a credential the vault cannot supply. */
export function credentialMissing(plugin, readSecret) {
  if (!plugin?.credential?.vaultKey) return false;
  return credentialValue(plugin, readSecret) === '';
}

/**
 * A plugin-declared server answers to TWO switches: its own enable+consent,
 * and the plugin's per-user enable state. `pluginEnabled` is injected because
 * plugins/ and mcp/ are peers in the layer table and may not import each other
 * — llm_agent (which may import both) supplies it. A caller that cannot answer
 * excludes plugin servers rather than ignoring the plugin toggle.
 */
function pluginGate(pluginEnabled) {
  return (p) => (p.source !== 'plugin'
    ? true
    : typeof pluginEnabled === 'function' && !!pluginEnabled(p.pluginName));
}

// `serverActive(record)` is an optional extra gate (the extensions catalog's
// per-item switch, supplied by llm_agent). It can only remove a server.
export function effectiveMcpServers(userId, { readSecret, pluginEnabled, serverActive, only, ignoreEnabled = false } = {}) {
  const allowedByPlugin = pluginGate(pluginEnabled);
  const active = listMcpPluginsWithState(userId).plugins
    // `only` + `ignoreEnabled`: the health check builds one consented server's config even while it is switched off.
    .filter((p) => (ignoreEnabled || p.enabled) && p.consented && (only === undefined || p.id === only))
    .filter(allowedByPlugin)
    .filter((p) => (typeof serverActive === 'function' ? serverActive(p) === true : true));
  const mcpServers = {};
  for (const p of active) {
    const transport = transportOf(p);
    // The secret is fetched here and nowhere else: it never enters the
    // registry file, so this is the only point where a token exists in the
    // emitted config. An empty value omits the header/env rather than sending
    // `Bearer ` — the server then reports a real auth failure instead of a
    // confusing malformed-credential one.
    const secret = credentialValue(p, readSecret);
    const cred = p.credential;

    if (transport === 'http' || transport === 'sse') {
      const headers = { ...(p.headers || {}) };
      if (secret && cred?.target === 'header' && cred.name) {
        headers[cred.name] = typeof cred.template === 'string'
          ? cred.template.replace('${value}', secret)
          : secret;
      }
      // The user's OAuth sign-in (Connect in the app), read from the namespace bound to this row's id AND url, so a
      // token never reaches another URL. A header the row or its credential already sets wins.
      const hasAuth = Object.keys(headers).some((k) => k.toLowerCase() === 'authorization');
      const oauthToken = !hasAuth && typeof readSecret === 'function' && typeof p.url === 'string'
        ? readAccessToken(serverOAuthId(p.id, p.url), p.url, readSecret) : '';
      if (oauthToken) headers.Authorization = `Bearer ${oauthToken}`;
      mcpServers[p.id] = {
        type: transport,
        url: p.url,
        ...(Object.keys(headers).length ? { headers } : {}),
      };
      continue;
    }

    const env = { ...(p.env || {}) };
    if (secret && cred?.target === 'env' && cred.name) env[cred.name] = secret;
    mcpServers[p.id] = {
      command: p.command,
      args: p.args || [],
      ...(Object.keys(env).length ? { env } : {}),
    };
  }
  return mcpServers;
}

export function buildMcpConfigForUser(userId, { mode, restrictsToolsFn, readSecret, pluginEnabled }) {
  if (typeof restrictsToolsFn === 'function' && restrictsToolsFn(mode)) return null;
  const mcpServers = effectiveMcpServers(userId, { readSecret, pluginEnabled });
  if (Object.keys(mcpServers).length === 0) return null;
  return { mcpConfigJson: JSON.stringify({ mcpServers }), allowed: true };
}
