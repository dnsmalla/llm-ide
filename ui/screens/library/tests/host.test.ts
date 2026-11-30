import { test } from "node:test";
import assert from "node:assert/strict";
import { createNotesHost, decodeHeads, decodeListPage, decodeReadChunk, NotesError, notesErrorText, toNotesError } from "../host.ts";
import { SERVER_OUTDATED_TEXT } from "../../../kit/src/server-outdated.ts";

test("host errors become codes; only a text with no known code keeps its message", () => {
  assert.equal(toNotesError("not_downloaded: the file is in iCloud").code, "not_downloaded");
  assert.equal(toNotesError("outside_root: path is outside the notes folder").code, "outside_root");
  assert.equal(toNotesError("something odd").code, "io");
  assert.equal(toNotesError(new Error('host command "notes_list" is not available outside the desktop app')).code, "unavailable");
  assert.equal(toNotesError(new NotesError("no_root")).code, "no_root");
  assert.equal(toNotesError("no_llm_doc: the project has no llm-doc folder").code, "no_llm_doc");
  assert.equal(toNotesError(undefined).code, "io");
  for (const code of ["no_root", "no_llm_doc", "invalid_root", "outside_root", "not_found", "not_downloaded", "too_large", "invalid_path", "io", "budget", "unavailable", "server_outdated"] as const) {
    assert.ok(notesErrorText(code).length > 10);
    assert.ok(!notesErrorText(code).includes(":"), "no raw `code: detail` text");
  }
});

test("an outdated server part reads as its own code, with the settings wording", () => {
  assert.equal(toNotesError("server_outdated: The server part is a different version.").code, "server_outdated");
  assert.equal(notesErrorText("server_outdated"), SERVER_OUTDATED_TEXT);
});

test("an unknown code or bare text keeps its readable message, without the code word or paths", () => {
  const coded = toNotesError("weird: the disk said no");
  assert.equal(coded.code, "io");
  assert.equal(notesErrorText(coded.code, coded.detail), "the disk said no");
  const bare = toNotesError("The link to the server dropped.");
  assert.equal(notesErrorText(bare.code, bare.detail), "The link to the server dropped.");
  const long = toNotesError(`weird: ${"x".repeat(500)}`);
  assert.equal(notesErrorText(long.code, long.detail), `${"x".repeat(200)}…`);
  const paths = toNotesError("weird: cannot open /Users/me/llm-doc/a.md and C:\\Users\\me\\b.md now");
  assert.equal(notesErrorText(paths.code, paths.detail), "cannot open … and … now");
  assert.equal(toNotesError("io: the disk said no").detail, "", "io keeps the generic wording");
  assert.equal(notesErrorText("io"), "The file could not be read.");
  assert.equal(notesErrorText("not_found", "ignored"), notesErrorText("not_found"), "known codes keep their wording");
});

test("decoders are defensive about the host's shapes", () => {
  const page = decodeListPage({ entries: [{ rel: "a.md", size: 5, mtime_ms: 7, placeholder: true }, { rel: "", size: 1 }, null, { size: 1 }, { rel: "b.md" }], next_cursor: "b.md", visited: 3 });
  assert.deepEqual(page.entries, [{ rel: "a.md", size: 5, mtimeMs: 7, placeholder: true }, { rel: "b.md", size: 0, mtimeMs: 0, placeholder: false }]);
  assert.equal(page.nextCursor, "b.md");
  assert.equal(decodeListPage({ entries: [], next_cursor: null }).nextCursor, null);
  assert.deepEqual(decodeListPage("junk"), { entries: [], nextCursor: null, visited: 0 });
  assert.deepEqual(decodeReadChunk({ rel: "a.md", size: 3, mtime_ms: 1, offset: 0, text: "abc", next_offset: null }), { rel: "a.md", size: 3, mtimeMs: 1, offset: 0, text: "abc", nextOffset: null });
  const heads = decodeHeads([{ rel: "a.md", size: 1, mtime_ms: 2, head: "---\n", error: null }, { rel: "b.md", head: null, error: "not_downloaded: x" }, 5]);
  assert.equal(heads.length, 2);
  assert.equal(heads[1]!.error, "not_downloaded");
});

test("createNotesHost maps command names and arguments, and wraps failures", async () => {
  const calls: [string, unknown][] = [];
  const host = createNotesHost(async <T,>(cmd: string, args?: Record<string, unknown>) => {
    calls.push([cmd, args]);
    if (cmd === "notes_read") throw "not_found: nope";
    if (cmd === "notes_root_get") return { name: "notes", root: "/Users/x/notes", project: true } as T;
    return { entries: [], next_cursor: null } as T;
  });
  assert.deepEqual(await host.rootGet(), { name: "notes", root: "/Users/x/notes", project: true });
  await host.list("c", 10);
  await assert.rejects(host.read("a.md", 0, 4096), (e: unknown) => e instanceof NotesError && e.code === "not_found");
  await host.heads(["a.md"], 2048);
  assert.deepEqual(calls.map((c) => c[0]), ["notes_root_get", "notes_list", "notes_read", "notes_heads"]);
  assert.deepEqual(calls[1]![1], { cursor: "c", limit: 10 });
  assert.deepEqual(calls[2]![1], { rel: "a.md", offset: 0, maxBytes: 4096 });
  // No write command is reachable through the typed host.
  assert.deepEqual(Object.keys(host).sort(), ["heads", "list", "read", "rootChoose", "rootClear", "rootGet", "rootSetServer"]);
});

test("rootSetServer sends the chosen server path and decodes the stored root", async () => {
  const calls: [string, unknown][] = [];
  const host = createNotesHost(async <T,>(cmd: string, args?: Record<string, unknown>) => {
    calls.push([cmd, args]);
    return { name: "notes", root: "/home/me/notes" } as T;
  });
  assert.deepEqual(await host.rootSetServer("/home/me/notes"), { name: "notes", root: "/home/me/notes", project: false });
  assert.deepEqual(calls, [["notes_root_set_server", { path: "/home/me/notes" }]]);
});

test("rootSetServer: a refused folder reaches the screen as its code", async () => {
  const host = createNotesHost(async () => { throw "invalid_root: too broad"; });
  await assert.rejects(host.rootSetServer("/"), (e: unknown) => e instanceof NotesError && e.code === "invalid_root");
});
