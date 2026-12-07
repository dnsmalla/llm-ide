/** The browser's localStorage when it works; null in a private window, with site data blocked, or on the server. */
export function browserStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}
