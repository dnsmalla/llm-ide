// The table of every data key the controller may set. It lives apart from data-keys.ts: keys-project.ts imports
// sameValue from data-keys.ts, so a table in data-keys.ts would import keys-project.ts back and fail at load time.
import type { DataKey } from "./data-keys.ts";
import { AUTOTASKS_CONFIG, LOOP_DEFINITION, LOOP_SCHEDULE } from "./keys-project.ts";
import { DESKTOP_PREFS, ROUTING_TIERS, UI_PREFS } from "./keys-settings.ts";

export const DATA_KEYS: readonly DataKey[] = [
  LOOP_DEFINITION,
  LOOP_SCHEDULE,
  AUTOTASKS_CONFIG,
  ROUTING_TIERS,
  UI_PREFS,
  DESKTOP_PREFS,
];
