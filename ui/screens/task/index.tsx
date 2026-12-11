// Task section entry: Auto Tasks and Controller are two pages of one section, like Work and Doc Gen.
import "./task.css";
import { Suspense, lazy, useEffect, useRef, useState, useSyncExternalStore, type ComponentType } from "react";
import type { SectionProps } from "@llmide/screens/shell";
import { controllerBusy, subscribeControllerBusy } from "../shell/controller-busy.ts";
import { readTaskPage, storeTaskPage, type TaskPage } from "./page.ts";

const AutoTasksPage = lazy(() => import("../autotasks/index.tsx"));
const ControllerPage = lazy(() => import("../controller/index.tsx"));

const PAGES: { id: TaskPage; label: string; Page: ComponentType<SectionProps> }[] = [
  { id: "autotasks", label: "Auto Tasks", Page: AutoTasksPage },
  { id: "controller", label: "Controller", Page: ControllerPage },
];

export default function Task(props: SectionProps) {
  const [page, setPage] = useState<TaskPage>(readTaskPage);
  // A page stays mounted once opened (hidden like an inactive shell section), so switching tabs keeps
  // the Controller's typed goal and limits; a page never opened is never loaded.
  const opened = useRef(new Set<TaskPage>());
  opened.current.add(page);
  // A controller run locks the app but leaves this section usable: only the Auto Tasks page is view-only then.
  const locked = useSyncExternalStore(subscribeControllerBusy, controllerBusy, controllerBusy);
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
        {PAGES.map(({ id, label }) => (
          <button key={id} type="button" role="tab" id={`tk-page-${id}`} aria-selected={page === id} aria-controls={`tk-panel-${id}`} className="tk-tab" onClick={() => choose(id)}>{label}</button>
        ))}
      </div>
      {PAGES.filter(({ id }) => opened.current.has(id)).map(({ id, label, Page }) => {
        const shown = page === id;
        return (
          <div key={id} id={`tk-panel-${id}`} role="tabpanel" aria-labelledby={`tk-page-${id}`} className="tk-page-panel" hidden={!shown} inert={!shown || (locked && id === "autotasks")}>
            <Suspense fallback={<p className="tk-loading" role="status">Loading {label}…</p>}>
              <Page {...props} active={props.active && shown} />
            </Suspense>
          </div>
        );
      })}
    </div>
  );
}
