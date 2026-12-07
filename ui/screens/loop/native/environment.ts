// Project environment checks used by the Loop template/environment cards. This slice only DETECTS a test command
// from the project's manifest; it never runs a command. Running is a separate approval-gated host feature.
import type { FsApi } from "../../explorer/fs";
import { hostErrorCode } from "../../../kit/src/host-error.ts";

export type DetectFs = Pick<FsApi, "read"> & Partial<Pick<FsApi, "list">>;
export const DETECTED_TEST = "<detected-test-command>";
/** The Factory's Structure verify command until detection fills it; never the test command's placeholder. */
export const DETECTED_STRUCTURE = "<detected-structure-command>";

// Only "no such file" means absent. A read that fails for any other reason (permissions, I/O) must throw, because
// treating it as absent makes the Loop report "no test command" for a project that has one.
const NOT_FOUND_CODES = new Set(["not_found", "missing", "ENOENT"]);

async function exists(fs: DetectFs, path: string, limit = 200_000): Promise<boolean> {
  try {
    const r = await fs.read(path, limit);
    return r.status === "ok";
  } catch (e) {
    if (NOT_FOUND_CODES.has(hostErrorCode(e))) return false;
    throw e;
  }
}

/** The file's text, or null when the file is absent or not readable as text. Any other read error throws. */
async function readOptionalText(fs: DetectFs, path: string, limit: number): Promise<string | null> {
  try {
    const r = await fs.read(path, limit);
    return r.status === "ok" ? r.text : null;
  } catch (e) {
    if (NOT_FOUND_CODES.has(hostErrorCode(e))) return null;
    throw e;
  }
}

/**
 * The manifest's fields, or null when there is no text. A malformed package.json is a real "no commands" and is
 * not an error: the project still gets a Loop, just without a detected test command.
 */
function parseManifest(text: string | null): { scripts?: Record<string, unknown> } | null {
  if (!text) return null;
  try {
    return JSON.parse(text) as { scripts?: Record<string, unknown> } | null;
  } catch {
    return null;
  }
}

/** Folder names directly under code/ (the linked clones). A missing code/ is none; any other listing error throws. */
async function linkedCloneNames(fs: DetectFs): Promise<string[]> {
  if (!fs.list) return [];
  try {
    const listed = await fs.list("code");
    return listed.entries.filter((e) => e.kind === "dir").map((e) => e.name);
  } catch (e) {
    if (NOT_FOUND_CODES.has(hostErrorCode(e))) return [];
    throw e;
  }
}

/** The Mac's ProjectEnvironmentInspector shape, limited to a test command the desktop can prove from a manifest. */
/**
 * The pytest command for this machine: `-m` runs pytest with the same interpreter that runs the code, so a stale `pytest`
 * launcher on the PATH cannot break it. Windows usually has `python`, not `python3` (the shell there is cmd.exe).
 */
export function pytestCommand(platform: string = typeof navigator !== "undefined" ? navigator.platform ?? "" : ""): string {
  return /^win/i.test(platform) ? "python -m pytest" : "python3 -m pytest";
}

/** The install command that matches the lockfile the project has (steps run in different shells, so no shell `if`). */
async function detectInstall(fs: DetectFs, path: (name: string) => string): Promise<string> {
  for (const f of ["package-lock.json", "npm-shrinkwrap.json"]) if (await exists(fs, path(f), 20_000_000)) return "npm ci";
  if (await exists(fs, path("pnpm-lock.yaml"), 20_000_000)) return "pnpm install --frozen-lockfile";
  if (await exists(fs, path("yarn.lock"), 20_000_000)) return "yarn install --frozen-lockfile";
  return "npm install --no-audit --no-fund";
}

export async function detectTestCommand(fs: DetectFs, prefix = ""): Promise<{ command: string | null; reason: string; setup?: string }> {
  const path = (name: string) => (prefix ? `${prefix}/${name}` : name);
  const test = parseManifest(await readOptionalText(fs, path("package.json"), 500_000))?.scripts?.test;
  // `npm init` writes a placeholder test script that only fails; it is not a test command.
  if (typeof test === "string" && test.trim() !== "" && !/no test specified/i.test(test)) {
    return { command: "npm test", reason: "package.json declares a test script.", setup: await detectInstall(fs, path) };
  }
  if (await exists(fs, path("Package.swift"))) return { command: "swift test", reason: "Swift Package manifest found." };
  if (await exists(fs, path("pyproject.toml")) || await exists(fs, path("pytest.ini")) || await exists(fs, path("tox.ini"))) return { command: pytestCommand(), reason: "Python test configuration found." };
  if (await exists(fs, path("Makefile"))) {
    const makefile = await readOptionalText(fs, path("Makefile"), 500_000);
    if (makefile !== null && /^test\s*:/m.test(makefile)) return { command: "make test", reason: "Makefile has a test target." };
  }
  return { command: null, reason: "No test command could be detected from package.json, Package.swift, Python config or Makefile." };
}


/** A command that checks the code's structure without running it: lint script, TypeScript, or Ruff. */
export async function detectStructureCommand(fs: DetectFs, prefix = ""): Promise<{ command: string | null; reason: string }> {
  const path = (name: string) => (prefix ? `${prefix}/${name}` : name);
  const lint = parseManifest(await readOptionalText(fs, path("package.json"), 500_000))?.scripts?.lint;
  if (typeof lint === "string" && lint.trim() !== "") return { command: "npm run lint", reason: "package.json declares a lint script." };
  if (await exists(fs, path("tsconfig.json"))) return { command: "npx tsc --noEmit", reason: "tsconfig.json found." };
  if (await exists(fs, path("ruff.toml")) || await exists(fs, path(".ruff.toml"))) return { command: "ruff check .", reason: "Ruff configuration found." };
  const pyproject = await readOptionalText(fs, path("pyproject.toml"), 500_000);
  if (pyproject !== null && /^\[tool\.ruff/m.test(pyproject)) return { command: "ruff check .", reason: "pyproject.toml configures Ruff." };
  return { command: null, reason: "No lint script, tsconfig.json or Ruff configuration found." };
}

/** Detect the structure check at the project root, else in the first linked clone under code/. */
export async function detectProjectStructureCommand(fs: DetectFs): Promise<{ command: string | null; prefix: string }> {
  const root = await detectStructureCommand(fs);
  if (root.command) return { command: root.command, prefix: "" };
  for (const name of await linkedCloneNames(fs)) {
    const found = await detectStructureCommand(fs, `code/${name}`);
    if (found.command) return { command: found.command, prefix: `code/${name}` };
  }
  return { command: null, prefix: "" };
}

/** Detect the test command at the project root, else in the first linked clone under code/. */
export async function detectProjectTestCommand(fs: DetectFs): Promise<{ command: string | null; reason: string; prefix: string; setup?: string }> {
  const root = await detectTestCommand(fs);
  if (root.command) return { ...root, prefix: "" };
  for (const name of await linkedCloneNames(fs)) {
    const found = await detectTestCommand(fs, `code/${name}`);
    if (found.command) return { ...found, prefix: `code/${name}` };
  }
  return { ...root, prefix: "" };
}
