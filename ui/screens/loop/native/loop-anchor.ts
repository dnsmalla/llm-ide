// Links into the Loop page from another screen (the Controller's "Open loop"): a `goto-section` anchor names one loop.
// The id is bounded like every other cross-screen id; a malformed anchor is ignored, never used to select another loop.
export function loopIdFromAnchor(anchor: unknown): string | null {
  if (typeof anchor !== "string" || !anchor.startsWith("loop:")) return null;
  const id = anchor.slice("loop:".length);
  return id !== "" && id.length <= 200 ? id : null;
}
