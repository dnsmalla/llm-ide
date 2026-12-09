// Which page of the Doc Gen section is showing. Doc Gen is the default; Visual keeps its own templates and commands
// but shares the section and the output-folder preference. The choice is remembered like the Graph section's page.
export type DocGenPage = "doc" | "visual";

const KEY = "llmide.docgen.page";

export function readDocGenPage(storage: Storage | undefined = globalThis.localStorage): DocGenPage {
  try {
    return storage?.getItem(KEY) === "visual" ? "visual" : "doc";
  } catch {
    return "doc";
  }
}

export function storeDocGenPage(page: DocGenPage, storage: Storage | undefined = globalThis.localStorage): void {
  try {
    storage?.setItem(KEY, page);
  } catch {
    // Storage unavailable: the in-memory choice stands for this session.
  }
}
