// Permission mode explanations (S-G). The mode chip itself is the S-B PermissionChip.
import type { PermissionMode } from "../route";

export const MODE_EXPLANATION: Record<PermissionMode, string> = {
  ask: "Ask: you confirm each edit and command.",
  "accept-edits": "Accept Edits: file edits inside the project are applied without asking. Commands, network access and extension tools still ask.",
  bypass: "Bypass is on: tools run without asking, including commands that change or delete files. Switch back to Ask in the Permissions menu.",
};
