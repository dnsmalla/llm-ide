import { useRef, type ReactNode } from "react";
import { ImeGuard } from "../ime";

/** A form whose Enter in any single-line field runs `onSubmit` (the browser presses its `type="submit"` button, and
 *  never a disabled one, so a "type the name to confirm" button still guards Enter). The page never reloads.
 *  An Enter that only commits a Japanese/Chinese/Korean conversion never submits, nor does a held (repeating) Enter.
 *  Without `className` it lays out as if absent (display: contents), so wrapping a row of fields moves nothing. */
export function Form({ onSubmit, children, className, label }: { onSubmit: () => void; children: ReactNode; className?: string; label?: string }) {
  const imeEnter = useRef(false);
  const guard = useRef<ImeGuard | null>(null);
  if (!guard.current) guard.current = new ImeGuard();
  return (
    <form
      className={className}
      style={className ? undefined : { display: "contents" }}
      aria-label={label}
      onCompositionStart={guard.current.onCompositionStart}
      onCompositionEnd={guard.current.onCompositionEnd}
      onKeyDown={(e) => {
        // A held Enter (repeat) is dropped too, so it cannot submit again before the caller's busy flag renders.
        imeEnter.current = e.key === "Enter" && (guard.current!.isIme(e) || e.repeat);
      }}
      // Implicit submission happens on key press, before key up: clearing here keeps a later mouse click working.
      onKeyUp={() => {
        imeEnter.current = false;
      }}
      onSubmit={(e) => {
        e.preventDefault();
        const ime = imeEnter.current;
        imeEnter.current = false;
        if (ime) return;
        onSubmit();
      }}
    >
      {children}
    </form>
  );
}
