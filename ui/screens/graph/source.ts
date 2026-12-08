// Where the graph comes from: `graph.json` inside the open project, read ONLY through the host command
// `read_graph_file` (root-confined, no symlink following, the Settings size cap; all enforced in Rust). The webview
// builds absolute candidate paths from the project root the shell gave it; the host re-checks every one
// and refuses anything outside the root or not named like a graph file (graph.json or graph-<mode>.json).
import { relativePath } from "./decode.ts";
import { hostErrorCode, hostErrorMessage } from "../../kit/src/host-error.ts";

/** Where graph-kit writes it (ProjectLayout.graphDir = system/graph), then the flat legacy spot. */
export const GRAPH_CANDIDATES: readonly string[] = ["system/graph/graph.json", "system/graph.json"];

/** One graph per mode. `graph.json` remains the pre-mode code graph and is the code fallback. */
export function graphCandidates(mode: "code" | "memory" | "all"): readonly string[] {
  const rel = `system/graph/graph-${mode}.json`;
  return mode === "code" ? [rel, ...GRAPH_CANDIDATES] : [rel];
}

export type ReadFailure = "not-found" | "too-large" | "no-project" | "error";
export type ReadResult = { ok: true; text: string; path: string } | { ok: false; kind: ReadFailure; message: string; tried: string[] };

export type Invoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;

/** The read failure's kind: the host's code first (`no_project`, `too_large`, `root_missing`, `not_found`), then its text. */
export function classifyReadError(message: string, code = ""): ReadFailure {
  if (code === "no_project" || /no project root/i.test(message)) return "no-project";
  if (code === "too_large" || /size limit/i.test(message)) return "too-large";
  if (code === "root_missing" || code === "not_found") return "not-found";
  if (/no such file|cannot resolve|not found|does not exist/i.test(message)) return "not-found";
  return "error";
}

export function joinRoot(root: string, rel: string): string {
  return `${root.replace(/[\\/]+$/, "")}/${rel}`;
}

/** A user-typed project-relative path to a known graph file, or null when it is not one. */
export function customGraphPath(input: string): string | null {
  const p = relativePath(input.trim(), 512);
  return p !== null && /(^|\/)(graph|graph-code|graph-memory|graph-all)\.json$/.test(p) ? p : null;
}

export async function readProjectGraph(invoke: Invoke, root: string | null, rels: readonly string[] = GRAPH_CANDIDATES): Promise<ReadResult> {
  if (!root) return { ok: false, kind: "no-project", message: "No project is open.", tried: [] };
  const tried: string[] = [];
  let last: ReadResult | null = null;
  for (const rel of rels) {
    tried.push(rel);
    try {
      const text = await invoke("read_graph_file", { path: joinRoot(root, rel) });
      if (typeof text !== "string") return { ok: false, kind: "error", message: "The host returned something that is not text.", tried };
      return { ok: true, text, path: rel };
    } catch (e) {
      const message = hostErrorMessage(e) || "read failed";
      const kind = classifyReadError(message, hostErrorCode(e));
      last = { ok: false, kind, message, tried };
      if (kind !== "not-found") return last; // a real failure (too large, host refusal) must not be masked by the next candidate
    }
  }
  return last ?? { ok: false, kind: "not-found", message: "No graph.json found.", tried };
}
