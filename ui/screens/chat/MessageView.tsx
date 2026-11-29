// One message: user bubble or assistant parts (streamed text, tool cards, notices). Memoised so a stream
// only re-renders the last message; inside it only the open tail of the text re-parses.
import { editPreviewFor } from "./plan/EditPreview";
import { memo, useId, useState } from "react";
import { Icon, StatusBanner } from "@llmide/ui-kit";
import { Markdown } from "./MarkdownView";
import { shellBus } from "../shell/bus";
import { ModeBadge, ModelBadge } from "./badges/Badges";
import { textOf, type AssistantMessage, type Message, type Notice, type TextPart, type ToolPart } from "./state";
import { billableTokens, compactTokenCount, usageTooltip } from "./usage";
import { segmentParts, stepGroupLabel, stepState, stepSummary, type Segment, type StepState } from "./tool-steps";

export interface FileRefs {
  /** Project-relative path for a path found in a tool's arguments, or null when it is not inside the open project. */
  resolve(raw: string): string | null;
  open(rel: string): void;
}

export interface MessageHost {
  onOpenLink?: (href: string) => void;
  onCopy?: (text: string) => void;
  /** "Open in Explorer" for tool calls that name a file. */
  files?: FileRefs;
  /** Retry the failed turn from the message itself. */
  onRetry?: () => void;
  /** On a "continued from a summary" notice: send the full history with the next message (one message). */
  onFullHistoryNext?: () => void;
  /** Put one of your messages back into the composer to change and send it. */
  onEdit?: (text: string) => void;
  /** Send one of your messages again as a new turn. */
  onResend?: (text: string, messageId: string) => void;
}

const PATH_KEYS = ["file_path", "path", "filePath", "notebook_path"] as const;

/** The file a tool call names (`file_path`/`path` argument), from the raw args JSON. Never throws; capped. */
export function fileArgOf(args: string): string | null {
  if (!args || args.length > 20_000) return null;
  try {
    const o: unknown = JSON.parse(args);
    if (o && typeof o === "object" && !Array.isArray(o)) {
      for (const k of PATH_KEYS) {
        const v = (o as Record<string, unknown>)[k];
        if (typeof v === "string" && v.length > 0 && v.length <= 4096 && !v.includes("\0")) return v;
      }
    }
  } catch {
    // partial or non-JSON arguments while streaming
  }
  return null;
}

/** Characters of a tool output shown before "Show more"; each step reveals this much more. */
export const TOOL_PREVIEW_CHARS = 1_500;
export const TOOL_ARGS_PREVIEW_CHARS = 600;

export function clipPreview(text: string, shown: number): { text: string; rest: number } {
  return text.length <= shown ? { text, rest: 0 } : { text: text.slice(0, shown), rest: text.length - shown };
}

/** Characters of one message rendered before "Show more"; each click reveals this much more. */
export const RENDER_CAP_CHARS = 1_000_000;

/** The blocks to render within `limit` characters (a block crossing the limit is cut at a line end) and what is left. */
export function windowBlocks(blocks: readonly string[], limit: number): { blocks: string[]; hidden: number } {
  const out: string[] = [];
  let used = 0, total = 0;
  for (const b of blocks) total += b.length;
  for (const b of blocks) {
    if (used + b.length <= limit) { out.push(b); used += b.length; continue; }
    const room = limit - used;
    if (room > 0) {
      const cut = b.lastIndexOf("\n", room - 1);
      const keep = cut > 0 ? cut + 1 : room;
      out.push(b.slice(0, keep)); used += keep;
    }
    break;
  }
  return { blocks: out, hidden: total - used };
}

function StreamingText({ part, host, live }: { part: TextPart; host: MessageHost; live: boolean }) {
  const [limit, setLimit] = useState(RENDER_CAP_CHARS);
  const all = part.open + part.line ? [...part.sealed, part.open + part.line] : part.sealed;
  const w = windowBlocks(all, limit);
  // Blocks are keyed by index: sealed ones never change, so memoised Markdown skips them while the stream continues.
  return (
    <>
      {w.blocks.map((block, i) => <Markdown key={i} text={block} onOpenLink={host.onOpenLink} onCopy={host.onCopy} />)}
      {w.hidden > 0 && (
        <button type="button" className="chat-link-btn" onClick={() => setLimit(limit + RENDER_CAP_CHARS)}>
          Show more ({w.hidden.toLocaleString("en-US")} characters not shown)
        </button>
      )}
      {live && w.hidden === 0 && <span className="chat-caret" aria-hidden="true" />}
    </>
  );
}

