// Settings → Self-improvement: what is in `<project>/system/self-improvement/` and the two things a person adds by
// hand there: a project memory fact (through the core, which refuses secrets) and a Loop regression check (a file in
// `regressions/` whose `verify` command the Regression stage runs on every sweep). Pure apart from the fs it is given.
import type { FsApi } from "../explorer/fs.ts";
import { REGRESSIONS_DIR, parseCheck } from "../loop/native/regression.ts";
import { SELF_IMPROVEMENT_DIR, createSelfImprovementFolder } from "../loop/native/lessons.ts";

export type SiFs = Pick<FsApi, "list" | "read" | "write" | "create">;

/** The folder's files, in the order shown, with what writes each one. */
export const SI_FILES: readonly { name: string; what: string }[] = [
  { name: "memory.md", what: "Project memory facts: captured from chats, or added below" },
  { name: "lessons.json", what: "Loop step lessons you accepted on the Loop page" },
  { name: "changes.jsonl", what: "Loop changes you accepted or undid" },
  { name: "self-heal.md", what: "Self-Heal notes: fixes applied and problems that need a person" },
  { name: "regressions", what: "Regression checks the Loop's Regression step runs every time; add one below" },
];

export interface SiFile { name: string; what: string; path: string; exists: boolean; sizeBytes: number }
export interface RegressionCheck { path: string; title: string; verify: string }
export interface SiFolder { files: SiFile[]; checks: RegressionCheck[] }

export async function loadFolder(fs: Pick<FsApi, "list" | "read">): Promise<SiFolder> {
  let entries: Awaited<ReturnType<FsApi["list"]>>["entries"] = [];
  try { entries = (await fs.list(SELF_IMPROVEMENT_DIR)).entries; } catch { /* no folder yet */ }
  const files = SI_FILES.map((f) => {
    const e = entries.find((x) => x.name === f.name);
    return { ...f, path: `${SELF_IMPROVEMENT_DIR}/${f.name}`, exists: !!e, sizeBytes: e?.kind === "file" ? e.size : 0 };
  });
  const checks: RegressionCheck[] = [];
  let names: typeof entries = [];
  try { names = (await fs.list(REGRESSIONS_DIR)).entries; } catch { /* none yet */ }
  for (const e of names) {
    if (e.kind !== "file" || !e.name.endsWith(".md") || e.name.startsWith(".")) continue;
    try {
      const r = await fs.read(e.path, 200_000);
      const c = r.status === "ok" && r.text ? parseCheck(r.text) : null;
      if (c?.verify) checks.push({ path: e.path, title: c.prompt, verify: c.verify });
    } catch { /* unreadable: not listed */ }
  }
  checks.sort((a, b) => a.title.localeCompare(b.title));
  return { files, checks };
}

export const MAX_CHECK_TITLE = 120;
export const MAX_CHECK_COMMAND = 1000;

export interface CheckDraft { title: string; verify: string; why: string }

/** Why the draft cannot be saved, or null. */
export function checkProblem(d: CheckDraft): string | null {
  const title = d.title.trim();
  const verify = d.verify.trim();
  if (title.length < 3) return "Name the check (at least 3 characters).";
  if (title.length > MAX_CHECK_TITLE) return `Keep the name under ${MAX_CHECK_TITLE} characters.`;
  if (verify === "") return "Give the command that passes while the behaviour still works.";
  if (verify.length > MAX_CHECK_COMMAND) return `Keep the command under ${MAX_CHECK_COMMAND} characters.`;
  if (/[\r\n]/.test(d.title) || /[\r\n]/.test(d.verify)) return "Keep the name and the command on one line.";
  return null;
}

/** A file name from the title: lower-case words joined by `-`, never empty. */
export function checkSlug(title: string): string {
  return title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "check";
}

/** The check file. Values are JSON strings, which the Loop's and the host's frontmatter readers both unquote. */
export function checkFileText(d: CheckDraft, now = new Date()): string {
  const why = d.why.trim();
  return [
    "---",
    `title: ${JSON.stringify(d.title.trim())}`,
    `verify: ${JSON.stringify(d.verify.trim())}`,
    `added: ${now.toISOString().slice(0, 10)}`,
    "---",
    "",
    why ? `${why}\n` : "Runs on every Loop Regression step. The command must exit 0 while the behaviour still works.\n",
  ].join("\n");
}

/**
 * Writes a new check file (never over an existing one) and returns its path. `claim` asks the core to check the folder
 * is this project's (a copied-in one goes to the inbox first) and to fill in a new manifest's root; best effort.
 */
export async function addRegressionCheck(fs: SiFs, d: CheckDraft, claim: () => Promise<unknown>, now = new Date()): Promise<string> {
  const problem = checkProblem(d);
  if (problem) throw new Error(problem);
  const claimed = () => claim().catch(() => undefined);
  await claimed();
  let names = new Set<string>();
  try { names = new Set((await fs.list(SELF_IMPROVEMENT_DIR)).entries.map((e) => e.name)); } catch { /* new folder */ }
  if (!names.has("manifest.json")) { await createSelfImprovementFolder(fs); await claimed(); }
  await fs.create(REGRESSIONS_DIR, "dir").catch(() => undefined);
  let taken = new Set<string>();
  try { taken = new Set((await fs.list(REGRESSIONS_DIR)).entries.map((e) => e.name)); } catch { /* empty */ }
  const base = checkSlug(d.title);
  let name = `${base}.md`;
  for (let k = 2; taken.has(name); k++) name = `${base}-${k}.md`;
  const path = `${REGRESSIONS_DIR}/${name}`;
  await fs.write(path, checkFileText(d, now), { expected_hash: null, encoding: "utf-8", bom: false });
  return path;
}
