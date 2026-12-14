// Test-only entry: the checkout sync, the project store it reads the open project from, and the saved repository list,
// in one bundle so a test drives the same store the sync reads.
export { syncProjectRepos } from "../project-repo-link.ts";
export { defaultRepoConfig, readRepoConfig, writeRepoConfig } from "../repo-config.ts";
export { projectStore } from "../../shell/project-store.ts";
export { setHostBridge } from "../../shell/host.ts";
