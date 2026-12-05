// The agents' voices and the captions choice. The voice is the webview's own speech synthesis: no network and no
// model. Pure helpers plus one thin wrapper, so the screen and its tests never touch `speechSynthesis` themselves.

export interface SoundPrefs {
  /** Read the meeting aloud. */
  on: boolean;
  /** 0 to 100. */
  volume: number;
  /** Show the captions panel at the side. */
  captions: boolean;
}
export const DEFAULT_SOUND: SoundPrefs = Object.freeze({ on: true, volume: 80, captions: true }) as SoundPrefs;
const KEY = "llmide.meeting.sound.v1";

export function readSound(storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage): SoundPrefs {
  try {
    const raw: unknown = JSON.parse(storage?.getItem(KEY) ?? "null");
    if (typeof raw !== "object" || raw === null) return DEFAULT_SOUND;
    const r = raw as { on?: unknown; volume?: unknown; captions?: unknown };
    const volume = typeof r.volume === "number" && Number.isFinite(r.volume) ? Math.max(0, Math.min(100, Math.round(r.volume))) : DEFAULT_SOUND.volume;
    return { on: typeof r.on === "boolean" ? r.on : DEFAULT_SOUND.on, volume, captions: typeof r.captions === "boolean" ? r.captions : DEFAULT_SOUND.captions };
  } catch {
    return DEFAULT_SOUND;
  }
}

export function writeSound(prefs: SoundPrefs, storage: Pick<Storage, "setItem"> | undefined = globalThis.localStorage): void {
  try { storage?.setItem(KEY, JSON.stringify(prefs)); } catch { /* this session only */ }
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

/** The voice a speaker gets: speakers take the available voices in turn, so an agent keeps one voice through the meeting. -1 = the default voice. */
export function voiceIndexFor(speaker: string, speakers: readonly string[], voiceCount: number): number {
  if (voiceCount <= 0) return -1;
  const i = speakers.indexOf(speaker);
  return (i < 0 ? 0 : i) % voiceCount;
}

/** A piece that reports neither its end nor an error is given up after this long, so a reading never hangs on one line. */
export const PIECE_GRACE_MS = 15_000;
export const PIECE_PER_CHAR_MS = 100;

export interface Voice {
  /** False when this webview has no speech synthesis: the meeting is then captions only. */
  readonly available: boolean;
  /** How many English voices there are to hand out. */
  voiceCount(): number;
  /** Call inside the click that starts a meeting: some webviews only speak after a user gesture. */
  unlock(): void;
  /** Speaks one line. Resolves when it was spoken, failed, or was cancelled. Never rejects. */
  speak(text: string, opts: { voice: number; volume: number }): Promise<void>;
  /** Stops speaking now. */
  cancel(): void;
}

interface SynthLike {
  getVoices(): { lang: string }[];
  speak(utterance: object): void;
  cancel(): void;
}
interface UtteranceLike { voice: unknown; lang: string; volume: number; onend: (() => void) | null; onerror: (() => void) | null }

type UtteranceCtor = new (text: string) => UtteranceLike;

/** The webview's speech synthesis, when it has one (read through `unknown`: this module names only the few members it uses). */
function browserSpeech(): { synth: SynthLike | undefined; Utterance: UtteranceCtor | undefined } {
  const g = globalThis as unknown as { speechSynthesis?: SynthLike; SpeechSynthesisUtterance?: UtteranceCtor };
  return { synth: g.speechSynthesis, Utterance: g.SpeechSynthesisUtterance };
}

export function createVoice(synth: SynthLike | undefined = browserSpeech().synth, Utterance: UtteranceCtor | undefined = browserSpeech().Utterance): Voice {
  const ready = synth !== undefined && typeof Utterance === "function";
  const english = () => (ready ? synth.getVoices().filter((v) => /^en([-_]|$)/i.test(v.lang)) : []);
  // Every speak and every cancel takes a new token; a piece that belongs to an older token is never spoken.
  let token = 0;
  return {
    available: ready,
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
      if (!ready) return;
      try { synth.cancel(); } catch { /* nothing was speaking */ }
    },
    speak(text, { voice, volume }) {
      if (!ready) return Promise.resolve();
      token += 1;
      const mine = token;
      const voices = english();
      const parts = speechChunks(text);
      return new Promise<void>((resolve) => {
        const next = (i: number) => {
          const part = parts[i];
          if (mine !== token || part === undefined) { resolve(); return; }
          try {
            const u = new Utterance(part);
            const chosen = voice >= 0 ? voices[voice] : undefined;
            if (chosen) u.voice = chosen;
            u.lang = "en-US";
            u.volume = Math.max(0, Math.min(1, volume / 100));
            // The engine's end or error moves on, and so does the watchdog: whichever comes first, once.
            let settled = false;
            const advance = () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              next(i + 1);
            };
            const timer = setTimeout(advance, PIECE_GRACE_MS + part.length * PIECE_PER_CHAR_MS);
            u.onend = advance;
            u.onerror = advance;
            synth.speak(u);
          } catch { resolve(); }
        };
        next(0);
      });
    },
  };
}

/**
 * Reads the lines aloud in order, each speaker in its own voice. `onLine(i)` is called just before line `i` is spoken,
 * and `onLine(null)` once, when the reading ends by itself. Returns a function that stops the reading: after it,
 * `onLine` is not called again.
 */
export function readLines(
  voice: Voice,
  lines: readonly { speaker: string; text: string }[],
  volume: () => number,
  onLine: (index: number | null) => void,
): () => void {
  let stopped = false;
  const speakers = [...new Set(lines.map((l) => l.speaker))];
  // Counted once: voices that load during the reading must not move a speaker to another voice.
  const voices = voice.voiceCount();
  const step = (i: number): void => {
    if (stopped) return;
    const line = lines[i];
    if (!line) { onLine(null); return; }
    onLine(i);
    void voice.speak(line.text, { voice: voiceIndexFor(line.speaker, speakers, voices), volume: volume() }).then(() => step(i + 1));
  };
  step(0);
  return () => {
    if (stopped) return;
    stopped = true;
    voice.cancel();
  };
}
