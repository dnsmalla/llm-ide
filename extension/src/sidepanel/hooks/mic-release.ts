// Stops everything a mic capture holds. The raw getUserMedia tracks are the
// ones that keep Chrome's recording indicator on, so they must always be stopped.
export interface MicResources {
  stream?: { getTracks(): Array<{ stop(): void }> } | null;
  source?: { disconnect(): void } | null;
  ctx?: { close(): Promise<void> } | null;
}

export function releaseMic(r: MicResources): void {
  r.stream?.getTracks().forEach((t) => t.stop());
  try {
    r.source?.disconnect();
  } catch {
    // Already disconnected: nothing to release.
  }
  r.ctx?.close().catch(() => {});
}
