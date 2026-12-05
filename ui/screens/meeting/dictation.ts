// The microphone of the meeting: macOS Dictation, which the desktop host starts in the focused message box
// (desktop/src-tauri/src/dictation.rs). What the user says arrives as text in that box; the app never hears the
// microphone itself, and it is not told when macOS ends Dictation on its own.
// shortcut: a second, smaller copy of the Chat composer's system-dictation toggle (ui/screens/chat/Composer.tsx);
// make one hook of the two when the composer is next refactored. Web speech (other platforms) is not offered here.
import { useEffect, useState, type RefObject } from "react";

export interface DictationHost {
  /** False where the host cannot start Dictation (not the Mac app): no microphone button is shown. */
  readonly available: boolean;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface DictationEvents {
  /** Puts the focus in the message box: Dictation writes where the focus is. */
  focus(): void;
  onListening(on: boolean): void;
  onError(message: string | null): void;
}

export interface Dictation {
  /** The button: starts Dictation, or stops it when it runs. */
  toggle(): void;
  /** Stops Dictation when it runs; nothing otherwise. */
  stop(): void;
  /** macOS ended Dictation by itself (Esc, the box lost the focus, silence): only the pressed look is cleared. */
  ended(): void;
}

/** How long the button stays pressed without new text (the app cannot see Dictation end). */
export const DICTATION_IDLE_MS = 30_000;

const words = (e: unknown, fallback: string): string => (typeof e === "string" && e ? e : e instanceof Error && e.message ? e.message : fallback);

export function createDictation(host: DictationHost, events: DictationEvents): Dictation {
  let on = false;
  // The host waits up to about half a second for the box before it starts Dictation: a stop pressed in that time
  // must follow the pending start, or the start would fire after it and leave Dictation running with the button off.
  let starting: Promise<unknown> | null = null;
  const set = (next: boolean) => {
    on = next;
    events.onListening(next);
  };
  const stopHost = () => {
    const stop = () => host.stop().catch((e: unknown) => events.onError(words(e, "Dictation could not stop.")));
    void (starting ? starting.then(stop, stop) : stop());
  };
  return {
    toggle() {
      events.onError(null);
      if (on) {
        set(false);
        stopHost();
        return;
      }
      events.focus();
      set(true);
      const started = host.start().catch((e: unknown) => {
        set(false);
        events.onError(`${words(e, "Dictation could not start.")} Check System Settings → Keyboard → Dictation.`);
      }).finally(() => { if (starting === started) starting = null; });
      starting = started;
    },
    stop() {
      // A question went out or the meeting ended: an old "could not start" no longer belongs under the box.
      events.onError(null);
      if (!on) return;
      set(false);
      stopHost();
    },
    ended() {
      if (on) set(false);
    },
  };
}

/** The microphone for one message box. `draft` is the box's text: new text means Dictation is still going. */
export function useDictation(host: DictationHost, box: RefObject<HTMLTextAreaElement | null>, draft: string, active: boolean) {
  const [listening, setListening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mic] = useState(() => createDictation(host, { focus: () => box.current?.focus(), onListening: setListening, onError: setError }));
  useEffect(() => {
    if (!listening) return undefined;
    const el = box.current;
    const off = () => mic.ended();
    // An Esc that only cancels an input-method conversion leaves Dictation running.
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !e.isComposing) off(); };
    el?.addEventListener("blur", off);
    el?.addEventListener("keydown", onKey);
    const idle = setTimeout(off, DICTATION_IDLE_MS);
    return () => {
      el?.removeEventListener("blur", off);
      el?.removeEventListener("keydown", onKey);
      clearTimeout(idle);
    };
  }, [listening, draft, box, mic]);
  // Leaving the tab stops Dictation: its box is out of reach. So does leaving the screen.
  useEffect(() => {
    if (!active) mic.stop();
  }, [active, mic]);
  useEffect(() => () => mic.stop(), [mic]);
  return { listening, error, toggle: mic.toggle, stop: mic.stop };
}
