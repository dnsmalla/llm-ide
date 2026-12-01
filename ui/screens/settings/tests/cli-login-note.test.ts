// The note under the token field after Save / Clear token: it reads the core's optional cliLogin field, picks the
// notice style and never shows anything but the core's own sentence.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cliLoginNoteOf } from "../cli-login-note.ts";

test("a signed-in note is a success line with the core's sentence", () => {
  const note = cliLoginNoteOf({ ok: true, cliLogin: { provider: "gitlab", status: "signed_in", message: "Also signed in glab for gitlab.com." } });
  assert.deepEqual(note, { tone: "ok", text: "Also signed in glab for gitlab.com." });
});

test("a signed-out note is a success line too", () => {
  const note = cliLoginNoteOf({ ok: true, cliLogin: { provider: "github", status: "signed_out", message: "Also signed out of gh for github.com." } });
  assert.equal(note?.tone, "ok");
});

test("a missing CLI and a failed sign-in are hints, not errors", () => {
  const missing = cliLoginNoteOf({ ok: true, cliLogin: { provider: "gitlab", status: "not_installed", message: "glab is not installed here, so only the app uses this token." } });
  assert.equal(missing?.tone, "hint");
  const failed = cliLoginNoteOf({ ok: true, cliLogin: { provider: "gitlab", status: "failed", message: "Could not sign in glab: it exited with code 1." } });
  assert.deepEqual(failed, { tone: "hint", text: "Could not sign in glab: it exited with code 1." });
});

test("an existing login left alone is a success line; a shared server is a hint", () => {
  const left = cliLoginNoteOf({ cliLogin: { provider: "gitlab", status: "already_signed_in", message: "glab was already signed in for gitlab.com; left as is." } });
  assert.equal(left?.tone, "ok");
  const shared = cliLoginNoteOf({ cliLogin: { provider: "gitlab", status: "shared_server", message: "Shared server: gh/glab were not signed in; each user's token stays in the app." } });
  assert.equal(shared?.tone, "hint");
});

test("no cliLogin field (a non-forge key, or an older core) gives no note", () => {
  assert.equal(cliLoginNoteOf({ ok: true }), null);
  assert.equal(cliLoginNoteOf(undefined), null);
  assert.equal(cliLoginNoteOf("text"), null);
  assert.equal(cliLoginNoteOf({ ok: true, cliLogin: null }), null);
});

test("an unknown status, a missing message or a blank message gives no note", () => {
  assert.equal(cliLoginNoteOf({ cliLogin: { status: "exploded", message: "x" } }), null);
  assert.equal(cliLoginNoteOf({ cliLogin: { status: "failed" } }), null);
  assert.equal(cliLoginNoteOf({ cliLogin: { status: "failed", message: "   " } }), null);
});

test("a long message is capped so a bad response cannot fill the card", () => {
  const note = cliLoginNoteOf({ cliLogin: { status: "failed", message: "x".repeat(1000) } });
  assert.ok(note);
  assert.ok(note.text.length <= 301);
  assert.ok(note.text.endsWith("…"));
});
