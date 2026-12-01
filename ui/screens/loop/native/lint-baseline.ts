// What the Factory baseline tells the person about a lint that fails before the first change: the commit subject of
// the auto-fix, the trail and card lines, and the instruction the Implement step gets for the findings left over.
// Pure. The run itself (run, fix, guard, commit, re-run) is runBaselineCheck in stage-exec.ts.
import { fencedBlock } from "./factory.ts";
import { headAndTail } from "./loopback.ts";

/** Commit subject of the auto-fix commit; the linter's name is the only variable part. */
export const lintCommitSubject = (tool: string): string => `style: auto-fix lint (${tool})`;

/** Trail and card line for a lint the run fixed before its first change. */
export const lintFixedNote = (tool: string, files: number): string => `Lint auto-fixed before the change (${tool}, ${files} ${files === 1 ? "file" : "files"}).`;

/** Trail and card line for lint findings the agent has to fix in its Implement step. */
export const lintLeftNote = (findings: number): string => `Lint: ${findings} ${findings === 1 ? "finding" : "findings"} left for the agent.`;

/**
 * The number of findings in a linter's output: the `path:line[:col]: message` lines most linters print. When none
 * match (another format), the non-blank lines are counted instead, so the number is never a silent zero.
 */
export function countLintFindings(output: string): number {
  const lines = output.split("\n");
  const located = lines.filter((line) => /^\S.*?:\d+(?::\d+)?:/.test(line)).length;
  return located > 0 ? located : lines.filter((line) => line.trim() !== "").length;
}

/** The Implement instruction for lint findings that survive the baseline auto-fix. The output is capped and fenced as data. */
export function lintLeftSection(output: string): string {
  return [
    "The lint check already fails on the untouched branch, and the auto-fix could not clear it.",
    "Before anything else in this step, fix ONLY these remaining lint findings (lint rules, not behaviour). Do not change other code for them.",
    ...fencedBlock(headAndTail(output, 4_000)),
  ].join("\n");
}
