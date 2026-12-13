// Welcome page logic: new-project name rules, core registration after creation, and the guide text. Pure
// apart from the injected core client, so it is tested with node.
import { projectIdFor } from "../docgen/docs-api";
import { safeText } from "../shell/safe-text";
import type { ProjectInfo } from "../shell/host";
import { addSavedRepo, cloneFolderName, setActiveRepo, updateSavedRepo, validateRepoUrl, type RepoConfig, type RepoProvider } from "../settings/repo-config";
import { repoKeyOf } from "../../kit/src/repo.ts";

export const NAME_MAX = 80;
/** Language written into a new project's files (the Mac seeds it from the user's preference; the desktop has none yet). */
export const DEFAULT_LANGUAGE = "en";

// The host validates again and is the authority; this gives the user the reason before the folder dialog opens.
const BAD_CHARS = /[/\\:*?"<>|\u0000-\u001f\u007f-\u009f؜​-‏‪-‮⁠-⁤⁦-⁩﻿]/;
const RESERVED = new Set(["con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9"]);

export type NameCheck = { ok: true; name: string } | { ok: false; error: string };

export function validateProjectName(raw: string): NameCheck {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name) return { ok: false, error: "Enter a project name." };
  if (Array.from(name).length > NAME_MAX) return { ok: false, error: `Use at most ${NAME_MAX} characters.` };
  if (name.startsWith(".")) return { ok: false, error: "The name cannot start with a dot." };
  if (name.endsWith(".")) return { ok: false, error: "The name cannot end with a dot." };
  if (BAD_CHARS.test(name)) return { ok: false, error: "The name cannot contain / \\ : * ? \" < > | or control characters." };
  if (RESERVED.has(name.split(".")[0]!.toLowerCase())) return { ok: false, error: "That name is reserved by the operating system." };
  return { ok: true, name };
}

/**
 * The project a repository starts: named after its last path segment (`owner/repo` → `repo`), checked like a typed name.
 * The provider is required so a GitLab URL picked as GitHub (or the reverse) is refused here, before the folder dialog.
 */
export function repoProjectName(url: string, provider: RepoProvider): NameCheck {
  const bad = validateRepoUrl(url, provider);
  if (bad) return { ok: false, error: bad };
  const folder = cloneFolderName({ url, displayName: "" });
  return folder ? validateProjectName(folder.replace(/\.git$/i, "")) : { ok: false, error: "Use https://host/owner/repo or owner/repo." };
}

/** Records a repository cloned at the start as the provider's active saved repository (an existing row for the same URL is reused). */
export function rememberClonedRepo(c: RepoConfig, provider: RepoProvider, url: string, clonePath: string): RepoConfig {
  const key = repoKeyOf(provider, url);
  let next = c;
  let row = next.saved[provider].find((r) => key !== null && repoKeyOf(provider, r.url) === key);
  if (!row) {
    next = addSavedRepo(next, provider);
    row = next.saved[provider].at(-1);
    // The list is full (addSavedRepo refused): the clone still worked, it is just not listed.
    if (!row || next === c) return c;
  }
  next = updateSavedRepo(next, provider, row.id, { url: url.trim(), clonePath });
  return setActiveRepo(next, provider, row.id);
}

/**
 * The recent entries whose folder is gone (moved or deleted; not an unmounted volume or an unreadable folder), last stored first: forgetting them in
 * this order keeps every other entry's stored index valid, so one pass removes them all.
 */
export function missingRecents<T extends { status: string; storedIndex: number }>(entries: readonly T[]): T[] {
  return entries.filter((e) => e.status === "missing").sort((a, b) => b.storedIndex - a.storedIndex);
}

export interface RegisterDeps {
  core: { request<T = unknown>(path: string, opts?: { method?: string; body?: unknown; signal?: AbortSignal }): Promise<T> };
  idFor?: (root: string) => Promise<string>;
}

/** Where the install can be run again (Settings → Workspace has the button; reopening the project does not retry). */
export const SKILLS_RETRY_HINT = "To try again, open Settings, go to the project folders, and press Install agent skills.";

const reason = (e: unknown) => safeText(e instanceof Error ? e.message : String(e), 160) || "unknown error";

/**
 * Registers a project root with the core under the id Doc Gen derives from it. Throws when the core refuses. Opening an
 * existing folder uses this alone: unlike a new project it installs no agent skills into the folder.
 */
export async function registerProject(root: string, deps: RegisterDeps): Promise<void> {
  const id = await (deps.idFor ?? projectIdFor)(root);
  await deps.core.request("/kb/projects/register", { method: "POST", body: { id, root } });
}

/**
 * After the host created the project: register it with the core (the same id Doc Gen derives from the root, so
 * both agree) and install the agent skills kit. Both are best effort, like the Mac app: failures become warnings,
 * never errors, because the project itself is already usable.
 */
export async function registerNewProject(project: ProjectInfo, deps: RegisterDeps): Promise<string[]> {
  const warnings: string[] = [];
  try {
    await registerProject(project.root, deps);
  } catch (e) {
    warnings.push(`It could not be registered with the core yet (${reason(e)}). Doc Gen registers it when you open it.`);
  }
  try {
    const res = await deps.core.request<{ ok?: boolean } | null>("/kb/project/install-skills", { method: "POST", body: { path: project.root, language: DEFAULT_LANGUAGE } });
    if (res && res.ok === false) warnings.push(`The agent skills were not installed (the core declined). The project works without them. ${SKILLS_RETRY_HINT}`);
  } catch (e) {
    warnings.push(`The agent skills were not installed (${reason(e)}). The project works without them. ${SKILLS_RETRY_HINT}`);
  }
  return warnings;
}


export const PROJECT_EXPLAINER =
  "A project is a folder. system/ holds the data LLM-IDE manages and llm-doc/ holds the notes it writes for you, next to your own source, code and data. Choose a new folder to start, an existing project to resume, or a cloned code repo: LLM-IDE adds what it needs without overwriting your files.";
