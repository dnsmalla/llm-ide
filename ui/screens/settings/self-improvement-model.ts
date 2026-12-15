// Settings → Self-improvement: what is in `<project>/system/self-improvement/` and the two things a person adds by
// hand there: a project memory fact (through the core, which refuses secrets) and a Loop regression check (a file in
// `regressions/` whose `verify` command the Regression stage runs on every sweep). Pure apart from the fs it is given.
import type { FsApi } from "../explorer/fs.ts";
import { REGRESSIONS_DIR, listRegressionChecks, parseCheck, type RegressionCheck } from "#loop-core/regression.ts";
import { SELF_IMPROVEMENT_DIR, createSelfImprovementFolder } from "#loop-core/lessons.ts";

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
export type { RegressionCheck };
export interface SiFolder { files: SiFile[]; checks: RegressionCheck[] }

/** The generated index that tells the app what the Regression input folder contains and where its reports go. */
export const REGRESSION_INDEX = `${REGRESSIONS_DIR}/index.json`;
/** Where a Regression loop's run reports go: loop-kit's archiveRoot for such a loop (pinned by a test). */
export const REGRESSION_OUTPUT = "llm-doc/regression";
export interface RegressionIndex {
  version: 1;
  input: string;
  output: string;
  files: { name: string; path: string; title: string }[];
}

/** The one canonical index text. It contains names and display titles only, never a command (which can hold secrets). */
export function regressionIndexText(checks: readonly RegressionCheck[]): string {
  const files = [...checks]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((c) => ({ name: c.path.slice(c.path.lastIndexOf("/") + 1), path: c.path, title: c.title }));
  const index: RegressionIndex = { version: 1, input: REGRESSIONS_DIR, output: REGRESSION_OUTPUT, files };
  return `${JSON.stringify(index, null, 2)}\n`;
}

/**
 * Keeps `regressions/index.json` current. It is the app's managed map of input folder, report folder and file names;
 * checks remain the source of truth, so a manually added or removed `.md` is reflected on the next read. A read-only
 * or broken folder never makes Settings fail: the index is best effort.
 */
export async function syncRegressionIndex(fs: Pick<SiFs, "read" | "write">, checks: readonly RegressionCheck[]): Promise<void> {
  const wanted = regressionIndexText(checks);
  try {
    const current = await fs.read(REGRESSION_INDEX, 1_000_000);
    if (current.status === "ok" && current.text === wanted) return;
    await fs.write(REGRESSION_INDEX, wanted, { expected_hash: current.hash, encoding: "utf-8", bom: false });
  } catch {
    try { await fs.write(REGRESSION_INDEX, wanted, { expected_hash: null, encoding: "utf-8", bom: false }); } catch { /* read-only project */ }
  }
}

/** Read an existing check into the add/edit form, preserving its explanation body. */
export async function readCheckDraft(fs: Pick<SiFs, "read">, path: string): Promise<CheckDraft> {
  const r = await fs.read(path, 2_000_000);
  if (r.status !== "ok" || typeof r.text !== "string") throw new Error("The check file could not be read.");
  const parsed = parseCheck(r.text);
  const end = r.text.indexOf("\n---", 3);
  const body = end >= 0 ? r.text.slice(end + 4).replace(/^\s*\n/, "").trim() : "";
  return { title: parsed?.prompt ?? "", verify: parsed?.verify ?? "", why: body };
}

/** Update one check, refusing a file that changed since it was read. */
export async function updateRegressionCheck(fs: Pick<SiFs, "read" | "write">, path: string, d: CheckDraft, now = new Date()): Promise<void> {
  const problem = checkProblem(d);
  if (problem) throw new Error(problem);
  const current = await fs.read(path, 2_000_000);
  if (current.status !== "ok" || typeof current.text !== "string" || current.hash === null) throw new Error("The check file changed; reload and try again.");
  await fs.write(path, checkFileText(d, now), { expected_hash: current.hash, encoding: "utf-8", bom: false });
}

export async function loadFolder(fs: Pick<FsApi, "list" | "read" | "write">): Promise<SiFolder> {
  let entries: Awaited<ReturnType<FsApi["list"]>>["entries"] = [];
  try { entries = (await fs.list(SELF_IMPROVEMENT_DIR)).entries; } catch { /* no folder yet */ }
  const files = SI_FILES.map((f) => {
    const e = entries.find((x) => x.name === f.name);
    return { ...f, path: `${SELF_IMPROVEMENT_DIR}/${f.name}`, exists: !!e, sizeBytes: e?.kind === "file" ? e.size : 0 };
  });
  const checks = await listRegressionChecks(fs);
  await syncRegressionIndex(fs, checks);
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
