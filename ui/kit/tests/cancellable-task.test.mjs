import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { KIT } from "./helpers.mjs";

// A slot-based stand-in for React's hooks, enough to replay a StrictMode unmount + remount by hand.
const FAKE_REACT = `
export const h = { slots: [], i: 0, effects: [] };
const slot = (init) => { const k = h.i++; if (!(k in h.slots)) h.slots[k] = init(); return h.slots[k]; };
export const useState = (v) => { const s = slot(() => ({ v })); return [s.v, (x) => { s.v = x; }]; };
export const useRef = (v) => slot(() => ({ current: v }));
export const useEffect = (fn) => { slot(() => { h.effects.push(fn); return 1; }); };
export const useCallback = (f) => f;
export const useMemo = (f) => f();
`;

test("useCancellableTask: a run started after a StrictMode unmount/remount is not swallowed", async () => {
  const dir = join(KIT, "node_modules/.cache/cancellable-task-test");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "fake-react.mjs"), FAKE_REACT);
  const out = join(dir, "bundle.mjs");
  await build({
    entryPoints: [join(KIT, "src/cancellable-task.ts")], bundle: true, format: "esm", outfile: out, logLevel: "silent",
    plugins: [{ name: "fake-react", setup(b) { b.onResolve({ filter: /^react$/ }, () => ({ path: "./fake-react.mjs", external: true })); } }],
  });
  const { useCancellableTask } = await import(pathToFileURL(out).href);
  const { h } = await import(pathToFileURL(join(dir, "fake-react.mjs")).href);
  const map = (e, signal) => ({ code: signal?.aborted ? "cancelled" : "failed" });
  const render = () => { h.i = 0; return useCancellableTask(map); };

  const task = render();
  const cleanup = h.effects[0]();
  // The first mount's load waits on the network and is aborted by StrictMode's throwaway unmount.
  const first = task.run((signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))));
  cleanup();
  // The remount starts the same load again: it must actually run.
  const second = render().run(async () => "catalog");
  assert.equal(await second, "catalog");
  assert.equal(await first, undefined);
  assert.equal(render().busy, false);
});
