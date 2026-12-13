// The model picker's action notice (the Mac's ComposerCatalog): "Allow tools", which writes the same Model-routing
// switch the Mac's composer writes. Provider tools stay off by default (ADR 0026); this is the one-click way on.
import type { CoreTransport } from "./transport";
import type { PlainChatReason } from "./route";

export const TOOLS_NOTICE = { text: "Tools on provider models are off: these models answer in ask and document modes only.", label: "Allow tools" } as const;

export type ModelNoticeKind = "tools";

/** Which notices the picker offers: tools when a chat is plain because tools are off. */
export function modelNotices(opts: { plainChat: PlainChatReason | null | undefined }): ModelNoticeKind[] {
  return opts.plainChat === "toolsOff" ? ["tools"] : [];
}

/** The Mac's one-click "Allow tools": PUT the same Model-routing switch Settings edits. */
export async function enableProviderTools(core: Pick<CoreTransport, "json">): Promise<void> {
  await core.json("PUT", "/kb/providers/settings", { toolsEnabled: true });
}