function prettyArgs(args: string): string {
  try { return JSON.stringify(JSON.parse(args), null, 2); } catch { return args; }
}

/**
 * `settled` is set once the reply it belongs to has ended without this tool's result: a stopped or failed turn must not
 * leave its tool step spinning as "running".
 */
/** The status mark of a step: a spinner while it runs, its kind's icon once done, a cross when it failed. */
function StepMark({ state, icon }: { state: StepState; icon: Parameters<typeof Icon>[0]["name"] }) {
  if (state === "running") return <span className="chat-spinner" aria-hidden="true" />;
  return <Icon name={state === "failed" ? "x" : icon} size={13} />;
}

export function ToolCard({ tool, files, settled }: { tool: ToolPart; files?: FileRefs; settled?: "stopped" | "failed" }) {
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState(TOOL_PREVIEW_CHARS);
  const state = stepState(tool, settled);
  const step = stepSummary(tool.name, tool.args, state);
  const bodyId = `tool-${tool.id || tool.index}`;
  const res = tool.result ? clipPreview(tool.result.text, shown) : null;
  const fileRaw = files && !tool.argsTruncated ? fileArgOf(tool.args) : null;
  const fileRel = fileRaw !== null && files ? files.resolve(fileRaw) : null;
  const args = clipPreview(prettyArgs(tool.args), TOOL_ARGS_PREVIEW_CHARS * (shown / TOOL_PREVIEW_CHARS));
  return (
    <div className="chat-tool" data-state={state}>
      <button type="button" className="chat-tool-head" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)}>
        <span className="chat-tool-mark"><StepMark state={state} icon={step.icon} /></span>
        <span className="chat-tool-name" title={tool.name}>{step.verb}</span>
        {step.target ? <span className="chat-tool-target" title={step.target}>{step.target}</span> : null}
        <span className={state === "running" ? "chat-sr-only" : "chat-tool-state"}>{state === "done" ? "" : state}</span>
        <span className="chat-tool-chevron"><Icon name={open ? "chevron-down" : "chevron-right"} size={12} /></span>
      </button>
      {open && (
        <div id={bodyId} className="chat-tool-body">
          {fileRel !== null && files && (
            <button type="button" className="chat-link-btn" onClick={() => files.open(fileRel)}>Open in Explorer</button>
          )}
          {editPreviewFor(tool, files?.resolve)}
          {tool.args && <pre className="chat-tool-args" aria-label="Arguments">{args.text}{args.rest > 0 ? "\n…" : ""}</pre>}
          {res && <pre className="chat-tool-out" aria-label="Output">{res.text}{res.rest > 0 ? "\n…" : ""}</pre>}
          {res && res.rest > 0 && (
            <button type="button" className="chat-link-btn" onClick={() => setShown(shown + TOOL_PREVIEW_CHARS * 4)}>
              Show more ({res.rest.toLocaleString("en-US")} characters left)
            </button>
          )}
          {tool.result?.truncated && <p className="chat-muted">Output was shortened by the core.</p>}
          {tool.argsTruncated && <p className="chat-muted">Arguments were shortened.</p>}
        </div>
      )}
    </div>
  );
}

