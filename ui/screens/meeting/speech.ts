// The agents' voices. The voice is the webview's own speech synthesis: no network and no model. Pure helpers plus one
// thin wrapper, so the screens and their tests never touch `speechSynthesis` themselves. Which voice a speaker has is
// the user's choice (Settings → General → Meeting voices); a speaker without a choice takes one automatically.

export interface SoundPrefs {
  /** Read replies aloud. */
  on: boolean;
  /** 0 to 100. */
  volume: number;
}
export const DEFAULT_SOUND: SoundPrefs = Object.freeze({ on: true, volume: 80 }) as SoundPrefs;
const SOUND_KEY = "llmide.meeting.sound.v1";

export function readSound(storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage): SoundPrefs {
  try {
    const raw: unknown = JSON.parse(storage?.getItem(SOUND_KEY) ?? "null");
    if (typeof raw !== "object" || raw === null) return DEFAULT_SOUND;
    const r = raw as { on?: unknown; volume?: unknown };
    const volume = typeof r.volume === "number" && Number.isFinite(r.volume) ? Math.max(0, Math.min(100, Math.round(r.volume))) : DEFAULT_SOUND.volume;
    return { on: typeof r.on === "boolean" ? r.on : DEFAULT_SOUND.on, volume };
  } catch {
    return DEFAULT_SOUND;
  }
}

export function writeSound(prefs: SoundPrefs, storage: Pick<Storage, "setItem"> | undefined = globalThis.localStorage): void {
  try { storage?.setItem(SOUND_KEY, JSON.stringify(prefs)); } catch { /* this session only */ }
}

/** The row for every agent the user added themselves (a folder agent has no row of its own). */
export const OTHER_AGENTS = "Other agents";
/** The speakers that can be given a voice in Settings. */
export const VOICE_SPEAKERS: readonly string[] = ["Moderator", "Docs agent", "Code agent", "Graph agent", "Self-Heal agent", OTHER_AGENTS];
/** Speaker → the name of the voice the user chose. A speaker that is not listed takes a voice automatically. */
export type VoiceChoices = Record<string, string>;
const VOICES_KEY = "llmide.meeting.voices.v1";

export function readVoices(storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage): VoiceChoices {
  try {
    const raw: unknown = JSON.parse(storage?.getItem(VOICES_KEY) ?? "null");
    if (typeof raw !== "object" || raw === null) return {};
    const out: VoiceChoices = {};
    for (const speaker of VOICE_SPEAKERS) {
      const name = (raw as Record<string, unknown>)[speaker];
      if (typeof name === "string" && name) out[speaker] = name.slice(0, 200);
    }
    return out;
  } catch {
    return {};
  }
}

export function writeVoices(choices: VoiceChoices, storage: Pick<Storage, "setItem"> | undefined = globalThis.localStorage): void {
  try { storage?.setItem(VOICES_KEY, JSON.stringify(choices)); } catch { /* this session only */ }
}

/** The voice the user chose for a speaker: its own row, else (for an agent the user added) the "Other agents" row. Null = automatic. */
export function chosenVoice(speaker: string, choices: VoiceChoices): string | null {
  return choices[speaker] ?? (VOICE_SPEAKERS.includes(speaker) ? null : choices[OTHER_AGENTS] ?? null);
}

/** Some speech engines cut a long utterance short, so a line is spoken as pieces of at most `max` characters, split at sentence ends, then at spaces. */
export function speechChunks(text: string, max = 220): string[] {
  // Sentence ends are found with matchAll, not a lookbehind: WebKit before 16.4 cannot parse a lookbehind at all,
  // and that would stop this whole module from loading.
  const sentences: string[] = [];
  let start = 0;
  for (const m of text.matchAll(/[.!?]+\s+/g)) {
    const end = (m.index ?? 0) + m[0].length;
    sentences.push(text.slice(start, end));
    start = end;
  }
  sentences.push(text.slice(start));
  const out: string[] = [];
  for (const sentence of sentences.map((s) => s.trim()).filter(Boolean)) {
    let rest = sentence;
    while (rest.length > max) {
      const cut = rest.lastIndexOf(" ", max);
      const at = cut > 0 ? cut : max;
      out.push(rest.slice(0, at).trim());
      rest = rest.slice(at).trim();
    }
    if (rest) out.push(rest);
  }
  return out;
}

/**
 * The order in which speakers take the automatic voices: the built-in speakers at fixed places, whoever attends (so
 * Test in Settings plays the voice the meeting uses), then the agents the user added, in the meeting's order.
 */
export function voiceOrder(attendees: readonly string[]): string[] {
  return [...VOICE_SPEAKERS.filter((s) => s !== OTHER_AGENTS), ...attendees.filter((name) => !VOICE_SPEAKERS.includes(name))];
}

/** The automatic voice of a speaker: speakers take the available English voices in turn, so each keeps one voice. -1 = the engine's default. */
export function voiceIndexFor(speaker: string, speakers: readonly string[], voiceCount: number): number {
  if (voiceCount <= 0) return -1;
  const i = speakers.indexOf(speaker);
  return (i < 0 ? 0 : i) % voiceCount;
}

/** A piece that reports neither its end nor an error is given up after this long, so a reply never hangs the voice. */
export const PIECE_GRACE_MS = 15_000;
export const PIECE_PER_CHAR_MS = 100;

export interface VoiceInfo { name: string; lang: string }

