// Monaco setup: workers come from Vite (`?worker`), so nothing is fetched from a CDN
// and the CSP needs no script-src change. Imported first by anything that uses Monaco.
// The package's main entry: its editor and TypeScript registrations share one service set.
// (The editor.api + contribution subpaths did not wire the TypeScript mode in this build.)
import * as monaco from "monaco-editor";

// Same module instance as the index's TypeScript contribution (one file, one registration).
export { getTypeScriptWorker } from "monaco-editor/language/typescript/monaco.contribution.js";
import EditorWorker from "monaco-editor/editor/editor.worker.js?worker";
import TsWorker from "monaco-editor/language/typescript/ts.worker.js?worker";

type MonacoGlobal = { MonacoEnvironment?: { getWorker(id: string, label: string): Worker } };

(self as unknown as MonacoGlobal).MonacoEnvironment = {
  getWorker(_id, label) {
    return label === "typescript" || label === "javascript" ? new TsWorker() : new EditorWorker();
  },
};

export { monaco };
