// Which driver runs a provider (ADR 0026): the provider adapter for a catalog connection (`custom:cat-…`), the Claude
// engine for anything else. The one copy of that test; pure, so the router policy and the KB can both use it.
export const ADAPTER_PROVIDER_PREFIX = 'custom:cat-';

/** 'adapter' | 'claude', or '' for no provider (the `last_engine` value of a chat route). */
export function engineOf(provider) {
  if (!provider) return '';
  return String(provider).startsWith(ADAPTER_PROVIDER_PREFIX) ? 'adapter' : 'claude';
}
