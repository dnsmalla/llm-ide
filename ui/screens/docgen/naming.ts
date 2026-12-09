// File naming for saved documents. Pure.

const RESERVED = new Set(["con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "lpt1", "lpt2", "lpt3"]);

/** A safe, readable file stem: lowercase ascii-ish, `-` separated, no path characters, never empty. */
export function slugify(raw: string, max = 60): string {
  const s = String(raw ?? "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    // keep letters/digits of any script, turn everything else (path separators, dots, control, emoji) into a dash
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
  let out = Array.from(s).slice(0, max).join("").replace(/-+$/g, "");
  if (out === "" || RESERVED.has(out)) out = out === "" ? "document" : `${out}-doc`;
  return out;
}

export type DocumentExtension = "md" | "html" | "svg";

/** `<stem>.<ext>`, then `<stem>-2.<ext>`, `<stem>-3.<ext>`... (index 0 is the plain name). */
export function candidateName(stem: string, index: number, ext: DocumentExtension = "md"): string {
  return index <= 0 ? `${stem}.${ext}` : `${stem}-${index + 1}.${ext}`;
}

/**
 * What to write and with which extension. A fenced HTML/SVG block is the file itself, not a
 * Markdown document that happens to contain it, so the fence is removed and the real extension is used.
 * Everything else remains Markdown.
 */
export function documentForSave(text: string): { body: string; ext: DocumentExtension } {
  const fence = /^\s*```(html|svg)\s*\n([\s\S]*?)\n```\s*$/i.exec(text.trim());
  if (fence) return { body: fence[2], ext: fence[1].toLowerCase() as DocumentExtension };
  const head = text.trimStart().toLowerCase();
  if (head.startsWith("<!doctype html") || head.startsWith("<html")) return { body: text, ext: "html" };
  if (head.startsWith("<svg")) return { body: text, ext: "svg" };
  if (/^<[a-z][\w-]*(\s|>)/i.test(head)) return { body: text, ext: "html" };
  return { body: text, ext: "md" };
}

/** Stem for a generated document: template name, else command name, else a generic word; with a date to keep history sortable. */
export function documentStem(opts: { templateName?: string | null; commandName?: string | null; date: Date }): string {
  const base = slugify(opts.templateName || opts.commandName || "document", 48);
  const d = opts.date;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${base}-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

/** Folder (project-relative) generated documents are saved in, for Doc Gen and Visual alike (the Mac default). */
export const GENERATED_DIR = "llm-doc/generated";

/** A user-typed output folder, project-relative. Empty, absolute-looking or `..`/`.` segments fall back to the default. */
export function normalizeDestination(dir: string): string {
  const clean = String(dir ?? "").replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  return clean === "" || clean.split("/").some((p) => p === ".." || p === ".") ? GENERATED_DIR : clean;
}
