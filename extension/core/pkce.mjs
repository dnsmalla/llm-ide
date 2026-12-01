// PKCE (RFC 7636, S256) pair. One implementation so every OAuth flow derives its challenge the same way.
import { createHash, randomBytes } from 'node:crypto';

/**
 * @param {number} [verifierBytes=48] random bytes behind the verifier; 48 gives 64 URL-safe characters
 *   (RFC 7636 allows 43..128). Callers that need a shorter verifier pass fewer bytes.
 * @returns {{ verifier: string, challenge: string }}
 */
export function pkcePair(verifierBytes = 48) {
  const verifier = randomBytes(verifierBytes).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}
