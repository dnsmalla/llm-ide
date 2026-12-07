// Shared decode helpers for untrusted values (host/core replies, stored JSON).
// Pure and dependency-free so node tests can import it directly.

/** True for a plain JSON object: not null, not an array. */
export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A string cut to `max` characters, or "" when `v` is not a string. */
export const strClip = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");

/** A string cut to `max` characters, or null when `v` is not a string. */
export const strOrNull = (v: unknown, max: number): string | null => (typeof v === "string" ? v.slice(0, max) : null);

/** Thrown by the typed decoders when a reply does not have the expected shape. */
export class DecodeError extends Error {
  constructor(where: string, expected: string) {
    super(`bad response at ${where}: expected ${expected}`);
    this.name = "DecodeError";
  }
}

export function rec(v: unknown, at: string): Record<string, unknown> {
  if (!isRecord(v)) throw new DecodeError(at, "object");
  return v;
}
export function str(v: unknown, at: string): string {
  if (typeof v !== "string") throw new DecodeError(at, "string");
  return v;
}
export function num(v: unknown, at: string): number {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new DecodeError(at, "number");
  return v;
}
export function bool(v: unknown, at: string): boolean {
  if (typeof v !== "boolean") throw new DecodeError(at, "boolean");
  return v;
}
/** An array, cut to `cap` items when a cap is given. */
export function arr(v: unknown, at: string, cap = Infinity): unknown[] {
  if (!Array.isArray(v)) throw new DecodeError(at, "array");
  return v.length > cap ? v.slice(0, cap) : v;
}

/** Lenient: the string itself, or "" for anything else. */
export const looseStr = (v: unknown): string => (typeof v === "string" ? v : "");
/** Lenient: the finite number itself, or 0 for anything else. */
export const looseNum = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
