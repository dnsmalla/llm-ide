// The three settings keys a plan may set: model routing, UI preferences and desktop preferences. Each one
// reuses the decoder and the write path of its Settings screen; nothing here re-states that logic.
import { isThemeId } from "../../../kit/src/theme.ts";
import { isRecord } from "../../../kit/src/decode.ts";
import { isLanguage } from "../../settings/app-model.ts";
import { decodeRoutingSave, decodeRoutingTiers, decodeUserPrefs } from "../../settings/decoders.ts";
import { EXTRA_TIERS, TIERS, modelIdProblem } from "../../settings/routing-model.ts";
import { DEFAULT_NOTIFY_PREFS, decodePrefsView } from "../../shell/host-prefs.ts";
import { type DataKey, type KeyEnv, type KeyWorld } from "./data-keys.ts";
import { defaultRevertRefusal, definedNames } from "./revert.ts";

const ROUTING_FIELDS = ["tiers", "features"];
const UI_FIELDS = ["language", "bilingual"];
// NOTE: loopDefaults is not settable here. A loop made later takes its guards from it, so a plan must not change them.
const DESKTOP_FIELDS = ["theme", "notifications"];
const HOST_PREFS_UNREADABLE = "the desktop host returned preferences this app cannot read";

/** Refusal for a value that is not an object, names a field outside `allowed`, or names none. Null when fine. */
function namedFields(value: unknown, allowed: readonly string[], label: string): string | null {
  if (!isRecord(value)) return `${label} must be an object naming some of: ${allowed.join(", ")}.`;
  const named = Object.keys(value).filter((k) => value[k] !== undefined);
  const refused = named.find((k) => !allowed.includes(k));
  if (refused !== undefined) return `${label} cannot set "${refused}": only ${allowed.join(", ")} are allowed.`;
  if (named.length === 0) return `${label} is empty: name at least one of ${allowed.join(", ")}.`;
  return null;
}

/** The fields `value` names, taken from `source` (what a read-back compares with the value). */
function pickNamed(source: Record<string, unknown>, value: unknown): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  if (!isRecord(value)) return picked;
  for (const k of Object.keys(value)) if (value[k] !== undefined) picked[k] = source[k];
  return picked;
}

/** The tier ids and model ids the server keeps; the server drops anything else without failing the save. */
function routingTableProblem(value: Record<string, unknown>): string | null {
  let table: ReturnType<typeof decodeRoutingTiers>;
  try {
    // The save body carries no status; the decoder wants the (empty) status maps to be present.
    table = decodeRoutingTiers({ ...value, status: {}, featureStatus: {} });
  } catch (e) {
    return e instanceof Error ? e.message : "routing.tiers is not a valid routing table.";
  }
  const tierIds = Object.keys(table.tiers);
  // An empty table is saved as a delete: the stored routing would be wiped.
  if (tierIds.length === 0) return "routing.tiers is empty: a table needs at least one tier, and saving it would delete the stored routing.";
  const knownTiers = new Set([...TIERS, ...EXTRA_TIERS].map((t) => t.id));
  for (const id of tierIds) {
    if (!knownTiers.has(id)) return `routing.tiers names an unknown tier "${id}".`;
    const problem = modelIdProblem(table.tiers[id].model);
    if (problem !== null) return `routing.tiers tier "${id}" has a bad model id: ${problem}`;
  }
  const tierSet = new Set(tierIds);
  for (const [feature, tier] of Object.entries(table.features)) {
    if (!tierSet.has(tier)) return `routing.tiers feature "${feature}" points at tier "${tier}", which is not in this table.`;
  }
  return null;
}

function isEmptyTable(value: unknown): boolean {
  if (!isRecord(value) || Object.keys(value).sort().join() !== "features,tiers") return false;
  return [value.tiers, value.features].every((map) => isRecord(map) && Object.keys(map).length === 0);
}

