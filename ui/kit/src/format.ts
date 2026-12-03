// Small text formatters shared by every screen. Pure, so node tests import it directly.

/** A byte count as "812 B", "1.5 KB", "12 KB", "3.4 MB", "2.0 GB" (one decimal below 10 of a unit). Non-finite or negative reads "0 B". */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "0 B";
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

/** The plural ending: "" for exactly one, else `many` ("s" by default; pass "ies" etc. for other words). */
export function plural(n: number, one = "", many = "s"): string {
  return n === 1 ? one : many;
}

const INVISIBLE = /[\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB]|\uDB40[\uDC00-\uDC7F]/g;
export const INVISIBLE_ONE = new RegExp(INVISIBLE.source);
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;

/** Plain display text: control characters and bidi/invisible format characters removed. */
export function displayText(s: string): string {
  return s.replace(CONTROL, "").replace(INVISIBLE, "");
}

/** Single-line variant for names and subjects. */
export function displayLine(s: string): string {
  return displayText(s).replace(/[\n\t]+/g, " ");
}
