// Elapsed-seconds ticker shown by the result panel.
import { useEffect, useState, type ReactNode } from "react";

/** Seconds since `startedAt`, ticking once a second while mounted. */
export function Elapsed({ since }: { since: number | null }): ReactNode {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    if (since === null) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [since]);
  if (since === null || now === null) return null;
  return <span>{Math.max(0, Math.round((now - since) / 1000))} s</span>;
}
