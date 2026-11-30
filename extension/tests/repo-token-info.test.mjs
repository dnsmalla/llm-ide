// Pure parsers behind POST /kb/repos/check-token: granted scopes and expiry from the provider answers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseGithubScopes, parseGithubExpiry, parseGitlabTokenInfo, normalizeExpiry } from "../server/repo-token-info.mjs";

test("a GitHub X-OAuth-Scopes header is a classic token with its scope list", () => {
  assert.deepEqual(parseGithubScopes("repo, read:user"), { kind: "classic", scopes: ["repo", "read:user"] });
  assert.deepEqual(parseGithubScopes(""), { kind: "classic", scopes: [] });
});

test("a GitHub answer without the scopes header is a fine-grained token with no scope list", () => {
  assert.deepEqual(parseGithubScopes(null), { kind: "fine-grained" });
});

test("the GitHub expiry header becomes an ISO timestamp; absent or junk is null", () => {
  assert.equal(parseGithubExpiry("2026-12-31 23:59:59 UTC"), "2026-12-31T23:59:59.000Z");
  assert.equal(parseGithubExpiry(null), null);
  assert.equal(parseGithubExpiry("not a date"), null);
});

test("GitLab personal_access_tokens/self gives scopes and a date-only expiry as UTC midnight", () => {
  assert.deepEqual(
    parseGitlabTokenInfo({ scopes: ["api", "read_repository"], expires_at: "2026-06-30" }),
    { scopes: ["api", "read_repository"], expiresAt: "2026-06-30T00:00:00.000Z" },
  );
  assert.deepEqual(parseGitlabTokenInfo({ scopes: [], expires_at: null }), { scopes: [], expiresAt: null });
});

test("an unusable GitLab answer is null so the check falls back silently", () => {
  assert.equal(parseGitlabTokenInfo(null), null);
  assert.equal(parseGitlabTokenInfo({ message: "404 Not Found" }), null);
  assert.equal(parseGitlabTokenInfo({ scopes: "api" }), null);
});

test("normalizeExpiry accepts only parseable values", () => {
  assert.equal(normalizeExpiry(""), null);
  assert.equal(normalizeExpiry("2027-01-02"), "2027-01-02T00:00:00.000Z");
});
