// Terminal dock state: tabs, consent / feature state, spawn and kill. React-free; the host (`pty_*`) and the
// xterm runtime are injected, so the session logic is tested with a fake.
//
// Rules: nothing spawns until `spawn` is called from a user action (the native consent dialog appears on the
// first spawn); a refusal is shown as a denied state with "Try again"; the shell's working directory is the
// active project root (set by the host); closing a tab kills its shell; a project change kills them all.
import type { PtyHandle } from "../../../../desktop/src/terminal/ptyClient";

export type { PtyHandle };

export interface PtyStatus {
  enabled: boolean;
  consent: "unasked" | "granted" | "denied";
  shell: string;
}

export interface TermHost {
  status(): Promise<PtyStatus>;
  retryConsent(): Promise<PtyStatus>;
  spawn(cols: number, rows: number, onBytes: (b: Uint8Array) => void, onExit?: () => void): Promise<PtyHandle>;
}

export type TabState = "starting" | "running" | "exited" | "error";

export interface TermTab {
  id: number;
  title: string;
  state: TabState;
  error: string | null;
}

export type DockPhase = "loading" | "disabled" | "needs-consent" | "denied" | "ready" | "error";

export interface DockState {
  phase: DockPhase;
  status: PtyStatus | null;
  error: string | null;
  tabs: TermTab[];
  active: number | null;
  /** The last "Try again" was refused (rate limit / cap). */
  retryMessage: string | null;
}

export const MAX_TABS = 8;
/** A host that never answers must not leave the dock saying "Checking terminal…" forever. */
const STATUS_TIMEOUT_MS = 5000;
/** Output kept for a tab while no pane shows it (dock closed, other section). Below the host's 1 MB
 *  unacknowledged limit, so a hidden shell is never paused or given up on; older output is dropped and acked. */
const HELD_MAX_BYTES = 256 * 1024;
/** Output already shown, kept per tab so a pane that comes back with a new view shows recent history (already acked). */
const SHOWN_MAX_BYTES = 256 * 1024;

interface Chunks { chunks: Uint8Array[]; bytes: number; trimmed?: boolean }

/** Appends `b`, dropping the oldest chunks past `max` (the newest chunk is always kept). Returns the bytes dropped. */
function keepNewest(map: Map<number, Chunks>, id: number, b: Uint8Array, max: number): number {
  const kept = map.get(id) ?? { chunks: [], bytes: 0 };
  kept.chunks.push(b);
  kept.bytes += b.length;
  let dropped = 0;
  while (kept.bytes > max && kept.chunks.length > 1) {
    const old = kept.chunks.shift()!;
    kept.bytes -= old.length;
    dropped += old.length;
  }
  if (dropped > 0) kept.trimmed = true;
  map.set(id, kept);
  return dropped;
}

export function classifySpawnError(message: string): "denied" | "disabled" | "limit" | "other" {
  const m = message.toLowerCase();
  if (m.includes("not approved")) return "denied";
  if (m.includes("disabled")) return "disabled";
  if (m.includes("too many terminals")) return "limit";
  return "other";
}

function errText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  if (e && typeof e === "object" && "message" in e) return String((e as { message: unknown }).message);
  return "terminal error";
}

export function phaseFor(s: PtyStatus): DockPhase {
  if (!s.enabled) return "disabled";
  if (s.consent === "granted") return "ready";
  if (s.consent === "denied") return "denied";
  return "needs-consent";
}

export class TerminalManager {
  private snap: DockState = { phase: "loading", status: null, error: null, tabs: [], active: null, retryMessage: null };
  private listeners = new Set<() => void>();
  private handles = new Map<number, PtyHandle>();
  private sinks = new Map<number, (b: Uint8Array) => void>();
  private held = new Map<number, Chunks>();
  private shown = new Map<number, Chunks>();
  private starts = new Map<number, Promise<PtyHandle | null>>();
  private nextId = 1;
  private disposed = false;

  constructor(private readonly host: TermHost) {}

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  getSnapshot = (): DockState => this.snap;

  private set(p: Partial<DockState>): void {
    this.snap = { ...this.snap, ...p };
    for (const l of [...this.listeners]) l();
  }

  private patchTab(id: number, p: Partial<TermTab>): void {
    this.set({ tabs: this.snap.tabs.map((t) => (t.id === id ? { ...t, ...p } : t)) });
  }

