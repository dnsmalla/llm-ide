// The clipboard write every screen shares.

/** Writes `text` to the clipboard; falls back to selecting `fallbackEl` so the user can copy by hand. True when the clipboard took it. Never throws. */
export async function copyText(text: string, fallbackEl?: Element | null): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    if (fallbackEl) {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(fallbackEl);
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
    return false;
  }
}
