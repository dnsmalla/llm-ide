import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  DEFAULT_SOUND, OTHER_AGENTS, PIECE_GRACE_MS, PIECE_PER_CHAR_MS, VOICE_SPEAKERS, chosenVoice, createVoice, readSound, readVoices, speechChunks, voiceIndexFor, voiceOrder,
  writeSound, writeVoices,
} from "../speech.ts";

function memoryStorage() {
  const map = new Map();
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => { map.set(k, String(v)); } };
}

// A speech engine that records what it is asked to say and finishes an utterance only when told to.
function fakeSynth(voices = [{ lang: "ja-JP", name: "Kyoko" }, { lang: "en-US", name: "Alex" }, { lang: "en-GB", name: "Daniel" }]) {
  const spoken = [];
  const listeners = new Set();
  let pending = null;
  const synth = {
    cancelled: 0,
    getVoices: () => voices,
    speak(u) { spoken.push(u); pending = u; },
    cancel() { synth.cancelled += 1; const u = pending; pending = null; u?.onend?.(); },
    finish() { const u = pending; pending = null; u?.onend?.(); },
    fail() { const u = pending; pending = null; u?.onerror?.(); },
    addEventListener: (_type, l) => { listeners.add(l); },
    removeEventListener: (_type, l) => { listeners.delete(l); },
    changed() { for (const l of [...listeners]) l(); },
  };
  class Utterance { constructor(text) { this.text = text; this.voice = null; this.lang = ""; this.volume = 1; this.onend = null; this.onerror = null; } }
  return { synth, Utterance, spoken, listeners };
}
const tick = () => new Promise((r) => setImmediate(r));
// A timer set before this one fires first, so this waits out a deferred start made earlier (real timers only).
const nextTurn = () => new Promise((r) => setTimeout(r, 0));

test("the sound choice is kept, and anything unreadable is the default (sound on)", () => {
  const s = memoryStorage();
  assert.deepEqual(readSound(s), DEFAULT_SOUND);
  writeSound({ on: false, volume: 35 }, s);
  assert.deepEqual(readSound(s), { on: false, volume: 35 });
  s.setItem("llmide.meeting.sound.v1", "{broken");
  assert.deepEqual(readSound(s), DEFAULT_SOUND);
  s.setItem("llmide.meeting.sound.v1", JSON.stringify({ on: "yes", volume: 900, captions: false }));
  assert.deepEqual(readSound(s), { on: true, volume: 100 });
});

test("a voice is chosen per speaker; an agent the user added takes the Other agents row; no choice is automatic", () => {
  const s = memoryStorage();
  assert.deepEqual(readVoices(s), {});
  writeVoices({ "Docs agent": "Daniel", [OTHER_AGENTS]: "Alex", Stranger: "x", "Code agent": "" }, s);
  assert.deepEqual(readVoices(s), { "Docs agent": "Daniel", [OTHER_AGENTS]: "Alex" }, "only the listed speakers, only real names");
  const choices = readVoices(s);
  assert.equal(chosenVoice("Docs agent", choices), "Daniel");
  assert.equal(chosenVoice("Code agent", choices), null, "a built-in agent without a choice is automatic");
  assert.equal(chosenVoice("Tests", choices), "Alex", "a folder agent takes Other agents");
  assert.equal(chosenVoice("Tests", {}), null);
  assert.ok(VOICE_SPEAKERS.includes("Moderator") && VOICE_SPEAKERS.includes(OTHER_AGENTS));
  s.setItem("llmide.meeting.voices.v1", "[1,2]");
  assert.deepEqual(readVoices(s), {});
});