/** A run of consecutive steps folded into one row: the running step while live, else "N steps". */
function ToolGroup({ tools, files, settled }: { tools: Array<{ part: ToolPart; index: number }>; files?: FileRefs; settled?: "stopped" | "failed" }) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const states = tools.map((t) => stepState(t.part, settled));
  const runningAt = states.indexOf("running");
  const state: StepState = runningAt >= 0 ? "running" : states.includes("failed") ? "failed" : "done";
  const current = runningAt >= 0 ? stepSummary(tools[runningAt]!.part.name, tools[runningAt]!.part.args, "running") : null;
  return (
    <div className="chat-tool-group" data-state={state}>
      <button type="button" className="chat-tool-head" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)}>
        <span className="chat-tool-mark"><StepMark state={state} icon="list-checks" /></span>
        <span className="chat-tool-name">{current ? current.verb : stepGroupLabel(states)}</span>
        {current?.target ? <span className="chat-tool-target">{current.target}</span> : current ? <span className="chat-tool-target">{stepGroupLabel(states)}</span> : null}
        <span className="chat-tool-chevron"><Icon name={open ? "chevron-down" : "chevron-right"} size={12} /></span>
      </button>
      {open && (
        <div id={bodyId} className="chat-tool-group-body">
          {tools.map((t) => <ToolCard key={t.part.id || `i${t.part.index}-${t.index}`} tool={t.part} files={files} settled={settled} />)}
        </div>
      )}
    </div>
  );
}

/** The model's summarized thinking: a quiet live tail while it thinks, then one folded row. */
function ThinkingBlock({ text, live }: { text: string; live: boolean }) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  return (
    <div className="chat-thinking" data-live={live ? "true" : undefined}>
      <button type="button" className="chat-thinking-head" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)}>
        <Icon name="brain" size={13} />
        <span>{live ? "Thinking" : "Thought process"}</span>
        <Icon name={open ? "chevron-down" : "chevron-right"} size={12} />
      </button>
      {open
        ? <div id={bodyId} className="chat-thinking-body">{text}</div>
        : live ? <p className="chat-thinking-tail" aria-hidden="true">{text.slice(-240)}</p> : null}
    </div>
  );
}

function renderSegments(segments: Segment[], host: MessageHost, settled: "stopped" | "failed" | undefined, liveAt: number | null, skipText = false) {
  return segments.map((seg, i) => {
    if (seg.kind === "group") return <ToolGroup key={`g${seg.tools[0]!.index}`} tools={seg.tools} files={host.files} settled={settled} />;
    const p = seg.part;
    if (p.kind === "text") return skipText ? null : <StreamingText key={seg.index} part={p} host={host} live={liveAt === seg.index} />;
    return <ToolCard key={p.id || `i${p.index}-${i}`} tool={p} files={host.files} settled={settled} />;
  });
}

function NoticeLine({ n, host }: { n: Notice; host: MessageHost }) {
  const text = n.count > 1 ? `${n.text} (x${n.count})` : n.text;
  const message = n.kind === "chat_continued" && host.onFullHistoryNext
    ? <>{text} <button type="button" className="chat-link-btn" onClick={host.onFullHistoryNext}>Send the full history with my next message</button></>
    : n.kind === "mcp_status"
    ? <>{text} <button type="button" className="chat-link-btn" onClick={() => shellBus.publish({ type: "goto-section", section: "library", anchor: "mcp-plugins" })}>Open</button></>
    : text;
  return <StatusBanner severity={n.level === "error" ? "error" : n.level === "warning" ? "warning" : "info"} message={message} />;
}

/** The Mac's collapsed-reply preview (MarkdownRenderer.plainTextPreview): links to text, structural marks dropped,
 *  whitespace collapsed, at most 160 characters. Plain text only; React escapes it. */
