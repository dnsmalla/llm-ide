// Known linters for the Factory baseline. The table lives in lint-tools.json (the host derives the auto-fixer from the
// same file, desktop/workspace-core/src/loops/lint.rs), so both sides agree on what counts as a linter.
import table from "./lint-tools.json" with { type: "json" };

interface FixSpec { insert?: string[]; drop?: string[]; replace?: Record<string, string> }
interface LintToolSpec { tool: string; match: string[]; requires?: string[]; fix: FixSpec | null; findingsExit: number[] }
interface LintTable { wrappers: string[][]; tools: LintToolSpec[] }

const LINT_TABLE = table as LintTable;
/** Shell syntax that makes a command more than one invocation (a background `&` included): never a linter. */
const COMPOUND_RE = /[&;|<>`\n\r]|\$\(/;

/**
 * The lint tool a stage command runs, whether the host can auto-fix it, and the exit codes that mean "ran and found
 * problems" (`findingsExit`). Null when the command is not a known linter.
 */
export function lintOf(command: string | null | undefined): { tool: string; fixable: boolean; findingsExit: number[] } | null {
  const spec = lintSpecOf(command);
  return spec === null ? null : { tool: spec.tool, fixable: spec.fix !== null, findingsExit: spec.findingsExit };
}

/** The table entry a command matches, or null. Exported for the tests and for the Rust mirror's parity check. */
export function lintSpecOf(command: string | null | undefined): LintToolSpec | null {
  const text = command?.trim() ?? "";
  if (text === "" || COMPOUND_RE.test(text)) return null;
  let tokens = text.split(/\s+/);
  for (const wrapper of LINT_TABLE.wrappers) {
    if (wrapper.every((tok, i) => tokens[i] === tok)) { tokens = tokens.slice(wrapper.length); break; }
  }
  for (const spec of LINT_TABLE.tools) {
    if (!spec.match.every((tok, i) => tokens[i] === tok)) continue;
    if (spec.requires && !spec.requires.every((tok) => tokens.includes(tok))) continue;
    return spec;
  }
  return null;
}
