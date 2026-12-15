// One shared session list for ChatScreen and the Duet sidebar: two readers, one fetch; a send reorders both.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { loadChat } from "./helpers.mjs";

let c;
before(async () => { c = await loadChat("session-list"); });
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("ChatScreen and the Duet sidebar share one session fetch", async () => {
  const ui = c.createChatUiStore(null);
  let calls = 0;
  const store = {
    listSessions: async () => {
      calls += 1;
      return [{ id: "a", title: "A", updatedAt: 100 }, { id: "b", title: "B", updatedAt: 200 }];
    },
  };
  const first = c.sessionListStore(ui, store, "chat");
  const second = c.sessionListStore(ui, store, "chat");
  assert.equal(first, second, "the UI store owns one list");
  first.refresh("rev-1");
  second.refresh("rev-1");
  await tick();
  assert.equal(calls, 1, "overlapping readers do not repeat the list request");
  assert.deepEqual(first.getSnapshot().sessions.map((s) => s.id), ["b", "a"]);
  first.refresh("rev-1");
  await tick();
  assert.equal(calls, 1, "the same revision is not fetched twice");
  first.refresh("rev-2");
  await tick();
  assert.equal(calls, 2);
});

test("touching a chat reorders the shared list for every reader", async () => {
  const ui = c.createChatUiStore(null);
  const store = { listSessions: async () => [{ id: "a", title: "A", updatedAt: 100 }, { id: "b", title: "B", updatedAt: 200 }] };
  const sidebar = c.sessionListStore(ui, store, "chat");
  const chat = c.sessionListStore(ui, store, "chat");
  sidebar.refresh("rev-1");
  await tick();
  let notices = 0;
  chat.subscribe(() => { notices += 1; });
  sidebar.touch("a");
  assert.deepEqual(chat.getSnapshot().sessions.map((s) => s.id), ["a", "b"]);
  assert.equal(notices, 1);
});

test("a failed list load retries on the same revision", async () => {
  const ui = c.createChatUiStore(null);
  let calls = 0;
  const store = {
    listSessions: async () => {
      calls += 1;
      if (calls === 1) throw new Error("core offline");
      return [{ id: "a", title: "A", updatedAt: 100 }];
    },
  };
  const list = c.sessionListStore(ui, store, "chat");
  list.refresh("rev-1");
  await tick();
  assert.equal(list.getSnapshot().error, "core offline");
  list.refresh("rev-1");
  await tick();
  assert.equal(calls, 2);
  assert.equal(list.getSnapshot().error, null);
  assert.deepEqual(list.getSnapshot().sessions.map((s) => s.id), ["a"]);
});
