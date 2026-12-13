// The chat's approval policy (ADR 0026), the same for every driver: the permission setting (Ask / Accept edits /
// Bypass), the saved project rules, and what an "Always allow" answer saves. The Claude engine's canUseTool and the
// provider adapter's tool bridge both read it, so a rule saved on one provider holds on every other. A tool's own
// safety gate ('blocked') always runs first and is never skipped by anything here.
import {
  isAllowedByRule, suggestRule, addRule, grantSessionEdits, hasSessionEdits,
} from '../../kb/tool-permissions.mjs';
import { bashNeedsPerCallApproval } from '../tools/gates.mjs';

const isShell = (name) => name === 'Bash' || name === 'run-bash';

/**
 * @param {{ userId: string, workspaceRoot?: string, chatSessionId?: string|null, permissionMode?: string|null }} o
 */
export function approvalPolicy({ userId, workspaceRoot, chatSessionId, permissionMode }) {
  // `allowAll` skips the approval PROMPT only: every caller runs its gate first, and 'blocked' is final in both modes.
  const allowAll = permissionMode === 'bypass';
  const acceptEdits = permissionMode === 'accept-edits';
  return {
    allowAll,
    acceptEdits,
    /** A saved project rule short-circuits the prompt tier in every mode; never for a per-call shell command. */
    ruleAllows(name, input) {
      if (isShell(name) && bashNeedsPerCallApproval(input?.command, workspaceRoot)) return false;
      return isAllowedByRule(userId, workspaceRoot, name, input);
    },
    editsAllowed: () => allowAll || acceptEdits || hasSessionEdits(userId, chatSessionId),
    /**
     * What an "always allow" answer saves for this call. Edits are a CHAT grant (Claude Code's "allow all edits during
     * this session"); shell commands a project prefix rule; act tools a project tool rule. A rule needs a project to be
     * scoped to: with none, only "once" is offered.
     */
    suggestionFor(name, input) {
      if (name === 'Edit' || name === 'Write') {
        return chatSessionId ? { toolName: name, scope: 'session', label: 'all edits in this chat' } : null;
      }
      if (!workspaceRoot) return null;
      // A sensitive-path / expanding shell command is approved per call only: a saved prefix rule must never cover it.
      if (isShell(name) && bashNeedsPerCallApproval(input?.command, workspaceRoot)) return null;
      const rule = suggestRule(name, input);
      return rule ? { ...rule, scope: 'project' } : null;
    },
    /** Save exactly the rule the card offered. No suggestion (a compound command) means it was only ever "once". */
    remember(suggestion) {
      if (suggestion?.scope === 'session') grantSessionEdits(userId, chatSessionId);
      else if (suggestion) addRule(userId, workspaceRoot, suggestion.toolName, suggestion.pattern);
    },
  };
}
