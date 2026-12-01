import { test } from "node:test";
import assert from "node:assert/strict";
import { expiryLine, featureAccess, forgetFacts, sshServerName, tokenPageUrl } from "../repo-token-help.ts";

test("the GitHub classic token page is pre-filled with the description and the repo scope", () => {
  assert.equal(
    tokenPageUrl("github", "https://gitlab.com"),
    "https://github.com/settings/tokens/new?description=LLM-IDE&scopes=repo",
  );
});

test("the GitLab token page uses the configured base and the three scopes", () => {
  assert.equal(
    tokenPageUrl("gitlab", "https://gitlab.com"),
    "https://gitlab.com/-/user_settings/personal_access_tokens?name=LLM-IDE&scopes=api,read_repository,write_repository",
  );
});

test("a self-hosted GitLab under a path keeps that path and drops trailing slashes", () => {
  assert.equal(
    tokenPageUrl("gitlab", "https://git.example.com/gitlab/"),
    "https://git.example.com/gitlab/-/user_settings/personal_access_tokens?name=LLM-IDE&scopes=api,read_repository,write_repository",
  );
});

test("a GitLab base that is not plain https is refused, so no token page is offered", () => {
  for (const base of ["http://gitlab.example.com", "https://user:pw@gitlab.example.com", "https://gitlab.example.com/?x=1", "not a url", ""]) {
    assert.equal(tokenPageUrl("gitlab", base), null, base);
  }
});

test("GitHub classic: the repo scope covers clone, ship and issues", () => {
  const rows = featureAccess("github", { kind: "classic", scopes: ["repo", "read:user"] });
  assert.deepEqual(rows.map((r) => [r.feature, r.ok]), [["clone", true], ["ship", true], ["issues", true]]);
});

test("GitHub classic without repo names repo as the missing permission", () => {
  const rows = featureAccess("github", { kind: "classic", scopes: ["read:user"] });
  assert.deepEqual(rows.map((r) => [r.ok, r.needs]), [[false, "repo"], [false, "repo"], [false, "repo"]]);
});

test("GitHub fine-grained: no verdict, the check is left to the provider", () => {
  const rows = featureAccess("github", { kind: "fine-grained" });
  assert.equal(rows.every((r) => r.ok === null), true);
  assert.match(rows[0]!.note ?? "", /Fine-grained token/);
});

test("GitLab: read_repository clones, but ship and issues need api", () => {
  const readOnly = featureAccess("gitlab", { scopes: ["read_repository"] });
  assert.deepEqual(readOnly.map((r) => [r.feature, r.ok, r.needs]), [
    ["clone", true, undefined],
    ["ship", false, "api"],
    ["issues", false, "api"],
  ]);
  const apiOnly = featureAccess("gitlab", { scopes: ["api"] });
  assert.deepEqual(apiOnly.map((r) => r.ok), [true, true, true]);
});

test("GitLab: write_repository alone does not pass Ship, because opening the merge request needs api", () => {
  const pushOnly = featureAccess("gitlab", { scopes: ["read_repository", "write_repository"] });
  assert.deepEqual(pushOnly.map((r) => [r.feature, r.ok, r.needs]), [
    ["clone", true, undefined],
    ["ship", false, "api"],
    ["issues", false, "api"],
  ]);
});

test("GitLab without a scope list (instance without token info) gives no verdict", () => {
  const rows = featureAccess("gitlab", {});
  assert.equal(rows.every((r) => r.ok === null), true);
});

test("expiry line: a date, 'No expiry' for a known non-expiring token, nothing when unknown", () => {
  assert.equal(expiryLine("2026-12-31T23:59:59.000Z"), "Expires on 2026-12-31.");
  assert.equal(expiryLine(null), "No expiry.");
  assert.equal(expiryLine(undefined), null);
});

test("forgetFacts drops one provider's check result and keeps the other's", () => {
  const facts = { gitlab: { scopes: ["api"] }, github: { kind: "classic" as const, scopes: ["repo"] } };
  assert.deepEqual(forgetFacts(facts, "gitlab"), { gitlab: null, github: { kind: "classic", scopes: ["repo"] } });
  assert.equal(facts.gitlab.scopes[0], "api", "the input is not mutated");
});

test("the SSH server is named by its label, then its host, then the generic fallback", () => {
  assert.equal(sshServerName({ label: "Lab box", host: "10.0.0.5" }), "Lab box");
  assert.equal(sshServerName({ label: "  ", host: "build.example.com" }), "build.example.com");
  assert.equal(sshServerName({ label: "", host: "" }), "the SSH server");
  assert.equal(sshServerName(null), "the SSH server");
});