test("speechChunks splits at sentence ends, keeps every piece within the limit, and uses no lookbehind", () => {
  assert.deepEqual(speechChunks("Warning. 3 files changed! Is it pushed? Yes."), ["Warning.", "3 files changed!", "Is it pushed?", "Yes."]);
  assert.deepEqual(speechChunks("See README.md and v1.2 now. Done."), ["See README.md and v1.2 now.", "Done."], "a dot inside a word does not end a sentence");
  const long = `${"word ".repeat(100).trim()}.`;
  const parts = speechChunks(long, 50);
  assert.ok(parts.length > 5 && parts.every((p) => p.length <= 50));
  assert.equal(parts.join(" "), long);
  assert.deepEqual(speechChunks("   "), []);
  assert.deepEqual(speechChunks("x".repeat(25), 10), ["x".repeat(10), "x".repeat(10), "x".repeat(5)]);
  const source = readFileSync(new URL("../speech.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source.replace(/\/\/.*$/gm, ""), /\(\?<[=!]/, "WebKit before 16.4 cannot parse a lookbehind");
});

test("each speaker keeps one automatic voice; with no voice everyone takes the default", () => {
  const speakers = ["Moderator", "Docs agent", "Code agent"];
  assert.deepEqual(speakers.map((s) => voiceIndexFor(s, speakers, 2)), [0, 1, 0]);
  assert.equal(voiceIndexFor("Unknown", speakers, 2), 0);
  assert.equal(voiceIndexFor("Docs agent", speakers, 0), -1);
});

test("the voice list puts English first, and a listener hears when the engine loads its voices", () => {
  const f = fakeSynth();
  const voice = createVoice(f.synth, f.Utterance);
  assert.deepEqual(voice.voices(), [{ name: "Alex", lang: "en-US" }, { name: "Daniel", lang: "en-GB" }, { name: "Kyoko", lang: "ja-JP" }]);
  assert.equal(voice.voiceCount(), 2);
  let heard = 0;
  const stop = voice.onVoicesChanged(() => { heard += 1; });
  f.synth.changed();
  stop();
  f.synth.changed();
  assert.equal(heard, 1);
  assert.equal(f.listeners.size, 0);
});

test("the user's voice wins when the system has it; otherwise the automatic English voice is used", async () => {
  const f = fakeSynth();
  const voice = createVoice(f.synth, f.Utterance);
  const p = voice.speak("Hello.", { voice: 0, voiceName: "Kyoko", volume: 50 });
  assert.deepEqual([f.spoken[0].voice.name, f.spoken[0].lang, f.spoken[0].volume], ["Kyoko", "ja-JP", 0.5]);
  f.synth.finish();
  await p;
  const q = voice.speak("Hello.", { voice: 1, voiceName: "Gone", volume: 100 });
  assert.deepEqual([f.spoken[1].voice.name, f.spoken[1].lang], ["Daniel", "en-GB"], "a voice the system no longer has falls back");
  f.synth.finish();
  await q;
  const r = voice.speak("Hello.", { voice: -1, volume: 100 });
  assert.deepEqual([f.spoken[2].voice, f.spoken[2].lang], [null, "en-US"], "-1 keeps the engine's default voice");
  f.synth.finish();
  await r;
});

test("a text is spoken piece by piece; a piece that fails still ends it; cancel stops the rest", async () => {
  const f = fakeSynth();
  const voice = createVoice(f.synth, f.Utterance);
  let done = false;
  const p = voice.speak("First. Second.", { voice: 0, volume: 100 }).then(() => { done = true; });
  assert.deepEqual(f.spoken.map((u) => u.text), ["First."]);
  f.synth.finish();
  assert.deepEqual(f.spoken.map((u) => u.text), ["First.", "Second."]);
  await tick();
  assert.equal(done, false);
  f.synth.fail();
  await p;
  assert.equal(done, true);
  const first = voice.speak("One. Two. Three.", { voice: 0, volume: 100 });
  voice.cancel();
  await first;
  assert.deepEqual(f.spoken.slice(2).map((u) => u.text), ["One."], "nothing after the cancelled piece is spoken");
});

test("a piece that never reports its end is given up after the grace time", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fakeSynth();
  const voice = createVoice(f.synth, f.Utterance);
  const p = voice.speak("First. Second.", { voice: 0, volume: 100 });
  t.mock.timers.tick(PIECE_GRACE_MS + "First.".length * PIECE_PER_CHAR_MS - 1);
  assert.equal(f.spoken.length, 1, "not before the grace time");
  t.mock.timers.tick(1);
  assert.deepEqual(f.spoken.map((u) => u.text), ["First.", "Second."]);
  f.spoken[0].onend();
  assert.equal(f.spoken.length, 2, "a late end of the given-up piece does not skip the next one");
  f.synth.finish();
  await p;
});

test("without speech synthesis the voice is unavailable and every call is a no-op", async () => {
  const voice = createVoice(undefined, undefined);
  assert.equal(voice.available, false);
  assert.deepEqual([voice.voiceCount(), voice.voices()], [0, []]);
  voice.unlock();
  voice.cancel();
  voice.onVoicesChanged(() => {})();
  await voice.speak("anything", { voice: 0, volume: 100 });
});

test("unlock speaks one silent, empty utterance inside the user's click", () => {
  const f = fakeSynth();
  createVoice(f.synth, f.Utterance).unlock();
  assert.deepEqual(f.spoken.map((u) => [u.text, u.volume]), [["", 0]]);
});

test("cancel ends the speak at once, even when the engine reports nothing for the piece it dropped", async () => {
  const f = fakeSynth();
  f.synth.cancel = () => {};
  const voice = createVoice(f.synth, f.Utterance);
  let done = false;
  void voice.speak("One. Two.", { voice: 0, volume: 100 }).then(() => { done = true; });
  voice.cancel();
  await tick();
  assert.equal(done, true);
  assert.deepEqual(f.spoken.map((u) => u.text), ["One."]);
});

test("a built-in speaker's automatic voice does not depend on who attends, so Test in Settings plays the meeting's voice", () => {
  const order = voiceOrder(["Code agent", "Tests", "Self-Heal agent", "iOS app"]);
  assert.deepEqual(order, ["Moderator", "Docs agent", "Code agent", "Graph agent", "Self-Heal agent", "Tests", "iOS app"]);
  for (const speaker of ["Moderator", "Code agent", "Self-Heal agent"]) {
    assert.equal(voiceIndexFor(speaker, order, 4), voiceIndexFor(speaker, VOICE_SPEAKERS, 4), speaker);
  }
  assert.equal(voiceIndexFor("Tests", order, 9), voiceIndexFor(OTHER_AGENTS, VOICE_SPEAKERS, 9), "Other agents tests the first added agent's voice");
});

test("cancel leaves the engine alone when nothing is being said (a cancel with nothing to cancel can silence WebKit)", async () => {
  const f = fakeSynth();
  const voice = createVoice(f.synth, f.Utterance);
  voice.unlock();
  voice.cancel();
  assert.equal(f.synth.cancelled, 0, "the unlock from the Start click is not dropped");
  const p = voice.speak("One.", { voice: 0, volume: 100 });
  f.synth.finish();
  await p;
  voice.cancel();
  assert.equal(f.synth.cancelled, 0, "the text was finished");
  void voice.speak("Two. Three.", { voice: 0, volume: 100 });
  voice.cancel();
  assert.equal(f.synth.cancelled, 1);
});

test("a newer text cancels the engine's queue, so it is not spoken behind the old text", async () => {
  const f = fakeSynth();
  const voice = createVoice(f.synth, f.Utterance);
  const old = voice.speak("One. Two.", { voice: 0, volume: 100 });
  const next = voice.speak("Three.", { voice: 0, volume: 100 });
  assert.equal(f.synth.cancelled, 1, "the engine drops the old piece");
  await old;
  assert.deepEqual(f.spoken.map((u) => u.text), ["One."], "the new text waits one turn after the cancel");
  await nextTurn();
  assert.deepEqual(f.spoken.map((u) => u.text), ["One.", "Three."], "the old text's second piece is not spoken");
  f.synth.finish();
  await next;
});

test("a replacement speaks on the next tick, after the cancel, never in the same turn", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fakeSynth();
  const voice = createVoice(f.synth, f.Utterance);
  void voice.speak("One. Two.", { voice: 0, volume: 100 });
  const next = voice.speak("Three.", { voice: 0, volume: 100 });
  assert.equal(f.synth.cancelled, 1);
  assert.deepEqual(f.spoken.map((u) => u.text), ["One."], "the cancel is not followed by a speak in the same turn");
  t.mock.timers.tick(0);
  assert.deepEqual(f.spoken.map((u) => u.text), ["One.", "Three."]);
  f.synth.finish();
  await next;
});

