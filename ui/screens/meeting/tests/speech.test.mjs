import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DEFAULT_SOUND, PIECE_GRACE_MS, PIECE_PER_CHAR_MS, createVoice, readLines, readSound, speechChunks, voiceIndexFor, writeSound } from "../speech.ts";

function memoryStorage() {
  const map = new Map();
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => { map.set(k, String(v)); } };
}

// A speech engine that records what it is asked to say and finishes an utterance only when told to.
function fakeSynth(voices = [{ lang: "en-US", name: "A" }, { lang: "ja-JP", name: "J" }, { lang: "en-GB", name: "B" }]) {
  const spoken = [];
  let pending = null;
  const synth = {
    cancelled: 0,
    getVoices: () => voices,
    speak(u) { spoken.push(u); pending = u; },
    cancel() { synth.cancelled += 1; const u = pending; pending = null; u?.onend?.(); },
    finish() { const u = pending; pending = null; u?.onend?.(); },
    fail() { const u = pending; pending = null; u?.onerror?.(); },
  };
  class Utterance { constructor(text) { this.text = text; this.voice = null; this.lang = ""; this.volume = 1; this.onend = null; this.onerror = null; } }
  return { synth, Utterance, spoken };
}
const tick = () => new Promise((r) => setImmediate(r));

test("the sound choice is kept, and anything unreadable is the default (sound on, captions on)", () => {
  const s = memoryStorage();
  assert.deepEqual(readSound(s), DEFAULT_SOUND);
  writeSound({ on: false, volume: 35, captions: false }, s);
  assert.deepEqual(readSound(s), { on: false, volume: 35, captions: false });
  s.setItem("llmide.meeting.sound.v1", "{broken");
  assert.deepEqual(readSound(s), DEFAULT_SOUND);
  s.setItem("llmide.meeting.sound.v1", JSON.stringify({ on: "yes", volume: 900, captions: 1 }));
  assert.deepEqual(readSound(s), { on: true, volume: 100, captions: true });
});

test("speechChunks splits at sentence ends and keeps every piece within the limit", () => {
  assert.deepEqual(speechChunks("Warning. 3 files changed! Is it pushed? Yes."), ["Warning.", "3 files changed!", "Is it pushed?", "Yes."]);
  const long = `${"word ".repeat(100).trim()}.`;
  const parts = speechChunks(long, 50);
  assert.ok(parts.length > 5 && parts.every((p) => p.length <= 50));
  assert.equal(parts.join(" "), long);
  assert.deepEqual(speechChunks("   "), []);
  assert.deepEqual(speechChunks("x".repeat(25), 10), ["x".repeat(10), "x".repeat(10), "x".repeat(5)]);
});

test("each speaker keeps one voice; with no voice everyone takes the default", () => {
  const speakers = ["Moderator", "Docs agent", "Code agent"];
  assert.deepEqual(speakers.map((s) => voiceIndexFor(s, speakers, 2)), [0, 1, 0]);
  assert.equal(voiceIndexFor("Docs agent", speakers, 2), 1);
  assert.equal(voiceIndexFor("Unknown", speakers, 2), 0);
  assert.equal(voiceIndexFor("Docs agent", speakers, 0), -1);
});

test("a line is spoken piece by piece in an English voice at the chosen volume", async () => {
  const f = fakeSynth();
  const voice = createVoice(f.synth, f.Utterance);
  assert.equal(voice.available, true);
  assert.equal(voice.voiceCount(), 2, "only the English voices are handed out");
  let done = false;
  const p = voice.speak("First. Second.", { voice: 1, volume: 50 }).then(() => { done = true; });
  assert.deepEqual(f.spoken.map((u) => u.text), ["First."]);
  assert.equal(f.spoken[0].voice.name, "B");
  assert.equal(f.spoken[0].volume, 0.5);
  f.synth.finish();
  assert.deepEqual(f.spoken.map((u) => u.text), ["First.", "Second."]);
  await tick();
  assert.equal(done, false);
  f.synth.fail();
  await p;
  assert.equal(done, true, "a piece that fails still ends the line");
});

test("cancel stops the rest of the line, and a later line is not held back by it", async () => {
  const f = fakeSynth();
  const voice = createVoice(f.synth, f.Utterance);
  const first = voice.speak("One. Two. Three.", { voice: 0, volume: 100 });
  voice.cancel();
  await first;
  assert.deepEqual(f.spoken.map((u) => u.text), ["One."], "nothing after the cancelled piece is spoken");
  const second = voice.speak("Next.", { voice: -1, volume: 100 });
  assert.equal(f.spoken.at(-1).text, "Next.");
  assert.equal(f.spoken.at(-1).voice, null, "-1 keeps the engine's default voice");
  f.synth.finish();
  await second;
});

