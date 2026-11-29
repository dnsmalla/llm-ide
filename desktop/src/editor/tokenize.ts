// Chat code-block tokens from the Monaco the app already ships (no second highlighter). Loaded lazily by the chat
// surface; returns plain data (offset + token type), never HTML.
import { monaco } from "./monacoEnv";
import type { CodeToken } from "../../../ui/screens/chat/highlight";

/** The Monaco language id for a fence tag ("ts", "Python", "sh"), or null when Monaco has none. */
export function languageFor(tag: string): string | null {
  const t = tag.trim().toLowerCase();
  if (!t) return null;
  for (const l of monaco.languages.getLanguages()) {
    if (l.id === t || l.aliases?.some((a) => a.toLowerCase() === t) || l.extensions?.includes(`.${t}`)) return l.id;
  }
  return null;
}

export async function tokenizeCode(text: string, tag: string): Promise<CodeToken[][] | null> {
  const id = languageFor(tag);
  if (!id) return null;
  // colorize waits for the language's tokenizer to load; tokenize alone would answer plain text the first time.
  await monaco.editor.colorize("", id, {});
  return monaco.editor.tokenize(text, id).map((line) => line.map((t) => ({ offset: t.offset, type: t.type })));
}
