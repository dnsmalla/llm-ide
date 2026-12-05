// The microphone hook of the meeting (see dictation.ts for what Dictation is and the shortcut note). It is kept
// apart from dictation.ts so the pure createDictation logic runs under plain Node, without react.
import { useEffect, useState, type RefObject } from "react";
import { DICTATION_IDLE_MS, createDictation, type DictationHost } from "./dictation.ts";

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
