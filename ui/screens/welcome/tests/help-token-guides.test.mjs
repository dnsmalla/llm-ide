// The two token guides in Help & Guide: they exist as Recipes, jump to the Repositories group, are cross-linked, and
// use the same button names and permission names as the Repositories screen.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { HELP_TOPICS, topicFlow } from "../help.ts";
import { ALL_GROUPS } from "../../settings/groups.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCREEN = readFileSync(resolve(HERE, "../../settings/sections/RepositoriesSection.tsx"), "utf8");
const TOKEN_HELP = readFileSync(resolve(HERE, "../../settings/sections/TokenHelp.tsx"), "utf8");
const MODEL = readFileSync(resolve(HERE, "../../settings/repo-token-help.ts"), "utf8");
const byId = (id) => HELP_TOPICS.find((t) => t.id === id);
const GUIDES = ["connect-github", "connect-gitlab"];

test("both token guides exist as Recipes that open the Repositories settings group", () => {
  assert.ok(ALL_GROUPS.some((g) => g.id === "repositories"), "the anchor is a real settings group");
  for (const id of GUIDES) {
    const t = byId(id);
    assert.ok(t, id);
    assert.equal(t.group, "Recipes", id);
    assert.equal(t.target, "settings", id);
    assert.equal(t.settingsGroup, "repositories", id);
    assert.ok(t.steps.length >= 6, `${id} has numbered-step detail`);
    assert.ok(topicFlow(t)?.length >= 4, `${id} has a flow`);
    assert.ok(t.faq?.length >= 3, `${id} has a FAQ`);
  }
});

test("the SSH, permission and expiry questions are answered in both guides", () => {
  for (const id of GUIDES) {
    const questions = byId(id).faq.map((f) => f.q);
    assert.ok(questions.includes("Why does clone fail on my SSH server?"), id);
    assert.ok(questions.includes("What does each permission do?"), id);
    assert.ok(questions.includes("The token expired"), id);
  }
});

test("the issues, factory and Repositories topics link to both guides", () => {
  for (const from of ["issues", "factory", "set-repos"]) {
    for (const id of GUIDES) assert.ok(byId(from).related.includes(id), `${from} → ${id}`);
  }
});

test("the guides use the Repositories screen's button and field names", () => {
  const text = GUIDES.map((id) => [byId(id).what, ...byId(id).steps].join(" ")).join(" ");
  for (const label of ["Create a token", "Save token", "Check token", "Access Token", "Instance URL"]) {
    assert.ok(text.includes(label), `guide names "${label}"`);
    assert.ok(SCREEN.includes(label) || TOKEN_HELP.includes(label), `screen has "${label}"`);
  }
});

test("the guides name the same permissions as the token helper", () => {
  const gitlab = byId("connect-gitlab").steps.join(" ");
  for (const scope of ["api", "read_repository", "write_repository"]) {
    assert.ok(gitlab.includes(scope), `gitlab scope ${scope}`);
    assert.ok(MODEL.includes(scope) || TOKEN_HELP.includes(scope), `helper has ${scope}`);
  }
  assert.ok(byId("connect-github").steps.join(" ").includes("repo scope"), "github classic scope");
  assert.ok(MODEL.includes('scopes: "repo"'), "helper builds the repo scope");
});
