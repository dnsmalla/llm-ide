import { test } from "node:test";
import assert from "node:assert/strict";
import { CLI_SETUP_TIMEOUT_MS, cliButton, decodeCliStatus, readCliStatus, runCliSetup } from "../cli-setup.ts";
import { ApiError } from "../core-api.ts";

const base = { tool: "glab", installed: true, signedIn: true, canInstall: true, installHint: "brew install glab", available: true };

test("decodeCliStatus keeps only glab / gh and booleans that are exactly true", () => {
  assert.deepEqual(decodeCliStatus(base), base);
  assert.equal(decodeCliStatus({ ...base, tool: "rm" }), null);
  assert.equal(decodeCliStatus("x"), null);
  assert.equal(decodeCliStatus({ ...base, installed: "yes" })?.installed, false);
});

test("cliButton: red while missing or signed out; plain once signed in", () => {
  const s = decodeCliStatus(base)!;
  assert.deepEqual(cliButton({ ...s, installed: false }, true), { label: "Install glab and sign in", needsAction: true, actionable: true });
  assert.deepEqual(cliButton({ ...s, installed: false, canInstall: false }, true), { label: "glab is not installed", needsAction: true, actionable: false });
  assert.deepEqual(cliButton({ ...s, signedIn: false }, true), { label: "Sign in glab", needsAction: true, actionable: true });
  assert.equal(cliButton({ ...s, signedIn: false }, false).actionable, false);
  assert.deepEqual(cliButton(s, true), { label: "glab signed in", needsAction: false, actionable: false });
});

const client = (answer: (method: string, path: string, body: unknown) => { status: number; body: unknown }) => ({
  calls: [] as { method: string; path: string; body: unknown }[],
  async request(method: string, path: string, body?: unknown) { this.calls.push({ method, path, body }); return answer(method, path, body); },
});

test("readCliStatus: no URL goes to the core (it uses the token's own host); an older core (404) hides the row", async () => {
  const c = client(() => ({ status: 200, body: base }));
  assert.deepEqual(await readCliStatus(c as never, "gitlab"), base);
  assert.equal(c.calls[0].path, "/auth/me/cli-status?provider=gitlab");
  assert.equal(await readCliStatus(client(() => ({ status: 404, body: { error: { code: "NOT_FOUND" } } })) as never, "github"), null);
  await assert.rejects(readCliStatus(client(() => ({ status: 500, body: {} })) as never, "github"), ApiError);
});

test("runCliSetup joins the install and sign-in lines and never sends a token", async () => {
  const c = client(() => ({ status: 200, body: { status: base, install: { ok: true, message: "Installed glab with Homebrew." }, cliLogin: { status: "signed_in", message: "Also signed in glab for gitlab.com." } } }));
  const out = await runCliSetup(c as never, "gitlab");
  assert.equal(out.note, "Installed glab with Homebrew. Also signed in glab for gitlab.com.");
  assert.deepEqual(c.calls[0].body, { provider: "gitlab" });
});

test("runCliSetup outwaits the core's 10-minute Homebrew install instead of the 30 s default", async () => {
  const timeouts: (number | undefined)[] = [];
  const c = { async request(_m: string, _p: string, _b?: unknown, _s?: AbortSignal, _h?: Record<string, string>, timeoutMs?: number) { timeouts.push(timeoutMs); return { status: 200, body: { status: base } }; } };
  await runCliSetup(c as never, "gitlab");
  assert.equal(timeouts[0], CLI_SETUP_TIMEOUT_MS);
  assert.ok(CLI_SETUP_TIMEOUT_MS >= 10 * 60_000);
});
