// Code-block syntax colours. The highlighter is injected (the desktop registers one backed by the Monaco it already
// ships; the web app registers none and keeps plain code), so MarkdownView never imports Monaco. Tokens become React
// spans with a class; no HTML string is ever built.

/** One token on a line: where it starts (UTF-16 offset) and Monaco's token type, e.g. "keyword.ts". */
export interface CodeToken { offset: number; type: string }
/** Tokens per line of the text, or null when the language is unknown. */
export type Highlighter = (text: string, lang: string) => Promise<CodeToken[][] | null>;

/** Longer code stays plain: colouring it would cost more than it gives while a reply streams. */
export const HIGHLIGHT_MAX_CHARS = 20_000;

let current: Highlighter | null = null;
export function setCodeHighlighter(h: Highlighter | null): void { current = h; }
export function codeHighlighter(): Highlighter | null { return current; }

// The same token families the editor theme colours (desktop/src/editor/monacoTheme.ts).
const FAMILIES = ["comment", "keyword", "string", "number", "type", "regexp", "delimiter"] as const;

/** The class suffix for a Monaco token type ("keyword.flow.ts" -> "keyword"), or null for plain text. */
export function tokenFamily(type: string): string | null {
  const head = type.split(".")[0] ?? "";
  if (head === "regexp") return "string";
  return (FAMILIES as readonly string[]).includes(head) ? head : null;
}

export interface CodeSegment { text: string; family: string | null }

/** Cuts one line into coloured segments; adjacent segments of one family are merged. */
export function lineSegments(line: string, tokens: readonly CodeToken[]): CodeSegment[] {
  if (tokens.length === 0) return [{ text: line, family: null }];
  const out: CodeSegment[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const start = Math.max(0, tokens[i]!.offset);
    const end = i + 1 < tokens.length ? tokens[i + 1]!.offset : line.length;
    if (end <= start) continue;
    const text = line.slice(start, end);
    const family = tokenFamily(tokens[i]!.type);
    const last = out[out.length - 1];
    if (last && last.family === family) last.text += text;
    else out.push({ text, family });
  }
  // Text before the first token (a highlighter that starts late) is still shown.
  const first = Math.max(0, tokens[0]!.offset);
  if (first > 0) out.unshift({ text: line.slice(0, first), family: null });
  return out;
}
