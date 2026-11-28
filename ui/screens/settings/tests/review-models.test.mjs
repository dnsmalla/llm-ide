import test from "node:test";
import assert from "node:assert/strict";
import { addChoices, OPENAI_KIND_LABEL, CLAUDE_KIND_LABEL } from "../providers-model.ts";
import { claudeStatusLabel } from "../builtin-providers.ts";
import { BUILTIN_KEYS } from "../builtin-keys-model.ts";
import { BUILTIN_PROVIDERS } from "../builtin-providers.ts";
import { storeStateSentence } from "../agent-history-model.ts";

test("kind labels and copy carry no internal wording or backticks", () => {
  assert.equal(OPENAI_KIND_LABEL, "OpenAI-compatible");
  assert.equal(CLAUDE_KIND_LABEL, "Claude-compatible");
  const off = addChoices({ providers: [] }, false).find((c) => c.id === "claude-compatible");
  assert.doesNotMatch(off.unavailableReason, /API \d+|core/);
  for (const t of [...BUILTIN_KEYS.map((k) => k.hint), ...BUILTIN_PROVIDERS.map((p) => p.hint)]) assert.doesNotMatch(t, /`/);
});

test("Claude status only claims what the probe proved", () => {
  assert.equal(claudeStatusLabel({ ok: true, detail: "" }, { count: 3, detail: "" }), "CLI found · 3 models");
});

test("agent store states map to a sentence, unknown words are not shown", () => {
  assert.match(storeStateSentence("down"), /not running/);
  assert.equal(storeStateSentence("zzz"), "The history store reported a problem.");
});
