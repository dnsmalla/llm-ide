import { test } from "node:test";
import assert from "node:assert/strict";
import { linkFoundRepos } from "../project-repo-link.ts";
import { defaultRepoConfig } from "../repo-config.ts";
import { projectRepoChoices } from "../../issues/repo-scope.ts";

const ROOT = "/Users/u/Desktop/LLM";
const IIS = { path: `${ROOT}/code/iis_summary`, host: "gitlab.com", repo: "grid-devs/personal/dinesh/iis_summary" };
/** The user already saved a repository under grid-devs on gitlab.com, and one under o on github.com. */
function trusted() {
  const c = defaultRepoConfig();
  const row = (url: string) => ({ id: url, displayName: "", url, clonePath: "", serverClonePaths: [], active: true });
  c.saved.gitlab = [row("https://gitlab.com/grid-devs/projects/hokuden")];
  c.saved.github = [row("https://github.com/o/known")];
  return c;
}

test("an existing checkout of an unknown repository is added and linked (local)", () => {
  const c = linkFoundRepos(trusted(), [IIS], ROOT, false);
  assert.equal(c.saved.gitlab.length, 2);
  assert.equal(c.saved.gitlab[1]!.url, "https://gitlab.com/grid-devs/personal/dinesh/iis_summary");
  assert.equal(c.saved.gitlab[1]!.clonePath, IIS.path);
  const linked = projectRepoChoices(c, ROOT, false);
  assert.equal(linked.unlinked, false);
  assert.equal(linked.choices[0]!.slug, "grid-devs/personal/dinesh/iis_summary");
});

test("a repository cloned in another project keeps that path; this project still counts through the found list", () => {
  const other = "/Users/u/Desktop/Other/code/iis_summary";
  const base = linkFoundRepos(trusted(), [{ ...IIS, path: other }], "/Users/u/Desktop/Other", false);
  const again = linkFoundRepos(base, [{ ...IIS, repo: IIS.repo.toUpperCase() }], ROOT, false);
  assert.equal(again, base, "matched case-insensitively; nothing added or moved");
  assert.equal(again.saved.gitlab[1]!.clonePath, other);
  assert.equal(projectRepoChoices(again, ROOT, false).unlinked, true, "without the found list it is not linked here");
  assert.equal(projectRepoChoices(again, ROOT, false, [IIS.repo]).unlinked, false, "the found checkout links it");
  assert.equal(projectRepoChoices(again, "/Users/u/Desktop/Other", false).unlinked, false, "the other project stays linked");
});

test("ssh mode records a server clone and never the Mac's clonePath", () => {
  const c = linkFoundRepos(trusted(), [{ ...IIS, path: "/home/u/LLM/code/iis_summary" }], "/home/u/LLM", true);
  assert.equal(c.saved.gitlab[1]!.clonePath, "");
  assert.deepEqual(c.saved.gitlab[1]!.serverClonePaths, ["/home/u/LLM/code/iis_summary"]);
  assert.equal(projectRepoChoices(c, "/home/u/LLM", true).unlinked, false);
});

test("github.com and the saved GitLab instance are linked; other hosts are not", () => {
  const cfg = { ...trusted(), gitlabBaseUrl: "https://git.example.com" };
  cfg.saved.gitlab = [...cfg.saved.gitlab, { ...cfg.saved.gitlab[0]!, id: "x", url: "https://git.example.com/g/old" }];
  const c = linkFoundRepos(cfg, [
    { path: `${ROOT}/a`, host: "github.com", repo: "o/a" },
    { path: `${ROOT}/b`, host: "git.example.com", repo: "g/b" },
    { path: `${ROOT}/c`, host: "bitbucket.org", repo: "o/c" },
  ], ROOT, false);
  assert.deepEqual(c.saved.github.map((r) => r.url), ["https://github.com/o/known", "https://github.com/o/a"]);
  assert.ok(c.saved.gitlab.some((r) => r.url === "https://git.example.com/g/b"));
});

test("an unknown repository under someone else's owner is never added", () => {
  const planted = [
    { path: `${ROOT}/code/x`, host: "github.com", repo: "attacker/repo" },
    { path: `${ROOT}/code/y`, host: "gitlab.com", repo: "other-group/proj" },
    { path: `${ROOT}/code/z`, host: "github.com", repo: "grid-devs/same-name-other-host" },
  ];
  const c = trusted();
  assert.equal(linkFoundRepos(c, planted, ROOT, false), c, "nothing added");
  assert.equal(linkFoundRepos(defaultRepoConfig(), [IIS], ROOT, false).saved.gitlab.length, 0, "no saved repository: nothing is trusted");
});

test("a saved row on another host is not matched, and dot segments are refused", () => {
  const c = { ...trusted(), gitlabBaseUrl: "https://gitlab.corp" };
  c.saved.gitlab = [{ ...c.saved.gitlab[0]!, url: "https://gitlab.corp/grid-devs/x" }];
  const out = linkFoundRepos(c, [{ path: `${ROOT}/code/x`, host: "gitlab.com", repo: "grid-devs/x" }], ROOT, false);
  assert.equal(out.saved.gitlab[0]!.clonePath, "", "the gitlab.corp row did not take the gitlab.com checkout");
  const dots = trusted();
  assert.equal(linkFoundRepos(dots, [{ path: `${ROOT}/code/e`, host: "gitlab.com", repo: "grid-devs/../evil/x" }], ROOT, false), dots);
});

test("a percent-encoded dot segment under a trusted owner is refused: a URL parser resolves it to another owner", () => {
  // grid-devs is trusted, but `%2e%2e` is not a literal `..`, so the old check let the row through; a URL parser then
  // resolves the saved URL to gitlab.com/victim/repo.
  const c = trusted();
  const out = linkFoundRepos(c, [{ path: `${ROOT}/code/x`, host: "gitlab.com", repo: "grid-devs/%2e%2e/victim/repo" }], ROOT, false);
  assert.equal(out, c, "nothing is added or linked");
});
