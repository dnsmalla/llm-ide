// Is this keydown the input method's own key? Japanese, Chinese and Korean input methods commit a conversion with
// Enter. Chrome reports it with `isComposing`; Safari and WKWebView (the desktop app) send the committing Enter AFTER
// compositionend with `isComposing === false` and `keyCode === 229`. Same rule as ui/screens/chat/ime.ts, without its
// post-compositionend clock window (a single field's Enter needs no timer).

export interface ImeKeyLike { keyCode?: number; isComposing?: boolean; nativeEvent?: { isComposing?: boolean; keyCode?: number } }

/** True when the key belongs to the input method and must not run the field's action. */
export function isImeKey(e: ImeKeyLike): boolean {
  return e.isComposing === true || e.nativeEvent?.isComposing === true || e.keyCode === 229 || e.nativeEvent?.keyCode === 229;
}