export function replyPreview(markdown: string, limit = 160): string {
  const s = markdown
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[`#*_>~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > limit ? `${s.slice(0, limit)}\u2026` : s;
}

function Assistant({ m, host, collapsed, collapsible, onToggle }: { m: AssistantMessage; host: MessageHost } & CollapseProps) {
  const live = m.status === "streaming";
  const settled = live ? undefined : m.status === "error" ? "failed" : "stopped";
  const lastIdx = m.parts.length - 1;
  const text = m.parts.map((p) => (p.kind === "text" ? textOf(p) : "")).join("").trim();
  // The Mac folds only the reply text: tool steps, notices and the stopped/failed status stay visible, and a reply
  // with no text (or one still streaming) is never folded.
  const fold = collapsed === true && !live && text !== "";
  const segments = segmentParts(m.parts);
  const liveAt = live && m.parts[lastIdx]?.kind === "text" ? lastIdx : null;
  return (
    <article className="chat-msg chat-assistant" aria-label={fold ? "Assistant message (collapsed)" : "Assistant message"} aria-busy={live}>
      <header className="chat-msg-head">
        <span className="chat-role">llm-agent</span>
        {m.mode ? <ModeBadge mode={m.mode} resolved={null} /> : null}
        {m.model ? <ModelBadge model={m.model} /> : null}
        <span className="chat-actions" role="group" aria-label="Reply actions">
          {m.usage && !live ? <span className="chat-usage" title={usageTooltip(m.usage)}>{compactTokenCount(billableTokens(m.usage))} tokens{m.costUsd != null && m.costUsd > 0 ? ` · $${m.costUsd.toFixed(4)}` : ""}</span> : null}
          {host.onCopy && text && !live ? <button type="button" className="chat-copy" onClick={() => host.onCopy!(text)} aria-label="Copy the reply">Copy</button> : null}
        </span>
      </header>
      <div className="chat-assistant-body">
        {/* Live only until the first step or reply text: after that the steps say what is happening. */}
        {m.thinking ? <ThinkingBlock text={m.thinking} live={live && m.parts.length === 0} /> : null}
        {fold
          ? <>
              {renderSegments(segments, host, settled, null, true)}
              <button type="button" className="chat-collapsed" title="Show full reply" aria-label="Show full reply" aria-expanded={false} onClick={() => onToggle?.(m.id, true)}>
                <span className="chat-muted">{replyPreview(text)}</span>
                <span aria-hidden="true" className="chat-muted"> {"\u25BE"}</span>
              </button>
            </>
          : renderSegments(segments, host, settled, liveAt)}
        {live && m.parts.length === 0 && !m.thinking && <p className="chat-muted chat-thinking-wait" role="status">Thinking…</p>}
        {m.notices.filter((n) => n.visible).map((n, i) => <NoticeLine key={i} n={n} host={host} />)}
        {m.interrupted && <p className="chat-muted" role="status">Interrupted.</p>}
        {m.status === "aborted" && <p className="chat-muted">Stopped.</p>}
        {m.status === "error" && host.onRetry ? <button type="button" className="chat-link-btn" onClick={host.onRetry}>Retry this turn</button> : null}
        {collapsible && onToggle && !fold && !live && <button type="button" className="chat-link-btn" aria-expanded={true} aria-label="Collapse this reply" onClick={() => onToggle(m.id, false)}>Collapse</button>}
      </div>
    </article>
  );
}

export interface CollapseProps {
  /** An older assistant reply the reader has not expanded: shown as a one-line preview. */
  collapsed?: boolean;
  /** An older reply (not the latest): an expanded one offers Collapse. */
  collapsible?: boolean;
  /** Stable across renders (the row stays memoised while another message streams): expand or fold reply `id`. */
  onToggle?: (id: string, expand: boolean) => void;
}

export const MessageView = memo(function MessageView({ m, host, collapsed, collapsible, onToggle }: { m: Message; host: MessageHost } & CollapseProps) {
  if (m.role === "user") {
    // The Mac labels each turn and right-aligns the user's message in a narrow accent bubble.
    return (
      <article className="chat-msg chat-user-row" aria-label="Your message">
        <div className="chat-turn">
          <header className="chat-msg-head">
            <span className="chat-actions" role="group" aria-label="Message actions">
              {host.onEdit ? <button type="button" className="chat-copy" onClick={() => host.onEdit!(m.text)} aria-label="Edit your message">Edit</button> : null}
              {host.onResend ? <button type="button" className="chat-copy" onClick={() => host.onResend!(m.text, m.id)} aria-label="Send your message again">Resend</button> : null}
              {host.onCopy ? <button type="button" className="chat-copy" onClick={() => host.onCopy!(m.text)} aria-label="Copy your message">Copy</button> : null}
            </span>
            <span className="chat-role">You</span>
          </header>
          <div className="chat-user-bubble"><p>{m.text}</p></div>
        </div>
      </article>
    );
  }
  return <Assistant m={m} host={host} collapsed={collapsed} collapsible={collapsible} onToggle={onToggle} />;
});
