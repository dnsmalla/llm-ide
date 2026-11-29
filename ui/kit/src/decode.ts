// Shared decode helpers for untrusted values (host/core replies, stored JSON).
// Pure and dependency-free so node tests can import it directly.

/** True for a plain JSON object: not null, not an array. */
export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A string cut to `max` characters, or "" when `v` is not a string. */
export const strClip = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");

/** A string cut to `max` characters, or null when `v` is not a string. */
export const strOrNull = (v: unknown, max: number): string | null => (typeof v === "string" ? v.slice(0, max) : null);