export interface Voice {
  /** False when this webview has no speech synthesis: replies are then text only. */
  readonly available: boolean;
  /** Every voice the system offers, English ones first. Empty until the engine has loaded them. */
  voices(): VoiceInfo[];
  /** Calls back when the engine's voice list changes (it loads after the page). Returns the function that stops it. */
  onVoicesChanged(listener: () => void): () => void;
  /** How many English voices there are to hand out automatically. */
  voiceCount(): number;
  /** Call inside the user's click: some webviews only speak after a user gesture. */
  unlock(): void;
  /** Speaks one text. `voiceName` is the user's choice and wins when the system has it; else `voice` is the automatic index. Resolves when spoken, failed or cancelled; never rejects. */
  speak(text: string, opts: { voice: number; voiceName?: string | null; volume: number }): Promise<void>;
  /** Stops speaking now. */
  cancel(): void;
}

interface SynthVoice { name: string; lang: string }
interface SynthLike {
  getVoices(): SynthVoice[];
  speak(utterance: object): void;
  cancel(): void;
  addEventListener?(type: "voiceschanged", listener: () => void): void;
  removeEventListener?(type: "voiceschanged", listener: () => void): void;
}
interface UtteranceLike { voice: unknown; lang: string; volume: number; onend: (() => void) | null; onerror: (() => void) | null }
type UtteranceCtor = new (text: string) => UtteranceLike;

/** The webview's speech synthesis, when it has one (read through `unknown`: this module names only the few members it uses). */
function browserSpeech(): { synth: SynthLike | undefined; Utterance: UtteranceCtor | undefined } {
  const g = globalThis as unknown as { speechSynthesis?: SynthLike; SpeechSynthesisUtterance?: UtteranceCtor };
  return { synth: g.speechSynthesis, Utterance: g.SpeechSynthesisUtterance };
}

const isEnglish = (v: SynthVoice): boolean => /^en([-_]|$)/i.test(v.lang);

export function createVoice(synth: SynthLike | undefined = browserSpeech().synth, Utterance: UtteranceCtor | undefined = browserSpeech().Utterance): Voice {
  const ready = synth !== undefined && typeof Utterance === "function";
  const all = (): SynthVoice[] => {
    if (!ready) return [];
    try { return synth.getVoices(); } catch { return []; }
  };
  const english = () => all().filter(isEnglish);
  // Every speak and every cancel takes a new token; a piece that belongs to an older token is never spoken.
  let token = 0;
  // Ends the speak under way. A cancel does not wait for the engine to report the piece it dropped: some engines never do.
  let settle: (() => void) | null = null;
  return {
    available: ready,
    voices: () => [...english(), ...all().filter((v) => !isEnglish(v))].map((v) => ({ name: v.name, lang: v.lang })),
    onVoicesChanged(listener) {
      if (!ready || typeof synth.addEventListener !== "function") return () => {};
      synth.addEventListener("voiceschanged", listener);
      return () => synth.removeEventListener?.("voiceschanged", listener);
    },
    voiceCount: () => english().length,
    unlock() {
      if (!ready) return;
      try {
        const u = new Utterance("");
        u.volume = 0;
        synth.speak(u);
      } catch { /* the webview will ask again on the next gesture */ }
    },
    cancel() {
      token += 1;
      const speaking = settle !== null;
      settle?.();
      settle = null;
      // Only when something is being said: on WebKit a cancel with nothing to cancel (as before every typed
      // question) can leave the engine silent for the next text, and it would drop the unlock from the Start click.
      if (!ready || !speaking) return;
      try { synth.cancel(); } catch { /* nothing was speaking */ }
    },
    speak(text, { voice, voiceName = null, volume }) {
      if (!ready) return Promise.resolve();
      token += 1;
      const mine = token;
      const named = voiceName ? all().find((v) => v.name === voiceName) : undefined;
      const chosen = named ?? (voice >= 0 ? english()[voice] : undefined);
      const parts = speechChunks(text);
      // A newer text replaces the one under way. Ending the old speak only stops this module's queue: the engine
      // still holds the old piece, so the new one would wait behind it. `replacing` makes the engine drop it too.
      const replacing = settle !== null;
      settle?.();
      return new Promise<void>((resolve) => {
        // The deferred start of a replacement, cleared when this speak ends (cancelled, replaced or finished).
        let startTimer: ReturnType<typeof setTimeout> | undefined;
        const done = () => {
          if (startTimer !== undefined) clearTimeout(startTimer);
          if (settle === done) settle = null;
          resolve();
        };
        settle = done;
        const next = (i: number) => {
          const part = parts[i];
          if (mine !== token || part === undefined) { done(); return; }
          let settled = false;
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const u = new Utterance(part);
            if (chosen) u.voice = chosen;
            u.lang = chosen?.lang || "en-US";
            u.volume = Math.max(0, Math.min(1, volume / 100));
            // The engine's end or error moves on, and so does the watchdog: whichever comes first, once.
            const advance = () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              next(i + 1);
            };
            timer = setTimeout(advance, PIECE_GRACE_MS + part.length * PIECE_PER_CHAR_MS);
            u.onend = advance;
            u.onerror = advance;
            synth.speak(u);
          } catch {
            // speak() threw: the watchdog must not go on to speak the remaining pieces after the failure.
            settled = true;
            clearTimeout(timer);
            done();
          }
        };
        if (replacing) {
          // Cancelled after `settle` is set, so the old piece's end (some engines report it on cancel) cannot end this speak.
          try { synth.cancel(); } catch { /* nothing was speaking */ }
          // WebKit can drop an utterance queued in the same turn as cancel(), so the new text starts on the next
          // macrotask. A replacement or cancel() in that gap takes a newer token, and the start then speaks nothing.
          startTimer = setTimeout(() => { startTimer = undefined; next(0); }, 0);
          return;
        }
        next(0);
      });
    },
  };
}
