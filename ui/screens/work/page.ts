// The Work section's page choice: Issues or Gantt. Issues is the default; the choice is remembered.
export type WorkPage = "issues" | "gantt";

const KEY = "llmide.work.page";

export function readWorkPage(storage: Storage | undefined = globalThis.localStorage): WorkPage {
  try {
    return storage?.getItem(KEY) === "gantt" ? "gantt" : "issues";
  } catch {
    return "issues";
  }
}

export function storeWorkPage(page: WorkPage, storage: Storage | undefined = globalThis.localStorage): void {
  try {
    storage?.setItem(KEY, page);
  } catch {
    // Storage unavailable: the in-memory choice stands for this session.
  }
}
