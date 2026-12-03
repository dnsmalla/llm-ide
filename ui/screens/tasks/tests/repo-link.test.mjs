import { test } from "node:test";
import assert from "node:assert/strict";
import { clonePathInProject, clonePathsFor, hasLinkedRepoFor, linkedFolderOf, NO_SSH_REPO_REASON } from "../../../kit/src/repo.ts";
import { taskAvailability } from "../model.ts";

const repo = (over = {}) => ({ id: "r", displayName: "r", url: "https://github.com/o/r", clonePath: "/Users/me/src/r", serverClonePaths: [], active: true, ...over });
const saved = (github = [], gitlab = []) => ({ github, gitlab });
const ROOT = "/srv/p";

test("clonePathInProject: the root itself, a folder inside it, or null outside it", () => {
  assert.equal(clonePathInProject("/srv/p", ROOT), "");
  assert.equal(clonePathInProject("/srv/p/", ROOT), "");
  assert.equal(clonePathInProject("/srv/p/src/r/", ROOT), "src/r");
  assert.equal(clonePathInProject("/srv/pp/r", ROOT), null, "a sibling that shares the prefix is outside");
  assert.equal(clonePathInProject("/Users/me/src/r", ROOT), null);
});

test("on this Mac a linked repository is any active saved repository with a clone", () => {
  assert.equal(hasLinkedRepoFor(saved([repo()]), null, false), true);
  assert.equal(hasLinkedRepoFor(saved([], [repo({ url: "https://gitlab.com/o/r" })]), ROOT, false), true, "gitlab counts too");
  assert.equal(hasLinkedRepoFor(saved([repo({ active: false })]), ROOT, false), false, "inactive does not count");
  assert.equal(hasLinkedRepoFor(saved([repo({ clonePath: "  " })]), ROOT, false), false, "no clone does not count");
});

test("ssh: a clone that exists only on this Mac does not link the server project", () => {
  assert.equal(hasLinkedRepoFor(saved([repo()]), ROOT, true), false, "/Users/me/src/r is not inside /srv/p");
});

test("ssh: an active clone inside the server project folder links it, the root included", () => {
  assert.equal(hasLinkedRepoFor(saved([repo({ clonePath: "", serverClonePaths: ["/srv/p/r"] })]), ROOT, true), true);
  assert.equal(hasLinkedRepoFor(saved([repo({ clonePath: "", serverClonePaths: ["/srv/p"] })]), ROOT, true), true);
  assert.equal(hasLinkedRepoFor(saved([repo({ clonePath: "", serverClonePaths: ["/srv/p/r"], active: false })]), ROOT, true), false, "inactive still does not count");
  assert.equal(hasLinkedRepoFor(saved([repo({ clonePath: "", serverClonePaths: ["/srv/p/r"] })]), null, true), false, "no server project open");
});

test("ssh: a server clone path inside the server project links it; a Mac clone alone does not", () => {
  const onServer = repo({ clonePath: "", serverClonePaths: ["/srv/p/r"] });
  assert.equal(hasLinkedRepoFor(saved([onServer]), ROOT, true), true);
  assert.equal(hasLinkedRepoFor(saved([repo({ serverClonePaths: [] })]), ROOT, true), false, "only a Mac clonePath");
  assert.equal(hasLinkedRepoFor(saved([repo({ clonePath: "", serverClonePaths: ["/srv/p/r"], active: false })]), ROOT, true), false, "inactive does not count");
  assert.equal(hasLinkedRepoFor(saved([repo({ clonePath: "", serverClonePaths: ["/srv/other/r"] })]), ROOT, true), false, "a server path outside ROOT");
});

test("local mode ignores serverClonePaths", () => {
  assert.equal(hasLinkedRepoFor(saved([repo({ clonePath: "", serverClonePaths: ["/srv/p/r"] })]), ROOT, false), false);
  assert.deepEqual(clonePathsFor(repo({ serverClonePaths: ["/srv/p/r"] }), false), ["/Users/me/src/r"]);
});

test("linkedFolderOf: the first clone of the mode that lies inside the project, else null", () => {
  const r = repo({ clonePath: "/Users/me/src/r", serverClonePaths: ["/srv/x", "/srv/p/web/", "/srv/p/api"] });
  assert.equal(linkedFolderOf(r, true, ROOT), "web");
  assert.equal(linkedFolderOf(r, false, ROOT), null, "the Mac clone is outside ROOT");
  assert.equal(linkedFolderOf(repo({ serverClonePaths: ["/srv/p"] }), true, ROOT), "");
});

test("ssh: the refusal says the repository must be cloned in the server folder", () => {
  const t = { id: "t", requiresRepo: true, requiresLocalHost: false, runner: { kind: "agent", prompt: "x" }, availability: { status: "available", reason: null }, features: [] };
  const env = { features: null, coreFeatures: null, hasRepo: false, localHost: true, mode: "ssh" };
  assert.equal(taskAvailability(t, env).reason, NO_SSH_REPO_REASON);
  assert.match(NO_SSH_REPO_REASON, /cloned.*server/);
  assert.match(taskAvailability(t, { ...env, mode: "local" }).reason, /Settings/, "local keeps its own reason");
});
