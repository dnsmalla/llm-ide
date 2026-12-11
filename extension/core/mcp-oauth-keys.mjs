// Where a remote MCP server's OAuth credentials live in the vault, in one place, because two layers that may not
// import each other read them: connectors/mcp-client.mjs (sign-in, refresh) and mcp/mcp-config.mjs (the chat turn's
// Authorization header).
//
//   mcp.<id>.issuer                   last discovered authorization server
//   mcp.<id>-<tag>.<field>            clientInformation | tokens | codeVerifier, <tag> = sha256(issuer)[0..12)
//
// A Library connector's <id> is its descriptor id (`miro`). A chat MCP server's <id> is serverOAuthId(registryId, url):
// a hash of BOTH, so a token is only ever sent to the URL it was issued for. Keying by the registry id alone would let a
// hand-added server named `miro`, or a removed server's id reused for another URL, receive someone else's token.
import crypto from 'node:crypto';

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

/** The vault namespace id of a chat MCP server's sign-in. Never equal to a connector descriptor id. */
export function serverOAuthId(registryId, url) {
  return `s-${sha(`${registryId}\n${url}`).slice(0, 20)}`;
}

export function issuerKey(id) {
  return `mcp.${id}.issuer`;
}

/** The issuer namespace before discovery has recorded one: the server's own origin. */
export function fallbackIssuer(serverUrl) {
  return new URL('/', serverUrl).toString();
}

export function credentialKey(id, issuer, field) {
  return `mcp.${id}-${sha(issuer).slice(0, 12)}.${field}`;
}

/** The stored access token, or '' when none. `readSecret(key)` returns '' for a missing key. */
export function readAccessToken(id, serverUrl, readSecret) {
  let issuer;
  try { issuer = readSecret(issuerKey(id)) || fallbackIssuer(serverUrl); } catch { return ''; }
  let tokens;
  try { tokens = JSON.parse(readSecret(credentialKey(id, issuer, 'tokens')) || 'null'); } catch { return ''; }
  return typeof tokens?.access_token === 'string' ? tokens.access_token : '';
}