/**
 * The provider rules, against the table stored now. A plan may change a tier's model, but may not send a tier to a
 * provider no current tier uses (the user's key for it would carry code and meeting text), nor drop a current tier.
 */
function routingProviderProblem(value: Record<string, unknown>, world: KeyWorld): string | null {
  if (world.routing === null) return "routing.tiers cannot be checked because the current routing could not be read.";
  const current = world.routing.tiers;
  const inUse = new Set(Object.values(current).map((tier) => tier.provider));
  const next = decodeRoutingTiers({ ...value, status: {}, featureStatus: {} }).tiers;
  for (const [id, tier] of Object.entries(next)) {
    if (!inUse.has(tier.provider)) return `routing.tiers tier "${id}" would use provider "${tier.provider}", which no current tier uses.`;
  }
  const nextIds = new Set(Object.keys(next));
  for (const id of Object.keys(current)) {
    if (!nextIds.has(id)) return `routing.tiers tier "${id}" is in the stored routing and cannot be removed.`;
  }
  return null;
}

function routingCheck(value: unknown, world: KeyWorld): string | null {
  const shape = namedFields(value, ROUTING_FIELDS, "routing.tiers");
  if (shape !== null || !isRecord(value)) return shape;
  // The server replaces the whole table, so a value with only one of the two would drop the other.
  if (value.tiers === undefined || value.features === undefined) return "routing.tiers needs both tiers and features: the server replaces the whole table.";
  return routingTableProblem(value) ?? routingProviderProblem(value, world);
}

/** The routing table the server stores now, in the shape `ROUTING_TIERS.read` returns. */
export async function readRoutingTable(env: KeyEnv): Promise<NonNullable<KeyWorld["routing"]>> {
  const table = decodeRoutingTiers(await env.core.request("/kb/routing-tiers", { method: "GET" }));
  return { tiers: table.tiers, features: table.features };
}

export const ROUTING_TIERS: DataKey = {
  id: "routing.tiers",
  describe: "Model routing: the tier table (tiers) and the tier each feature uses (features). Replaces the whole table.",
  example: { tiers: { cheap: { provider: "anthropic", model: "claude-haiku-5-5" } }, features: {} },
  check: (value, world) => routingCheck(value, world),
  read: (env: KeyEnv) => readRoutingTable(env),
  /** The table before any routing was saved (both maps empty) is what a revert puts back by deleting the row. */
  revertRefusal(before: unknown, after: unknown, world: KeyWorld) {
    if (isEmptyTable(before)) return null;
    return defaultRevertRefusal(ROUTING_TIERS, before, after, world);
  },
  async write(env: KeyEnv, value: unknown) {
    if (!isRecord(value)) throw new Error("routing.tiers: the value is not a routing table");
    const body = { tiers: value.tiers, features: value.features };
    const saved = decodeRoutingSave(await env.core.request("/kb/routing-tiers", { method: "POST", body }));
    // The server answers 200 and drops what it does not accept; a write that lost entries must not look done.
    if (saved.dropped.length > 0) {
      const named = saved.dropped.map((d) => `${d.entry} (${d.reason})`).join(", ");
      throw new Error(`routing.tiers: the server dropped ${saved.dropped.length} entries: ${named}`);
    }
  },
};

