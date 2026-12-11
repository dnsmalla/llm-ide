// Task is one section with two pages. Auto Tasks is the default; the choice is remembered.
export type TaskPage = "autotasks" | "controller";

const KEY = "llmide.task.page";

export function readTaskPage(storage: Storage | undefined = globalThis.localStorage): TaskPage {
  try {
    return storage?.getItem(KEY) === "controller" ? "controller" : "autotasks";
  } catch {
    return "autotasks";
  }
}

export function storeTaskPage(page: TaskPage, storage: Storage | undefined = globalThis.localStorage): void {
  try {
    storage?.setItem(KEY, page);
  } catch {
    // Storage unavailable: the in-memory choice stands for this session.
  }
  // A Task section already mounted read the page once; tell it (the activity bell opens Auto Tasks this way).
  try { globalThis.dispatchEvent?.(new CustomEvent("llmide:task-page", { detail: page })); } catch { /* no DOM */ }
}