  /** Reads feature + consent state. Never prompts, never spawns. */
  async refresh(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const status = await Promise.race([
        this.host.status(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("The terminal host did not answer within 5s.")), STATUS_TIMEOUT_MS);
        }),
      ]);
      if (this.disposed) return;
      this.set({ status, phase: this.snap.tabs.length > 0 && status.consent === "granted" ? "ready" : phaseFor(status), error: null });
    } catch (e) {
      if (!this.disposed) this.set({ phase: "error", error: errText(e) });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** Adds a tab entry; the view mounts, fits, then calls `start`. A user action only. */
  setTitle(id: number, title: string): void {
    const clean = title.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80);
    this.patchTab(id, { title: clean || `${this.snap.status?.shell ?? "shell"} ${id}` });
  }

  openTab(): number | null {
    if (this.snap.tabs.length >= MAX_TABS || this.snap.phase === "disabled") return null;
    const id = this.nextId++;
    this.set({ tabs: [...this.snap.tabs, { id, title: `${this.snap.status?.shell ?? "shell"} ${id}`, state: "starting", error: null }], active: id });
    return id;
  }

  /** Spawns the shell for a tab once its view has a size. Resolves the handle, or null on failure.
   *  Concurrent calls for the same tab (React StrictMode, or a second dock) share one spawn.
   *  `onHistory` (a pane with a NEW view) first gets the recent output already shown; it must not ack it. */
  async start(id: number, cols: number, rows: number, onBytes: (b: Uint8Array) => void, onHistory?: (b: Uint8Array) => void): Promise<PtyHandle | null> {
    // A remounted pane reattaches to the live shell: replace its sink before sharing
    // the in-flight spawn, so bytes go to the visible view, never a disposed one.
    this.sinks.set(id, onBytes);
    if (onHistory) {
      const past = this.shown.get(id);
      for (const [i, chunk] of (past?.chunks ?? []).entries()) {
        // Trimmed history may start inside an escape sequence: begin it at the first full line.
        const nl = i === 0 && past?.trimmed ? chunk.indexOf(0x0a) : -1;
        onHistory(nl >= 0 ? chunk.subarray(nl + 1) : chunk);
      }
    }
    const kept = this.held.get(id);
    this.held.delete(id);
    for (const chunk of kept?.chunks ?? []) this.show(id, chunk, onBytes);
    const running = this.handles.get(id);
    if (running) return running;
    const pending = this.starts.get(id);
    if (pending) return pending;
    const promise = this.startOnce(id, cols, rows);
    this.starts.set(id, promise);
    try {
      return await promise;
    } finally {
      if (this.starts.get(id) === promise) this.starts.delete(id);
    }
  }

  /** The pane is going away. Only clear the sink it installed; a newer pane may already own it. */
  detach(id: number, onBytes: (b: Uint8Array) => void): void {
    if (this.sinks.get(id) === onBytes) this.sinks.delete(id);
  }

  /** Output with no pane attached: keep the newest HELD_MAX_BYTES for the next pane, ack what is dropped. */
  private deliver(id: number, b: Uint8Array): void {
    const sink = this.sinks.get(id);
    if (sink) return this.show(id, b, sink);
    const dropped = keepNewest(this.held, id, b, HELD_MAX_BYTES);
    if (dropped > 0) void this.handles.get(id)?.ack(dropped).catch(() => undefined);
  }

  private show(id: number, b: Uint8Array, sink: (b: Uint8Array) => void): void {
    sink(b);
    keepNewest(this.shown, id, b, SHOWN_MAX_BYTES);
  }

  private async startOnce(id: number, cols: number, rows: number): Promise<PtyHandle | null> {
    const tab = this.snap.tabs.find((t) => t.id === id);
    if (!tab || tab.state !== "starting") return null;
    // A shell that exits before `spawn` resolves reports it here; applied once the tab is running.
    let exitedEarly = false;
    let running = false;
    const onExit = () => {
      if (running) this.markExited(id);
      else exitedEarly = true;
    };
    try {
      const h = await this.host.spawn(cols, rows, (b) => this.deliver(id, b), onExit);
      if (this.disposed || !this.snap.tabs.some((t) => t.id === id)) {
        await h.kill();
        return null;
      }
      this.handles.set(id, h);
      this.patchTab(id, { state: "running", title: `${h.shell} ${id}` });
      running = true;
      if (exitedEarly) this.markExited(id);
      if (this.snap.phase !== "ready") this.set({ phase: "ready", status: this.snap.status ? { ...this.snap.status, consent: "granted" } : this.snap.status });
      return h;
    } catch (e) {
      if (this.disposed) return null;
      const msg = errText(e);
      const kind = classifySpawnError(msg);
      this.dropTab(id);
      if (kind === "denied") this.set({ phase: "denied", retryMessage: null });
      else if (kind === "disabled") this.set({ phase: "disabled" });
      else if (kind === "limit") this.set({ error: `Too many terminals (max ${MAX_TABS}). Close one first.` });
      else this.set({ phase: this.snap.tabs.length ? this.snap.phase : "error", error: `Cannot start the shell: ${msg}` });
      return null;
    }
  }

  /** The shell is gone (a write failed with "no such terminal"). */
  markExited(id: number): void {
    const t = this.snap.tabs.find((x) => x.id === id);
    if (!t || t.state === "exited") return;
    this.handles.delete(id);
    this.sinks.delete(id);
    this.held.delete(id);
    this.patchTab(id, { state: "exited" });
  }

  /** "Try again" after a refusal: re-arms the consent dialog (the host rate-limits it). */
  async retry(): Promise<void> {
    try {
      const status = await this.host.retryConsent();
      if (this.disposed) return;
      this.set({ status, phase: phaseFor(status), retryMessage: null });
    } catch (e) {
      if (!this.disposed) this.set({ retryMessage: errText(e) });
    }
  }

  activate(id: number): void {
    if (this.snap.tabs.some((t) => t.id === id)) this.set({ active: id });
  }

  private dropTab(id: number): void {
    this.sinks.delete(id);
    this.held.delete(id);
    this.shown.delete(id);
    const tabs = this.snap.tabs.filter((t) => t.id !== id);
    const idx = this.snap.tabs.findIndex((t) => t.id === id);
    const active = this.snap.active === id ? (tabs[Math.min(idx, tabs.length - 1)]?.id ?? null) : this.snap.active;
    this.set({ tabs, active });
  }

  /** Kill-on-close: the shell (and its foreground job) is terminated by the host. */
  async closeTab(id: number): Promise<void> {
    const h = this.handles.get(id);
    this.handles.delete(id);
    this.dropTab(id);
    if (h) await h.kill();
  }

  /** Project changed or the screen is going away: no shell may outlive its project. */
  async closeAll(): Promise<void> {
    const hs = [...this.handles.values()];
    this.handles.clear();
    this.sinks.clear();
    this.held.clear();
    this.shown.clear();
    this.set({ tabs: [], active: null });
    await Promise.all(hs.map((h) => h.kill()));
  }

  handle(id: number): PtyHandle | undefined {
    return this.handles.get(id);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.closeAll();
    this.listeners.clear();
  }
}