test("hush during the gap between a replacement's cancel and its start speaks nothing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fakeSynth();
  const voice = createVoice(f.synth, f.Utterance);
  void voice.speak("One. Two.", { voice: 0, volume: 100 });
  const next = voice.speak("Three.", { voice: 0, volume: 100 });
  voice.cancel();
  t.mock.timers.tick(0);
  assert.deepEqual(f.spoken.map((u) => u.text), ["One."], "the hushed text is never started");
  await next;
});

test("a further replacement during the gap speaks only the newest text", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fakeSynth();
  const voice = createVoice(f.synth, f.Utterance);
  void voice.speak("One. Two.", { voice: 0, volume: 100 });
  const middle = voice.speak("Three.", { voice: 0, volume: 100 });
  const last = voice.speak("Four.", { voice: 0, volume: 100 });
  t.mock.timers.tick(0);
  assert.deepEqual(f.spoken.map((u) => u.text), ["One.", "Four."], "the middle text is never started");
  await middle;
  f.synth.finish();
  await last;
});

test("the old utterance's late end does not settle the replacement", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fakeSynth();
  // This engine reports nothing for the piece it drops, so its end arrives late, after the replacement has started.
  f.synth.cancel = () => { f.synth.cancelled += 1; };
  const voice = createVoice(f.synth, f.Utterance);
  void voice.speak("One. Two.", { voice: 0, volume: 100 });
  let done = false;
  const next = voice.speak("Three.", { voice: 0, volume: 100 }).then(() => { done = true; });
  t.mock.timers.tick(0);
  assert.deepEqual(f.spoken.map((u) => u.text), ["One.", "Three."]);
  f.spoken[0].onend();
  await tick();
  assert.equal(done, false, "the old end does not finish the new text");
  assert.deepEqual(f.spoken.map((u) => u.text), ["One.", "Three."], "and does not start the old text's next piece");
  f.synth.finish();
  await next;
  assert.equal(done, true);
});

test("a first text with nothing under way does not cancel the engine", async () => {
  const f = fakeSynth();
  const voice = createVoice(f.synth, f.Utterance);
  const p = voice.speak("One.", { voice: 0, volume: 100 });
  assert.equal(f.synth.cancelled, 0);
  f.synth.finish();
  await p;
});
