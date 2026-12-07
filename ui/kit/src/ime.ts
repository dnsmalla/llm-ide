// Is this keydown the input method's own key? Japanese, Chinese and Korean input methods commit a conversion with
// Enter. Chrome reports it with `isComposing`; Safari and WKWebView (the desktop app) send the committing Enter AFTER
// compositionend with `isComposing === false` and `keyCode === 229`. ImeGuard adds the post-compositionend window
// (the committing keydown can arrive after compositionend with isComposing false); chat and Form use it.

export interface ImeKeyLike { keyCode?: number; isComposing?: boolean; nativeEvent?: { isComposing?: boolean; keyCode?: number } }

/** True when the key belongs to the input method and must not run the field's action. */
export function isImeKey(e: ImeKeyLike): boolean {
  return e.isComposing === true || e.nativeEvent?.isComposing === true || e.keyCode === 229 || e.nativeEvent?.keyCode === 229;
}

/** The committing keydown arrives within a few ms of compositionend; a deliberate Enter takes longer. */
export const IME_COMMIT_WINDOW_MS = 80;

export class ImeGuard {
  private composing = false;
  private endedAt = -Infinity;

  private readonly clock: () => number;

  constructor(clock: () => number = () => (typeof performance !== "undefined" ? performance.now() : Date.now())) { this.clock = clock; }

  readonly onCompositionStart = (): void => { this.composing = true; };
  readonly onCompositionEnd = (): void => { this.composing = false; this.endedAt = this.clock(); };

  /** True when this keydown belongs to the input method (open composition, isComposing, keyCode 229, or just after compositionend). */
  isIme(e: ImeKeyLike): boolean {
    return this.composing || isImeKey(e) || this.clock() - this.endedAt <= IME_COMMIT_WINDOW_MS;
  }
}
