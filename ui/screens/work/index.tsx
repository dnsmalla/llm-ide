// Work section entry: Issues and Gantt are two pages of one section, like Graph's System and Code graph.
// Only the selected page is mounted; each screen keeps its own core-backed data.
import "./work.css";
import { Suspense, lazy, useEffect, useState } from "react";
import type { SectionProps } from "@llmide/screens/shell";
import { readWorkPage, storeWorkPage, type WorkPage } from "./page.ts";

const IssuesPage = lazy(() => import("../issues/index.tsx"));
const GanttPage = lazy(() => import("../gantt/index.tsx"));

export default function Work(props: SectionProps) {
  const [page, setPage] = useState(readWorkPage);
  const choose = (next: WorkPage) => {
    setPage(next);
    storeWorkPage(next);
  };
  useEffect(() => {
    const onChange = (e: Event) => setPage((e as CustomEvent).detail === "gantt" ? "gantt" : "issues");
    globalThis.addEventListener("llmide:work-page", onChange);
    return () => globalThis.removeEventListener("llmide:work-page", onChange);
  }, []);
  return (
    <div className="wk-section" data-active={props.active}>
      <div className="wk-pagebar" role="tablist" aria-label="Work page">
        <button type="button" role="tab" id="wk-page-issues" aria-selected={page === "issues"} aria-controls="wk-page-panel" className="wk-tab" onClick={() => choose("issues")}>Issues</button>
        <button type="button" role="tab" id="wk-page-gantt" aria-selected={page === "gantt"} aria-controls="wk-page-panel" className="wk-tab" onClick={() => choose("gantt")}>Gantt</button>
      </div>
      <div id="wk-page-panel" role="tabpanel" aria-labelledby={page === "issues" ? "wk-page-issues" : "wk-page-gantt"} className="wk-page-panel">
        <Suspense fallback={<div className="wk-root" data-active={props.active}><p className="wk-muted" role="status">Loading {page === "issues" ? "Issues" : "Gantt"}…</p></div>}>
          {page === "issues" ? <IssuesPage {...props} /> : <GanttPage {...props} />}
        </Suspense>
      </div>
    </div>
  );
}
