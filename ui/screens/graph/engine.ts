// Main-thread side of the layout worker: one job at a time, cache by graph hash, cancel by terminating the
// worker, a watchdog so a hung worker cannot leave the screen "loading" forever.
import { LayoutCache, type CacheEntry } from "./cache.ts";
import type { GraphModel, LayoutResult } from "./model.ts";
import { sha256HexAsync } from "../../kit/src/sha256.ts";
import { isFromWorker, type JobStage, type WorkerLike } from "./protocol.ts";

export interface EngineDeps {
  createWorker: () => WorkerLike;
  wasmUrl: string;
  cache?: LayoutCache;
  hash?: (text: string) => Promise<string>;
  /** Hard stop for one job; the 50k-node layout takes seconds, so this is generous. */
  timeoutMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

/** A 50k-node layout takes seconds, so the watchdog starts generous; it grows with edges and stops at 15 min. */
export const LAYOUT_TIMEOUT_BASE_MS = 180_000;
export const LAYOUT_TIMEOUT_MAX_MS = 15 * 60_000;
export const LAYOUT_TIMEOUT_NOTICE = "Layout stopped early; positions are approximate.";

/** The watchdog for a graph with `edges` edges: base 180 s + 1 s per 1,000 edges, capped at 15 min. */
export function layoutTimeoutMs(edges: number, base = LAYOUT_TIMEOUT_BASE_MS): number {
  const extra = Math.max(0, Math.floor(Number(edges) / 1000)) * 1000;
  return Math.min(base + extra, LAYOUT_TIMEOUT_MAX_MS);
}

export interface Preview {
  model: GraphModel;
  layout: LayoutResult;
  notices: string[];
}

export type JobOutcome =
  | { kind: "done"; entry: CacheEntry; cached: boolean }
  | { kind: "cancelled" }
  | { kind: "error"; message: string };

export class LayoutEngine {
  private worker: WorkerLike | null = null;
  private job = 0;
  private settle: ((o: JobOutcome) => void) | null = null;
  private timer: unknown = null;
  readonly cache: LayoutCache;
  private readonly deps: EngineDeps;
  constructor(deps: EngineDeps) {
    this.deps = deps;
    this.cache = deps.cache ?? new LayoutCache();
  }

  /** Starts a load. A job already running is cancelled first. Progress is reported per stage. */
  async load(text: string, onProgress?: (stage: JobStage | "hash") => void, onPreview?: (p: Preview) => void): Promise<JobOutcome> {
    this.cancel();
    const job = ++this.job;
    onProgress?.("hash");
    const hash = await (this.deps.hash ?? sha256HexAsync)(text);
    if (job !== this.job) return { kind: "cancelled" };
    const key = LayoutCache.key(hash);
    const hit = this.cache.get(key);
    if (hit) return { kind: "done", entry: hit, cached: true };

    return new Promise<JobOutcome>((resolve) => {
      const worker = this.deps.createWorker();
      this.worker = worker;
      const finish = (o: JobOutcome) => {
        if (this.settle !== finish) return;
        this.settle = null;
        this.clearTimer();
        this.dispose();
        resolve(o);
      };
      this.settle = finish;
      let previewModel: GraphModel | null = null;
      let preview: Preview | null = null;
      const armTimer = () => {
        this.clearTimer();
        const ms = this.deps.timeoutMs ?? layoutTimeoutMs(preview?.model.m ?? 0);
        this.timer = (this.deps.setTimer ?? ((fn, t) => setTimeout(fn, t)))(() => {
          // A preview is a real (simpler) layout: show it rather than nothing when the long layout does not finish.
          if (preview) {
            finish({ kind: "done", entry: { model: preview.model, layout: preview.layout, notices: [LAYOUT_TIMEOUT_NOTICE, ...preview.notices] }, cached: false });
          } else {
            finish({ kind: "error", message: "Layout took too long and was stopped." });
          }
        }, ms);
      };
      worker.onmessage = (ev) => {
        const m = ev.data;
        if (!isFromWorker(m) || m.job !== job) return;
        if (m.type === "progress") onProgress?.(m.stage);
        else if (m.type === "preview") {
          previewModel = m.model;
          preview = { model: m.model, layout: m.layout, notices: m.notices };
          // The graph's size is only known now: extend the watchdog to the edge-scaled budget for the rest of the job.
          if (this.deps.timeoutMs === undefined) armTimer();
          onPreview?.(preview);
        } else if (m.type === "error") finish({ kind: "error", message: m.message });
        else {
          const model = m.model ?? previewModel;
          if (!model) return finish({ kind: "error", message: "The layout worker returned no graph." });
          const entry: CacheEntry = { model, layout: m.layout, notices: m.notices };
          // NOTE: a fallback layout means the WASM kernel did not run; caching it would hide the kernel for the session.
          if (m.layout.engine !== "fallback") this.cache.set(key, entry);
          finish({ kind: "done", entry, cached: false });
        }
      };
      worker.onerror = (ev) => finish({ kind: "error", message: ev.message || "The layout worker failed." });
      worker.onmessageerror = () => finish({ kind: "error", message: "The layout worker sent an unreadable message." });
      armTimer();
      try {
        worker.postMessage({ type: "run", job, text, wasmUrl: this.deps.wasmUrl });
      } catch (e) {
        finish({ kind: "error", message: e instanceof Error ? e.message : String(e) });
      }
    });
  }

  /** Stops a running job (terminates the worker mid-layout). Safe to call at any time. */
  cancel(): void {
    this.job++;
    const s = this.settle;
    if (s) s({ kind: "cancelled" });
    else this.dispose();
  }

  get busy(): boolean {
    return this.settle !== null;
  }

  private clearTimer(): void {
    if (this.timer !== null) (this.deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>)))(this.timer);
    this.timer = null;
  }

  private dispose(): void {
    const w = this.worker;
    this.worker = null;
    if (w) {
      w.onmessage = null;
      w.onerror = null;
      w.terminate();
    }
  }
}
