// Pure matcher and state decision for the Zoom/Teams CC toggle buttons.
// The scraper does the DOM reads and the click; these decide what counts.

// Whole words only: "accept", "accessibility", "account" must not match.
const CC_LABEL_RE = /\bclosed captions?\b|\bcaptions?\b|\bcc\b/i;
// Captions-related controls that open a menu or turn captions OFF, not ON.
const CC_EXCLUDE_RE = /\b(settings?|options?|menu|font|size|format|hide|disable|turn off|more)\b/i;

export function isCcLabel(text: string): boolean {
  return CC_LABEL_RE.test(text) && !CC_EXCLUDE_RE.test(text);
}

export type CcState = 'on' | 'off' | 'unknown';

/** aria-pressed wins over aria-checked; anything else is unknown. */
export function ccToggleState(ariaPressed: string | null, ariaChecked: string | null): CcState {
  const v = ariaPressed ?? ariaChecked;
  if (v === 'true') return 'on';
  if (v === 'false') return 'off';
  return 'unknown';
}

/** Click only when the state is positively known to be OFF. */
export function shouldClickCc(state: CcState): boolean {
  return state === 'off';
}

/** One click per platform per meeting page: a new path is a new meeting. */
export function ccAttemptKey(platform: string, pathname: string): string {
  return `${platform}|${pathname}`;
}
