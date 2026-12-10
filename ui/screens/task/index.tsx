// Task section entry: Auto Tasks and Controller are two pages of one section, like Work and Doc Gen.
import "./task.css";
import { Suspense, lazy, useEffect, useState } from "react";
import type { SectionProps } from "@llmide/screens/shell";
import { readTaskPage, storeTaskPage, type TaskPage } from "./page.ts";

const AutoTasksPage = lazy(() => import("../autotasks/index.tsx"));
const ControllerPage = lazy(() => import("../controller/index.tsx"));

export default function Task(props: SectionProps) {
  const [page, setPage] = useState<TaskPage>(readTaskPage);
  const choose = (next: TaskPage) => {
    setPage(next);
    storeTaskPage(next);
  };
  useEffect(() => {
    const onChange = (e: Event) => setPage((e as CustomEvent).detail === "controller" ? "controller" : "autotasks");
    globalThis.addEventListener("llmide:task-page", onChange);
    return () => globalThis.removeEventListener("llmide:task-page", onChange);
  }, []);
  return (
    <div className="tk-section" data-active={props.active}>
      <div className="tk-pagebar" role="tablist" aria-label="Task page">
        <button type="button" role="tab" id="tk-page-autotasks" aria-selected={page === "autotasks"} aria-controls="tk-page-panel" className="tk-tab" onClick={() => choose("autotasks")}>Auto Tasks</button>
        <button type="button" role="tab" id="tk-page-controller" aria-selected={page === "controller"} aria-controls="tk-page-panel" className="tk-tab" onClick={() => choose("controller")}>Controller</button>
      </div>
      <div id="tk-page-panel" role="tabpanel" aria-labelledby={page === "autotasks" ? "tk-page-autotasks" : "tk-page-controller"} className="tk-page-panel">
        <Suspense fallback={<div className="tk-page-panel" data-active={props.active}><p className="tk-loading" role="status">Loading {page === "autotasks" ? "Auto Tasks" : "Controller"}…</p></div>}>
          {page === "autotasks" ? <AutoTasksPage {...props} /> : <ControllerPage {...props} />}
        </Suspense>
      </div>
    </div>
  );
}
