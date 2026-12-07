import type { ReactNode } from "react";

/** Plain button (class `st-btn`; its styles ship with the settings stylesheet). Text goes in as children.
 *  `type="submit"` makes it the button Enter presses inside a `<Form>`; then `onClick` is not needed. */
export function Button({ children, onClick, disabled, tone, label, type = "button" }: { children: ReactNode; onClick?: () => void; disabled?: boolean; tone?: "primary" | "danger"; label?: string; type?: "button" | "submit" }) {
  return (
    <button type={type} className="st-btn" data-tone={tone} disabled={disabled} aria-label={label} onClick={onClick}>
      {children}
    </button>
  );
}