test("without speech synthesis the voice is unavailable and speaking is a no-op", async () => {
  const voice = createVoice(undefined, undefined);
  assert.equal(voice.available, false);
  assert.equal(voice.voiceCount(), 0);
  voice.unlock();
  voice.cancel();
  await voice.speak("anything", { voice: 0, volume: 100 });
});

test("unlock speaks one silent, empty utterance inside the user's click", () => {
  const f = fakeSynth();
  createVoice(f.synth, f.Utterance).unlock();
  assert.deepEqual(f.spoken.map((u) => [u.text, u.volume]), [["", 0]]);
});

test("readLines speaks the meeting in order, one voice per speaker, and reports each line before it is spoken", async () => {
  const f = fakeSynth([{ lang: "en-US", name: "A" }, { lang: "en-GB", name: "B" }]);
  const voice = createVoice(f.synth, f.Utterance);
  const lines = [{ speaker: "Moderator", text: "Welcome." }, { speaker: "Docs agent", text: "All fine." }, { speaker: "Moderator", text: "Thanks." }];
  const seen = [];
  let volume = 40;
  readLines(voice, lines, () => volume, (i) => seen.push(i));
  assert.deepEqual(seen, [0]);
  assert.deepEqual(f.spoken.map((u) => [u.text, u.voice.name, u.volume]), [["Welcome.", "A", 0.4]]);
  volume = 90;
  f.synth.finish();
  await tick();
  assert.deepEqual(seen, [0, 1]);
  assert.deepEqual([f.spoken[1].text, f.spoken[1].voice.name, f.spoken[1].volume], ["All fine.", "B", 0.9], "the volume is read for each line");
  f.synth.finish();
  await tick();
  assert.equal(f.spoken[2].voice.name, "A", "a speaker keeps its voice");
  f.synth.finish();
  await tick();
  assert.deepEqual(seen, [0, 1, 2, null], "null once the last line was spoken");
});

test("stopping a reading speaks nothing more and reports nothing more", async () => {
  const f = fakeSynth();
  const voice = createVoice(f.synth, f.Utterance);
  const seen = [];
  const stop = readLines(voice, [{ speaker: "A", text: "One." }, { speaker: "B", text: "Two." }], () => 100, (i) => seen.push(i));
  stop();
  stop();
  await tick();
  assert.deepEqual(seen, [0]);
  assert.deepEqual(f.spoken.map((u) => u.text), ["One."]);
  assert.equal(f.synth.cancelled, 1, "the engine is cancelled once");
});

test("with no voice available a reading still walks every line (captions only)", async () => {
  const seen = [];
  readLines(createVoice(undefined, undefined), [{ speaker: "A", text: "One." }, { speaker: "B", text: "Two." }], () => 100, (i) => seen.push(i));
  await tick();
  await tick();
  await tick();
  assert.deepEqual(seen, [0, 1, null]);
});

test("the voice module parses on an older webview: no regex lookbehind", () => {
  const source = readFileSync(new URL("../speech.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source.replace(/\/\/.*$/gm, ""), /\(\?<[=!]/);
  assert.deepEqual(speechChunks("See README.md and v1.2 now. Done."), ["See README.md and v1.2 now.", "Done."], "a dot inside a word does not end a sentence");
});

test("a piece that never reports its end is given up after the grace time, so the reading goes on", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fakeSynth();
  const voice = createVoice(f.synth, f.Utterance);
  let done = false;
  const p = voice.speak("First. Second.", { voice: 0, volume: 100 }).then(() => { done = true; });
  assert.deepEqual(f.spoken.map((u) => u.text), ["First."]);
  t.mock.timers.tick(PIECE_GRACE_MS + "First.".length * PIECE_PER_CHAR_MS - 1);
  assert.equal(f.spoken.length, 1, "not before the grace time");
  t.mock.timers.tick(1);
  assert.deepEqual(f.spoken.map((u) => u.text), ["First.", "Second."]);
  f.spoken[0].onend();
  assert.equal(f.spoken.length, 2, "a late end of the given-up piece does not skip the next one");
  f.synth.finish();
  await p;
  assert.equal(done, true);
});

test("a speaker's voice is fixed for the whole reading, even when more voices load meanwhile", async () => {
  const voices = [{ lang: "en-US", name: "A" }];
  const f = fakeSynth(voices);
  const voice = createVoice(f.synth, f.Utterance);
  readLines(voice, [{ speaker: "X", text: "One." }, { speaker: "Y", text: "Two." }], () => 100, () => {});
  voices.push({ lang: "en-GB", name: "B" });
  f.synth.finish();
  await tick();
  assert.deepEqual(f.spoken.map((u) => u.voice.name), ["A", "A"]);
});
