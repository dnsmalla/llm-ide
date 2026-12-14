// The checkout sync must not link another project's checkouts when the project switches while the host answers.
// Bundled through the shell's loader, because the store imports extensionless modules node cannot resolve.
import { test } from "node:test";
import assert from "node:assert/strict";
import { load } from "../../shell/tests/helpers.mjs";

const { syncProjectRepos, projectStore, setHostBridge, defaultRepoConfig, readRepoConfig, writeRepoConfig } = await load("../settings/tests/project-repo-sync-entry.ts");

const ROOT = "/Users/u/Desktop/LLM";
const OTHER = "/Users/u/Desktop/Other";
const IIS = { path: `${ROOT}/code/iis_summary`, host: "gitlab.com", repo: "grid-devs/personal/dinesh/iis_summary" };

/** Stubs localStorage (the saved repository list lives there) for one test; returns the restore function. */
function stubStorage() {
  const stored = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    value: { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => void stored.set(k, v), removeItem: (k) => void stored.delete(k) },
    configurable: true,
  });
  return () => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  };
}

/** A saved gitlab repository under grid-devs, so the owner is trusted and the found checkout would be added. */
function seedTrustedOwner() {
  const cfg = defaultRepoConfig();
  cfg.saved.gitlab = [{ id: "h", displayName: "", url: "https://gitlab.com/grid-devs/projects/hokuden", clonePath: "", serverClonePaths: [], active: true }];
  writeRepoConfig(cfg);
}

/** Answers `project_active` with `answer.root`; `onRepos` runs when the checkout list is requested. */
function hostFor(answer, onRepos) {
  return {
    async invoke(command) {
      if (command === "project_active") return { name: "p", root: answer.root };
      if (command === "project_recent" || command === "project_recent_all") return [];
      if (command === "git_project_repos") return onRepos();
      throw Object.assign(new Error(`unexpected ${command}`), { code: "unexpected" });
    },
  };
}

test("the open project keeps its checkouts: found, and linked into the saved list", async () => {
  const restore = stubStorage();
  try {
    seedTrustedOwner();
    const answer = { root: ROOT };
    setHostBridge(hostFor(answer, async () => [IIS]));
    await projectStore.refresh();
    assert.equal(projectStore.getSnapshot().project?.root, ROOT);
    assert.deepEqual((await syncProjectRepos(ROOT)).map((r) => r.repo), [IIS.repo]);
    assert.equal(readRepoConfig().saved.gitlab.length, 2);
  } finally {
    setHostBridge(null);
    restore();
  }
});

test("a switch while the host answers: the other project's checkouts are neither returned nor saved here", async () => {
  const restore = stubStorage();
  try {
    seedTrustedOwner();
    const answer = { root: ROOT };
    setHostBridge(hostFor(answer, async () => {
      answer.root = OTHER; // the user switches project while the host reads its checkouts
      await projectStore.refresh();
      return [IIS];
    }));
    await projectStore.refresh();
    assert.deepEqual(await syncProjectRepos(ROOT), []);
    assert.equal(readRepoConfig().saved.gitlab.length, 1, "nothing was added under the first project");
  } finally {
    setHostBridge(null);
    restore();
  }
});
