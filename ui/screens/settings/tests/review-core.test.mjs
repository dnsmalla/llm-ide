import test from "node:test";
import assert from "node:assert/strict";
import { accountLine } from "../misc-model.ts";
import { serverRows } from "../notices.ts";

test("accountLine: unreachable backend is not 'Not signed in'", () => {
  assert.equal(accountLine(null), "Not signed in");
  assert.equal(accountLine(null, true), "Could not reach the backend");
});

test("serverRows: no raw check keys, API version or log path", () => {
  const h = { status: "ok", apiVersion: 1, schemaVersion: 1, features: null, checks: { db: false } };
  const rows = serverRows({ appVersion: "1", coreTrust: "spawned", coreLogPath: "/l/c.log", platform: "mac" }, h);
  assert.equal(rows.find((r) => r.label === "Health checks").value, "Needs attention");
  assert.deepEqual(rows.map((r) => r.label), ["Backend", "Health checks", "Identity"]);
});
