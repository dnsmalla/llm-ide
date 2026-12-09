// Doc Gen section entry: Doc Gen and Visual are two pages of one section, like Graph's System and Code graph.
// Only the selected page is mounted; each surface keeps its own store, templates and commands.
import type { SectionProps } from "@llmide/screens/shell";
import { useEffect, useState } from "react";
import { GenerationSection } from "./section";
import { readDocGenPage, storeDocGenPage, type DocGenPage } from "./page.ts";

export { DocGenScreen, type DocGenScreenProps } from "./DocGenScreen";
export { DocGenStore } from "./store.ts";

export default function DocGen(props: SectionProps) {
  const [page, setPage] = useState(readDocGenPage);
  const choose = (next: DocGenPage) => {
    setPage(next);
    storeDocGenPage(next);
  };
  useEffect(() => {
    const onChange = (e: Event) => setPage((e as CustomEvent).detail === "visual" ? "visual" : "doc");
    globalThis.addEventListener("llmide:docgen-page", onChange);
    return () => globalThis.removeEventListener("llmide:docgen-page", onChange);
  }, []);
  return (
    <div className="dg-section" data-active={props.active}>
      <div className="dg-pagebar" role="tablist" aria-label="Doc Gen page">
        <button type="button" role="tab" id="dg-page-doc" aria-selected={page === "doc"} aria-controls="dg-page-panel" className="dg-page-tab" onClick={() => choose("doc")}>Doc Gen</button>
        <button type="button" role="tab" id="dg-page-visual" aria-selected={page === "visual"} aria-controls="dg-page-panel" className="dg-page-tab" onClick={() => choose("visual")}>Visual</button>
      </div>
      <div id="dg-page-panel" role="tabpanel" aria-labelledby={page === "doc" ? "dg-page-doc" : "dg-page-visual"} className="dg-page-panel">
        {page === "doc" ? <GenerationSection {...props} surface="doc" /> : <GenerationSection {...props} surface="visual" />}
      </div>
    </div>
  );
}
