// The top toolbar (Mac `AppShell.shellToolbar`): Home, the section buttons in the Mac's order with icon and label, a
// More menu when the window is too narrow, and the account menu on the right. On macOS the host window has an
// overlay title bar, so the traffic lights sit on this row (left inset) and the empty parts of the row drag the window.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Icon, type IconName } from "@llmide/ui-kit";
import { MenuButton, type MenuItem } from "./MenuButton";
import { estimateWidth, partitionToolbar, readHiddenToolbar, rovingStop, samePartition, taskMenuSections, toolbarKeyTarget, toolbarSections, type Partition } from "./toolbar-model";
import type { NavMode, SectionDef, SectionId } from "./sections";
import { useFeatures } from "./use-shell";

const ICONS: Partial<Record<SectionId, IconName>> = {
  explorer: "folder",
  graph: "network",
  autotasks: "refresh-cw",
  conflicts: "triangle-alert",
  work: "list-checks",
  loop: "repeat",
  docgen: "wand-sparkles",
  library: "library",
};

const MORE_ID = "__more";
const TASK_ID = "__task";
const GAP = 2;

export interface ToolbarProps {
  active: SectionId;
  onSelect: (id: SectionId) => void;
  /** Connected to a hub: local-only sections are not offered (they cannot be opened there). */
  mode?: NavMode;
}

const ToolButton = memo(function ToolButton({ def, active, stop, onSelect, onFocus, setRef }: { def: SectionDef; active: boolean; stop: boolean; onSelect: (id: SectionId) => void; onFocus: (id: string) => void; setRef: (id: string, el: HTMLElement | null) => void }) {
  const icon = ICONS[def.id];
  return (
    <button
      type="button"
      ref={(el) => setRef(def.id, el)}
      className="sh-tool"
      data-tb-id={def.id}
      data-tb-focus={def.enabled ? "" : undefined}
      aria-current={active ? "page" : undefined}
      aria-disabled={def.enabled ? undefined : true}
      title={def.note ? `${def.label}: ${def.note}` : def.shortcut ? `${def.label} (Ctrl/Cmd+${def.shortcut})` : def.label}
      tabIndex={def.enabled && stop ? 0 : -1}
      onFocus={() => def.enabled && onFocus(def.id)}
      onClick={() => def.enabled && onSelect(def.id)}
    >
      {icon && <Icon name={icon} size={14} />}
      <span className="sh-tool-label">{def.label}</span>
      {!def.enabled && <span className="sh-tool-soon">Soon</span>}
    </button>
  );
});

const TaskButton = memo(function TaskButton({ items, active, stop, onSelect, onFocus, setRef }: { items: SectionDef[]; active: boolean; stop: boolean; onSelect: (id: SectionId) => void; onFocus: (id: string) => void; setRef: (id: string, el: HTMLElement | null) => void }) {
  const menuItems: MenuItem[] = items.map((d) => ({ id: d.id, label: d.label, title: d.note ? `${d.label}: ${d.note}` : d.label, onSelect: () => onSelect(d.id) }));
  return (
    <MenuButton
      ariaLabel="Task"
      className="sh-tool"
      items={menuItems}
      buttonRef={(el) => setRef(TASK_ID, el)}
      buttonProps={{ "data-tb-id": TASK_ID, "data-tb-focus": "", "aria-current": active ? "page" : undefined, title: "Task: Auto Tasks and Controller", tabIndex: stop ? 0 : -1, onFocus: () => onFocus(TASK_ID) }}
    >
      <Icon name="list-checks" size={14} />
      <span className="sh-tool-label">Task</span>
    </MenuButton>
  );
});