export const UI_PREFS: DataKey = {
  id: "ui.prefs",
  describe: "UI and LLM output language (language) and bilingual output (bilingual, true or false).",
  example: { language: "ja" },
  /** A recorded "before" may name only the two fields, and a field that was unset (null) is put back as unset. */
  revertRefusal(before: unknown, after: unknown, world: KeyWorld) {
    if (!isRecord(before) || !isRecord(after)) return "ui.prefs values must be objects.";
    const names = definedNames(before);
    const outside = names.find((k) => !UI_FIELDS.includes(k));
    if (outside !== undefined) return `ui.prefs cannot set "${outside}" on revert: only ${UI_FIELDS.join(", ")} are allowed.`;
    if (names.join() !== definedNames(after).join()) return "the recorded values do not name the same fields.";
    for (const k of names) {
      if (before[k] === null) continue;
      const reason = UI_PREFS.check({ [k]: before[k] }, world);
      if (reason !== null) return reason;
    }
    return null;
  },
  check(value: unknown) {
    const shape = namedFields(value, UI_FIELDS, "ui.prefs");
    if (shape !== null || !isRecord(value)) return shape;
    if (value.language !== undefined && !isLanguage(value.language)) return `ui.prefs language "${String(value.language)}" is not a supported language.`;
    if (value.bilingual !== undefined && typeof value.bilingual !== "boolean") return "ui.prefs bilingual must be true or false.";
    return null;
  },
  async read(env: KeyEnv, value: unknown) {
    const prefs: Record<string, unknown> = { ...decodeUserPrefs(await env.core.request("/auth/me/prefs", { method: "GET" })) };
    return pickNamed(prefs, value);
  },
  async write(env: KeyEnv, value: unknown) {
    if (!isRecord(value)) throw new Error("ui.prefs: the value is not an object");
    // Only the named fields are sent: the server merges the patch into the stored prefs in one transaction.
    const body: Record<string, unknown> = {};
    for (const k of Object.keys(value)) if (value[k] !== undefined) body[k] = value[k];
    decodeUserPrefs(await env.core.request("/auth/me/prefs", { method: "PUT", body }));
  },
};

/** notifications: an object of all five category switches, each a boolean (the NotifyPrefs shape). */
function notificationsRefusal(value: unknown): string | null {
  if (!isRecord(value)) return "desktop.prefs notifications must be an object.";
  const categories = Object.keys(DEFAULT_NOTIFY_PREFS);
  for (const field of definedNames(value)) {
    if (!categories.includes(field)) return `desktop.prefs notifications cannot set "${field}": only ${categories.join(", ")} are allowed.`;
    if (typeof value[field] !== "boolean") return `desktop.prefs notifications "${field}" must be true or false.`;
  }
  // The host replaces the whole object and fills a missing switch with true, so a partial one would not read back.
  const missing = categories.filter((c) => value[c] === undefined);
  return missing.length ? `desktop.prefs notifications must name all five switches; missing: ${missing.join(", ")}.` : null;
}

/** Every present field is checked; the first refusal in this order is returned, and null only when all pass. */
function desktopFieldsCheck(value: Record<string, unknown>): string | null {
  const themeRefusal = value.theme !== undefined && !isThemeId(value.theme) ? "desktop.prefs theme is not a known theme." : null;
  const notificationsResult = value.notifications !== undefined ? notificationsRefusal(value.notifications) : null;
  return themeRefusal ?? notificationsResult;
}

export const DESKTOP_PREFS: DataKey = {
  id: "desktop.prefs",
  describe: "Desktop app appearance (theme: dark, light or midnight) and notifications.",
  example: { theme: "dark" },
  check(value: unknown, world: KeyWorld) {
    if (!world.hostAvailable) return "desktop.prefs needs the desktop app, which is not available here.";
    const shape = namedFields(value, DESKTOP_FIELDS, "desktop.prefs");
    if (shape !== null || !isRecord(value)) return shape;
    return desktopFieldsCheck(value);
  },
  async read(env: KeyEnv, value: unknown) {
    const view = decodePrefsView(await env.host<unknown>("get_prefs"));
    if (!view) throw new Error(HOST_PREFS_UNREADABLE);
    const stored: Record<string, unknown> = { ...view.stored };
    return pickNamed(stored, value);
  },
  async write(env: KeyEnv, value: unknown) {
    const view = decodePrefsView(await env.host<unknown>("set_prefs", { patch: value }));
    if (!view) throw new Error(HOST_PREFS_UNREADABLE);
  },
};
