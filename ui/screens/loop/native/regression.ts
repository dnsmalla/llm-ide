// Native Regression sweep: re-verifies `status: fixed` fault reports. A fault with a saved verify command is checked
// by running that command; a legacy fault is re-asked through the loop-agent and compared to its saved response.
// The semantic judge is injected by the screen (deps.judge), and a failed sweep is repaired by the generic runner repair;
// without a judge a textual mismatch is reported, never silently passed.
import type { FsApi } from "../../explorer/fs";

export interface FaultReport { rel: string; prompt: string; response: string; verify: string | null }
export type RegressionFs = Pick<FsApi, "read" | "list">;
/**
 * One fault-verify run. `exitCode` null means the process did not report one (killed, crashed); `cancelled` means the
 * user stopped the run, so the sweep ends and nothing is judged.
 */
export interface RegressionVerify {
  ok: boolean;
  output: string;
  timedOut?: boolean;
  timeoutSecs?: number | null;
  exitCode?: number | null;
  cancelled?: boolean;
}
export interface RegressionDeps {
  ask(prompt: string): Promise<string>;
  /**
   * Same-meaning judge over the saved and fresh answers. Absent = exact text comparison. `null` = the judge's reply
   * could not be parsed, so the answer is neither the same nor changed and the fault is not reopened.
   */
  judge?(saved: string, fresh: string): Promise<boolean | null>;
  verify(fault: FaultReport): Promise<RegressionVerify>;
  /** True once the user cancelled the run; the sweep stops before the next fault. */
  cancelled?(): boolean;
}
export interface RegressionResult { passed: boolean; checked: number; failures: string[]; notes: string[]; cancelled?: boolean }

/**
 * Regression checks the user added (Settings → Self-improvement): one `.md` per check, frontmatter `title` and `verify`
 * (a shell command that exits 0 when the behaviour still holds). Unlike a fault they have no `status`, so a failed
 * sweep never reopens them and they are checked on every Regression run until the file is removed.
 */
export const REGRESSIONS_DIR = "system/self-improvement/regressions";

function unquote(v: string): string {
  const t = v.trim();
  if (t.startsWith('"') && t.endsWith('"')) {
    try { return JSON.parse(t) as string; } catch { return t.slice(1, -1); }
  }
  return t;
}

function frontmatter(text: string): Record<string, string> | null {
  if (!text.startsWith("---")) return null;
  const end = text.indexOf("\n---", 3);
  if (end < 0) return null;
  const fields: Record<string, string> = {};
  for (const line of text.slice(3, end).split("\n")) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/.exec(line);
    if (m) fields[m[1]] = unquote(m[2]);
  }
  return fields;
}

/** A regression check (see REGRESSIONS_DIR), or null without a verify command. */
export function parseCheck(text: string): Omit<FaultReport, "rel"> | null {
  const fields = frontmatter(text);
  const verify = fields?.verify?.trim();
  if (!fields || !verify) return null;
  return { prompt: fields.title?.trim() || verify, response: "", verify };
}

export function parseFault(text: string): Omit<FaultReport, "rel"> | null {
  const fields = frontmatter(text);
  if (!fields) return null;
  if (fields.status !== "fixed") return null;
  if (!fields.prompt || !fields.response) return null;
  return { prompt: fields.prompt, response: fields.response, verify: fields.verify?.trim() || null };
}

async function fixedFaults(fs: RegressionFs, base: string, out: FaultReport[] = [], parse = parseFault): Promise<FaultReport[]> {
  let entries;
  try { entries = (await fs.list(base)).entries; } catch { return out; }
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    if (e.kind === "dir") await fixedFaults(fs, e.path, out, parse);
    else if (e.kind === "file" && e.name.endsWith(".md")) {
      try {
        const r = await fs.read(e.path, 2_000_000);
        if (r.status === "ok" && r.text) {
          const f = parse(r.text);
          if (f) out.push({ rel: e.path, ...f });
        }
      } catch { /* unreadable fault is skipped */ }
    }
  }
  return out;
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

export interface RegressionCheck { path: string; title: string; verify: string }

/** The project's regression checks (REGRESSIONS_DIR), sorted by title: what Settings lists and the board counts. */
export async function listRegressionChecks(fs: RegressionFs): Promise<RegressionCheck[]> {
  const found = await fixedFaults(fs, REGRESSIONS_DIR, [], parseCheck);
  return found.map((f) => ({ path: f.rel, title: f.prompt, verify: f.verify ?? "" })).sort((a, b) => a.title.localeCompare(b.title));
}

/**
 * The fault folders a Regression step reads, as the host's fault list does: the project's `system/faults` always, plus
 * `<workPrefix>/system/faults` when the main work tree is a `code/<repo>` subfolder ("" for the project root itself).
 * `workPrefix` is the main work tree, never a run's worktree, so a worktree's own (empty) faults folder is not read.
 */
export function faultsRootsFor(workPrefix: string): string[] {
  return workPrefix ? ["system/faults", `${workPrefix}/system/faults`] : ["system/faults"];
}

/** Fault folders as a list: one root or several, deduped, so each fault is read once. */
const rootsOf = (faultsRoot: string | readonly string[]): string[] => [...new Set(typeof faultsRoot === "string" ? [faultsRoot] : faultsRoot)];