export const SectionToolbar = memo(function SectionToolbar({ active, onSelect, mode = "local" }: ToolbarProps) {
  const features = useFeatures();
  const [hiddenIds, setHiddenIds] = useState(() => readHiddenToolbar());
  useEffect(() => {
    const refresh = () => setHiddenIds(readHiddenToolbar());
    window.addEventListener("llmide-toolbar", refresh);
    return () => window.removeEventListener("llmide-toolbar", refresh);
  }, []);
  const taskItems = useMemo(() => taskMenuSections(features.usable, hiddenIds, mode), [features.usable, hiddenIds, mode]);
  const defs = useMemo(() => {
    const flat = toolbarSections(features.usable, hiddenIds, mode);
    if (!taskItems.length) return flat;
    const taskDef: SectionDef = { id: TASK_ID as SectionId, label: "Task", enabled: true };
    const at = flat.findIndex((d) => d.id === "graph");
    const out = [...flat];
    out.splice(at >= 0 ? at + 1 : Math.min(2, out.length), 0, taskDef);
    return out;
  }, [features.usable, hiddenIds, mode, taskItems]);
  const bar = useRef<HTMLDivElement>(null);
  const els = useRef(new Map<string, HTMLElement>());
  const widths = useRef(new Map<string, number>());
  const moreWidth = useRef(84);
  const [part, setPart] = useState<Partition>({ visible: defs.map((_, i) => i), overflow: [] });
  const [focusId, setFocusId] = useState<string | null>(null);

  const setRef = useCallback((id: string, el: HTMLElement | null) => {
    if (el) els.current.set(id, el);
    else els.current.delete(id);
  }, []);

  // Measure what is rendered, remember widths of what is not, and re-partition on every size change.
  const layout = useCallback(() => {
    const el = bar.current;
    if (!el) return;
    for (const [id, node] of els.current) {
      const w = node.offsetWidth;
      if (id === MORE_ID) {
        if (w > 0) moreWidth.current = w;
      } else if (w > 0) widths.current.set(id, w);
    }
    const ws = defs.map((d) => widths.current.get(d.id) ?? estimateWidth(d.label));
    const next = partitionToolbar(ws, el.clientWidth, moreWidth.current, GAP, defs.findIndex((d) => d.id === active));
    setPart((cur) => (samePartition(cur, next) && cur.visible.length === next.visible.length ? cur : next));
  }, [defs, active]);

  useLayoutEffect(() => {
    layout();
    const el = bar.current;
    if (!el || typeof ResizeObserver === "undefined") return undefined;
    const ro = new ResizeObserver(() => layout());
    ro.observe(el);
    return () => ro.disconnect();
  }, [layout]);

  const shown = part.visible.map((i) => defs[i]!).filter(Boolean);
  const hidden = part.overflow.map((i) => defs[i]!).filter(Boolean);
  const taskActive = taskItems.some((d) => d.id === active);
  const focusable = [...shown.filter((d) => d.enabled).map((d) => d.id), ...(hidden.length ? [MORE_ID] : [])];
  const stop = rovingStop(focusable, focusId ?? (taskActive ? TASK_ID : active));

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const nodes = [...(bar.current?.querySelectorAll<HTMLElement>("[data-tb-focus]") ?? [])];
    const i = nodes.indexOf(document.activeElement as HTMLElement);
    if (i < 0) return;
    const t = toolbarKeyTarget(e.key, i, nodes.length);
    if (t === null) return;
    e.preventDefault();
    nodes[t]?.focus();
  };

  const moreItems: MenuItem[] = hidden.flatMap((d): MenuItem[] => {
    if (d.id === (TASK_ID as SectionId)) {
      return taskItems.map((it) => ({ id: it.id, label: it.label, title: it.note ? `${it.label}: ${it.note}` : it.label, disabled: !it.enabled, onSelect: () => onSelect(it.id) }));
    }
    return [{ id: d.id, label: d.enabled ? d.label : `${d.label} (Soon)`, title: d.note ? `${d.label}: ${d.note}` : d.label, disabled: !d.enabled, onSelect: () => onSelect(d.id) }];
  });

  return (
    <div ref={bar} className="sh-toolbar" role="toolbar" aria-label="Sections" aria-orientation="horizontal" data-tauri-drag-region onKeyDown={onKeyDown}>
      {shown.map((d) => d.id === (TASK_ID as SectionId)
        ? <TaskButton key={d.id} items={taskItems} active={taskActive} stop={stop === d.id} onSelect={onSelect} onFocus={setFocusId} setRef={setRef} />
        : <ToolButton key={d.id} def={d} active={active === d.id} stop={stop === d.id} onSelect={onSelect} onFocus={setFocusId} setRef={setRef} />)}
      {hidden.length > 0 && (
        <MenuButton ariaLabel={`More sections (${hidden.length})`} className="sh-tool sh-tool-more" items={moreItems} end buttonRef={(el) => setRef(MORE_ID, el)} buttonProps={{ "data-tb-focus": "", tabIndex: stop === MORE_ID ? 0 : -1, onFocus: () => setFocusId(MORE_ID) }}>
          <Icon name="ellipsis" size={14} />
          <span className="sh-tool-label">More</span>
        </MenuButton>
      )}
    </div>
  );
});

