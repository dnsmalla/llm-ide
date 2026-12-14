import { test } from "node:test";
import assert from "node:assert/strict";
import { linkFoundRepos } from "../project-repo-link.ts";
import { defaultRepoConfig } from "../repo-config.ts";
import { projectRepoChoices } from "../../issues/repo-scope.ts";

const ROOT = "/Users/u/Desktop/LLM";
const IIS = { path: `${ROOT}/code/iis_summary`, host: "gitlab.com", repo: "grid-devs/personal/dinesh/iis_summary" };

test("an existing checkout of an unknown repository is added and linked (local)", () => {
  const c = linkFoundRepos(defaultRepoConfig(), [IIS], ROOT, false);
  assert.equal(c.saved.gitlab.length, 1);
  assert.equal(c.saved.gitlab[0]!.url, "https://gitlab.com/grid-devs/personal/dinesh/iis_summary");
  assert.equal(c.saved.gitlab[0]!.clonePath, IIS.path);
  const linked = projectRepoChoices(c, ROOT, false);
  assert.equal(linked.unlinked, false);
  assert.equal(linked.choices[0]!.slug, "grid-devs/personal/dinesh/iis_summary");
});

test("a repository cloned in another project keeps that path; this project still counts through the found list", () => {
  const other = "/Users/u/Desktop/Other/code/iis_summary";
  const base = linkFoundRepos(defaultRepoConfig(), [{ ...IIS, path: other }], "/Users/u/Desktop/Other", false);
  const again = linkFoundRepos(base, [{ ...IIS, repo: IIS.repo.toUpperCase() }], ROOT, false);
  assert.equal(again, base, "matched case-insensitively; nothing added or moved");
  assert.equal(again.saved.gitlab[0]!.clonePath, other);
  assert.equal(projectRepoChoices(again, ROOT, false).unlinked, true, "without the found list it is not linked here");
  assert.equal(projectRepoChoices(again, ROOT, false, [IIS.repo]).unlinked, false, "the found checkout links it");
  assert.equal(projectRepoChoices(again, "/Users/u/Desktop/Other", false).unlinked, false, "the other project stays linked");
});

test("ssh mode records a server clone and never the Mac's clonePath", () => {
  const c = linkFoundRepos(defaultRepoConfig(), [{ ...IIS, path: "/home/u/LLM/code/iis_summary" }], "/home/u/LLM", true);
  assert.equal(c.saved.gitlab[0]!.clonePath, "");
  assert.deepEqual(c.saved.gitlab[0]!.serverClonePaths, ["/home/u/LLM/code/iis_summary"]);
  assert.equal(projectRepoChoices(c, "/home/u/LLM", true).unlinked, false);
});

test("github.com and the saved GitLab instance are linked; other hosts are not", () => {
  const cfg = { ...defaultRepoConfig(), gitlabBaseUrl: "https://git.example.com" };
  const c = linkFoundRepos(cfg, [
    { path: `${ROOT}/a`, host: "github.com", repo: "o/a" },
    { path: `${ROOT}/b`, host: "git.example.com", repo: "g/b" },
    { path: `${ROOT}/c`, host: "bitbucket.org", repo: "o/c" },
  ], ROOT, false);
  assert.deepEqual(c.saved.github.map((r) => r.url), ["https://github.com/o/a"]);
  assert.deepEqual(c.saved.gitlab.map((r) => r.url), ["https://git.example.com/g/b"]);
});
