// The data-key contract: one allow-listed piece of app data the controller may set. Fixed code checks the
// value, reads what it would replace, and writes through the path the Settings screen already uses.
import { isRecord } from "../../../kit/src/decode.ts";
import type { LoopDefinition } from "#loop-core/model.ts";
import type { LoopFs } from "#loop-core/store.ts";
import type { CoreClient } from "../../shell/core";
import type { HostInvoke } from "#loop-core/stage-exec.ts";

export interface KeyEnv {
  projectRoot: string;
  fs: LoopFs;
  storage: Pick<Storage, "getItem" | "setItem">;
  core: Pick<CoreClient, "request">;
  host: HostInvoke;
  hostAvailable: boolean;
}

export interface KeyWorld {
  loops: readonly LoopDefinition[];
  /** The project's loop file: "ok" when it loads, else whether it is missing or cannot be read. */
  loopFile: "ok" | "missing" | "corrupt";
  /** Registry task ids a plan may name: the schedulable ones. */
  taskIds: ReadonlySet<string>;
  validCron(cron: string): boolean;
  hostAvailable: boolean;
  /** The routing table stored now, in the shape `ROUTING_TIERS.read` returns; null when it could not be read. */
  routing: { tiers: Record<string, { provider: string; model: string }>; features: Record<string, string> } | null;
}

export interface DataKey {
  id: string;
  /** One line for the planner. */
  describe: string;
  /** A valid value, shown to the planner. */
  example: unknown;
  /** null = allowed, else the reason shown in the refusal. */
  check(value: unknown, world: KeyWorld): string | null;
  /**
   * The canonical form of a value that passed `check`: exactly what `write` stores and `read` returns for it.
   * A key without it takes the value as it is. Pure: no file or network call.
   */
  normal?(value: unknown, world: KeyWorld): unknown;
  /** The stored value this write would replace, in the shape `write` takes; null = nothing stored. */
  read(env: KeyEnv, value: unknown): Promise<unknown>;
  write(env: KeyEnv, value: unknown): Promise<void>;
  /** Only for a key whose `read` can be null: puts "nothing stored" back. */
  remove?(env: KeyEnv, value: unknown): Promise<void>;
  /**
   * Revert only: null when writing `before` back over `after` is allowed, else the reason. `before` is null when
   * nothing was stored before the run. Both values come from a file on disk and are untrusted.
   * A key without it gets the default rule in revert.ts.
   */
  revertRefusal?(before: unknown, after: unknown, world: KeyWorld): string | null;
  /** Revert only: the value with fields that do not count stripped, used where revert compares stored and recorded values. */
  comparable?(value: unknown): unknown;
}

// NOTE: these are prefixes of a key id, matched case-insensitively. Secrets, trust, permissions, usage limits,
// features and remote/server settings are changed only by people, never by a plan.
export const NEVER_SET: readonly string[] = [
  "secret", "vault", "apiKey", "token", "provider", "auth", "account", "password", "team", "member", "invite",
  "trust", "permission", "bypass", "repos", "plugin", "mcp", "extension", "llmSource", "hostApi", "remote",
  "server", "usage", "budget", "feature", "approval", "delete",
];

export function neverSetReason(key: string): string | null {
  const lower = key.toLowerCase();
  const hit = NEVER_SET.find((prefix) => lower.startsWith(prefix.toLowerCase()));
  return hit === undefined ? null : `${key} is never set by the controller.`;
}

/** Keys whose value is undefined count as absent, as they do in JSON. */
function definedKeys(o: Record<string, unknown>): string[] {
  return Object.keys(o).filter((k) => o[k] !== undefined).sort();
}

/** JSON equality that ignores object key order. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => sameValue(item, b[i]));
  }
  if (!isRecord(a) || !isRecord(b)) return false;
  const keys = definedKeys(a);
  const otherKeys = definedKeys(b);
  if (keys.length !== otherKeys.length || keys.some((k, i) => k !== otherKeys[i])) return false;
  return keys.every((k) => sameValue(a[k], b[k]));
}