/** How many regression checks and fixed faults a Regression step would re-check now. */
export async function regressionInputs(fs: RegressionFs, faultsRoot: string | readonly string[] = "system/faults"): Promise<{ checks: number; faults: number }> {
  const faults = await faultsFrom(fs, rootsOf(faultsRoot));
  const checks = await listRegressionChecks(fs);
  return { checks: checks.length, faults: faults.length };
}

/** Fixed faults under every root, keyed by project-relative rel (a fault under two roots is counted once). */
async function faultsFrom(fs: RegressionFs, roots: readonly string[]): Promise<FaultReport[]> {
  const byRel = new Map<string, FaultReport>();
  for (const root of roots) {
    for (const f of await fixedFaults(fs, root)) if (!byRel.has(f.rel)) byRel.set(f.rel, f);
  }
  return [...byRel.values()];
}

/** Collapses a text to one line for a report line: command output must never add a line the reopen parser could read. */
const oneLine = (text: string, max: number): string => norm(text).slice(0, max);

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * `faultsRoot`: one fault folder or several (see faultsRootsFor); rels stay project-relative whichever root holds them.
 * `checksRoot`: the user's regression checks folder (REGRESSIONS_DIR), checked after the fixed faults.
 *
 * Only two outcomes reopen a fault: a verify that ran to completion with a non-zero exit code (`verify failed`), and a
 * re-ask whose answer the judge says changed (`response changed`). Anything that could not be checked (a thrown verify,
 * a timeout, a re-ask that threw, an unparseable judge reply) fails the sweep as `could not ...` and reopens nothing.
 */
export async function runRegression(fs: RegressionFs, faultsRoot: string | readonly string[], deps: RegressionDeps, checksRoot?: string): Promise<RegressionResult> {
  const faults = await faultsFrom(fs, rootsOf(faultsRoot));
  if (checksRoot) await fixedFaults(fs, checksRoot, faults, parseCheck);
  const failures: string[] = [];
  const notes: string[] = [];
  const stopped = (): RegressionResult => ({ passed: false, checked: faults.length, failures, notes, cancelled: true });
  let checked = 0;
  for (const f of faults) {
    if (deps.cancelled?.()) return stopped();
    checked += 1;
    if (f.verify) {
      let r: RegressionVerify;
      try { r = await deps.verify(f); } catch (e) { failures.push(`${f.rel}: could not verify (${oneLine(errorText(e), 300)})`); continue; }
      if (r.cancelled) return stopped();
      if (r.timedOut) failures.push(`${f.rel}: could not verify (timed out${r.timeoutSecs ? ` after ${r.timeoutSecs} s` : ""})`);
      else if (r.exitCode === null) failures.push(`${f.rel}: could not verify (no exit code)`);
      else if (!r.ok) failures.push(`${f.rel}: verify failed${r.output ? ` — ${oneLine(r.output, 300)}` : ""}`);
      else notes.push(`${f.rel}: verify passed`);
    } else {
      try {
        const fresh = await deps.ask(f.prompt);
        if (norm(fresh) === norm(f.response)) notes.push(`${f.rel}: unchanged`);
        else if (!deps.judge) failures.push(`${f.rel}: response changed`);
        else {
          const same = await deps.judge(f.response, fresh);
          if (same === null) failures.push(`${f.rel}: could not check (the judge's reply could not be parsed)`);
          else if (same) notes.push(`${f.rel}: unchanged (same meaning)`);
          else failures.push(`${f.rel}: response changed`);
        }
      } catch (e) {
        failures.push(`${f.rel}: could not re-ask (${oneLine(errorText(e), 300)})`);
      }
    }
    if (deps.cancelled?.()) return stopped();
  }
  return { passed: failures.length === 0, checked, failures, notes };
}

/** Marks a fixed fault open again after a run exhausted repair. Keeps the notes body untouched. */
export async function reopenFault(fs: RegressionFs & { write: FsApi["write"] }, rel: string): Promise<boolean> {
  if (rel.startsWith(`${REGRESSIONS_DIR}/`)) return false; // a regression check stays active, whatever its text says
  let text: string;
  let hash: string | null;
  try { const r = await fs.read(rel, 2_000_000); if (r.status !== "ok" || !r.text) return false; text = r.text; hash = r.hash; } catch { return false; }
  if (!/^status:\s*fixed\s*$/m.test(text)) return false;
  const next = text.replace(/^status:\s*fixed\s*$/m, "status: open");
  // The host refuses a write over a file edited since this read, so a changed fault is never clobbered.
  try { await fs.write(rel, next, { expected_hash: hash }); return true; } catch { return false; }
}

/**
 * The fault paths a failed sweep reopens: only its genuine regression lines (`<rel>: verify failed ...` and
 * `<rel>: response changed`), each once, in output order. Passing, unchanged and could-not-check lines are not regressions.
 */
export function faultPathsFromOutput(output: string): string[] {
  return [...new Set(Array.from(output.matchAll(/^(.+?\.md): (?:verify failed|response changed)(?=$| — |\s)/gm), (m) => m[1].trim()))];
}
