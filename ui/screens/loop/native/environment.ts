// Project environment checks used by the Loop template/environment cards. This slice only DETECTS a test command
// from the project's manifest; it never runs a command. Running is a separate approval-gated host feature.
import type { FsApi } from "../../explorer/fs";

export type DetectFs = Pick<FsApi, "read"> & Partial<Pick<FsApi, "list">>;
export const DETECTED_TEST = "<detected-test-command>";
/** The Factory's Structure verify command until detection fills it; never the test command's placeholder. */
export const DETECTED_STRUCTURE = "<detected-structure-command>";

function codeOf(e: unknown): string {
  return typeof e === "object" && e !== null && typeof (e as { code?: unknown }).code === "string" ? (e as { code: string }).code : "";
}

async function exists(fs: DetectFs, path: string, limit = 200_000): Promise<boolean> {
  try {
    const r = await fs.read(path, limit);
    return r.status === "ok";
  } catch (e) {
    if (codeOf(e) === "missing" || codeOf(e) === "not_found") return false;
    return false;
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
  try {
    const pkg = await fs.read(path("package.json"), 500_000);
    if (pkg.status === "ok" && pkg.text) {
      const script = JSON.parse(pkg.text) as { scripts?: Record<string, unknown> };
      const test = script.scripts?.test;
      // `npm init` writes a placeholder test script that only fails; it is not a test command.
      if (typeof test === "string" && test.trim() !== "" && !/no test specified/i.test(test)) {
        return { command: "npm test", reason: "package.json declares a test script.", setup: await detectInstall(fs, path) };
      }
    }
  } catch { /* no package.json */ }
  if (await exists(fs, path("Package.swift"))) return { command: "swift test", reason: "Swift Package manifest found." };
  if (await exists(fs, path("pyproject.toml")) || await exists(fs, path("pytest.ini")) || await exists(fs, path("tox.ini"))) return { command: pytestCommand(), reason: "Python test configuration found." };
  if (await exists(fs, path("Makefile"))) {
    try {
      const mk = await fs.read(path("Makefile"), 500_000);
      if (mk.status === "ok" && mk.text && /^test\s*:/m.test(mk.text)) return { command: "make test", reason: "Makefile has a test target." };
    } catch { /* ignore */ }
  }
  return { command: null, reason: "No test command could be detected from package.json, Package.swift, Python config or Makefile." };
}


/** A command that checks the code's structure without running it: lint script, TypeScript, or Ruff. */
export async function detectStructureCommand(fs: DetectFs, prefix = ""): Promise<{ command: string | null; reason: string }> {
  const path = (name: string) => (prefix ? `${prefix}/${name}` : name);
  try {
    const pkg = await fs.read(path("package.json"), 500_000);
    if (pkg.status === "ok" && pkg.text) {
      const parsed = JSON.parse(pkg.text) as { scripts?: Record<string, unknown> };
      if (typeof parsed.scripts?.lint === "string" && parsed.scripts.lint.trim() !== "") return { command: "npm run lint", reason: "package.json declares a lint script." };
    }
  } catch { /* no package.json */ }
  if (await exists(fs, path("tsconfig.json"))) return { command: "npx tsc --noEmit", reason: "tsconfig.json found." };
  if (await exists(fs, path("ruff.toml")) || await exists(fs, path(".ruff.toml"))) return { command: "ruff check .", reason: "Ruff configuration found." };
  try {
    const py = await fs.read(path("pyproject.toml"), 500_000);
    if (py.status === "ok" && py.text && /^\[tool\.ruff/m.test(py.text)) return { command: "ruff check .", reason: "pyproject.toml configures Ruff." };
  } catch { /* no pyproject.toml */ }
  return { command: null, reason: "No lint script, tsconfig.json or Ruff configuration found." };
}

/** Detect the structure check at the project root, else in the first linked clone under code/. */
export async function detectProjectStructureCommand(fs: DetectFs): Promise<{ command: string | null; prefix: string }> {
  const root = await detectStructureCommand(fs);
  if (root.command || !fs.list) return { command: root.command, prefix: "" };
  try {
    for (const e of (await fs.list("code")).entries) {
      if (e.kind !== "dir") continue;
      const found = await detectStructureCommand(fs, `code/${e.name}`);
      if (found.command) return { command: found.command, prefix: `code/${e.name}` };
    }
  } catch { /* no code folder */ }
  return { command: null, prefix: "" };
}

/** Detect the test command at the project root, else in the first linked clone under code/. */
export async function detectProjectTestCommand(fs: DetectFs): Promise<{ command: string | null; reason: string; prefix: string; setup?: string }> {
  const root = await detectTestCommand(fs);
  if (root.command) return { ...root, prefix: "" };
  if (!fs.list) return { ...root, prefix: "" };
  try {
    const entries = (await fs.list("code")).entries;
    for (const e of entries) {
      if (e.kind !== "dir") continue;
      const found = await detectTestCommand(fs, `code/${e.name}`);
      if (found.command) return { ...found, prefix: `code/${e.name}` };
    }
  } catch { /* no code folder */ }
  return { ...root, prefix: "" };
}
