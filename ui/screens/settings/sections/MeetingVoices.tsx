// Settings → General → Meeting voices: which of this computer's voices each speaker of the agent meeting uses
// (Duet → Agent meeting). The choice is kept on this computer; a speaker left on Automatic takes a voice by itself.
import { useEffect, useMemo, useState } from "react";
import { OTHER_AGENTS, VOICE_SPEAKERS, chosenVoice, createVoice, readSound, readVoices, voiceIndexFor, writeVoices, type Voice, type VoiceChoices } from "../../meeting/speech.ts";
import { Button } from "../ui.tsx";

export interface MeetingVoicesDeps {
  voice: Voice;
  read(): VoiceChoices;
  write(choices: VoiceChoices): void;
  /** The meeting's volume, 0 to 100 (set on the Agent tab). */
  volume(): number;
}

const browserDeps = (): MeetingVoicesDeps => ({ voice: createVoice(), read: () => readVoices(), write: (choices) => writeVoices(choices), volume: () => readSound().volume });

/** What a speaker says when its voice is tested: its name first, as in the meeting. */
export const sampleLine = (speaker: string): string => (speaker === OTHER_AGENTS ? "This is the voice of the agents you add." : `${speaker}. This is my voice.`);

export function MeetingVoices({ deps: given }: { deps?: MeetingVoicesDeps }) {
  const deps = useMemo(() => given ?? browserDeps(), [given]);
  const [choices, setChoices] = useState<VoiceChoices>(() => deps.read());
  const [voices, setVoices] = useState(() => deps.voice.voices());
  // The engine loads its voices after the page, and says so with an event.
  useEffect(() => {
    setVoices(deps.voice.voices());
    return deps.voice.onVoicesChanged(() => setVoices(deps.voice.voices()));
  }, [deps]);
  // Leaving Settings stops a test that is still speaking.
  useEffect(() => () => deps.voice.cancel(), [deps]);

  const choose = (speaker: string, name: string) => {
    const next = { ...choices };
    if (name) next[speaker] = name;
    else delete next[speaker];
    setChoices(next);
    deps.write(next);
  };
  const test = (speaker: string) => {
    deps.voice.cancel();
    void deps.voice.speak(sampleLine(speaker), { voice: voiceIndexFor(speaker, VOICE_SPEAKERS, deps.voice.voiceCount()), voiceName: chosenVoice(speaker, choices), volume: deps.volume() });
  };

  return (
    <div className="st-stack">
      <span className="st-label">Meeting voices</span>
      {!deps.voice.available ? (
        <p className="st-hint">This window has no voice, so the agent meeting is shown as text only.</p>
      ) : (
        <>
          <p className="st-hint">The voice each speaker of the agent meeting (Duet → Agent meeting) uses when it reads its answer aloud. The voices are the ones installed on this computer; the choice is kept on this computer.</p>
          {voices.length === 0 ? <p className="st-hint" role="status">Reading this computer's voices…</p> : null}
          {VOICE_SPEAKERS.map((speaker) => {
            const chosen = choices[speaker] ?? "";
            // A chosen voice that is no longer installed stays listed, so the choice is seen and can be changed.
            const missing = chosen !== "" && !voices.some((v) => v.name === chosen);
            return (
              <div key={speaker} className="st-row">
                <span className="st-voice-speaker">{speaker}</span>
                <select className="st-select" aria-label={`Voice of ${speaker}`} value={chosen} onChange={(e) => choose(speaker, e.target.value)}>
                  <option value="">Automatic</option>
                  {missing ? <option value={chosen}>{chosen} (not installed)</option> : null}
                  {voices.map((v) => <option key={v.name} value={v.name}>{v.name} ({v.lang})</option>)}
                </select>
                <Button onClick={() => test(speaker)} label={`Test the voice of ${speaker}`}>Test</Button>
              </div>
            );
          })}
        </>
      )}
    </div>
  );
}
