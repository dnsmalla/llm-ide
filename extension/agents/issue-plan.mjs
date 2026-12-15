// Plan Director -> Issue Plan. Pure and deterministic: it never calls a model or an issue provider. The Loop's issue
// generation path uses this contract to decide which plan tasks are real work, which are already done or not yet
// accepted, and how the remaining tasks group into issue-sized parent/child work items.
//
// Plan Director is already the authority for hierarchy and done-ness: areas (`A<n>`), file plans (`A<n>.F<m>`), and
// function tasks (`A<n>.F<m>.<k>`) with `[ ]`/`[x]` checkboxes and a `Done when:` acceptance claim. An issue is not
// one function task; the issue unit is the accepted area/file group. A proposed area is intentionally excluded until a
// human accepts it. A task without a `Done when:` cannot become a publishable issue.

export const ISSUE_PLAN_VERSION = 1;
export const MAX_ISSUE_CHILDREN = 20;
export const MAX_SINGLE_FILE_TASKS = 8;

const AREA_RE = /^###\s+(A\d+)\s+(.+?)(?:\s+\(([^)]*)\))?\s*$/;
const FILE_RE = /^####\s+(A\d+\.F\d+)\s+(.+?)\s*$/;
const TASK_RE = /^-\s+\[([ xX])\]\s+(A\d+\.F\d+\.\d+)\s+(.+?)\s*$/;
const DONE_WHEN_RE = /\s*Done when:\s*(.+?)\s*$/i;

/** One parsed function task. `doneWhen` is null when the plan did not state an observable check. */
function parseTask(line, area, file) {
  const m = TASK_RE.exec(line);
  if (!m) return null;
  let rest = m[3];
  const doneMatch = DONE_WHEN_RE.exec(rest);
  const doneWhen = doneMatch ? doneMatch[1].trim() : null;
  if (doneMatch) rest = rest.slice(0, doneMatch.index).trim();
  // "`login()` — add validation" (the usual Plan Director shape), else keep the raw change text.
  const fn = /^`([^`]+)`\s*—\s*/.exec(rest);
  const fnName = fn ? fn[1] : null;
  const change = (fn ? rest.slice(fn[0].length) : rest).replace(/[.。]\s*$/, "").trim();
  return { id: m[2], areaId: area.id, fileId: file.id, file: file.path, fn: fnName, change, doneWhen, done: m[1].toLowerCase() === "x" };
}

/** Parse the Plan Director master plan. It is tolerant of frontmatter, goals and other prose between sections. */
export function parsePlanDirector(text, { fallbackAreaId = null, fallbackName = null, ignoreH2 = false } = {}) {
  const areas = [];
  let area = fallbackAreaId ? { id: fallbackAreaId, name: fallbackName ?? fallbackAreaId, status: "", proposed: false, files: [], tasks: [] } : null;
  let file = null;
  if (area) areas.push(area);
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const am = AREA_RE.exec(raw);
    if (am) {
      const meta = am[3] ?? "";
      const statusText = /\bstatus:\s*([^·)]+)/i.exec(meta)?.[1]?.trim() ?? "";
      area = { id: am[1], name: am[2].trim(), status: statusText, proposed: /\bproposed\b/i.test(statusText), files: [], tasks: [] };
      areas.push(area); file = null; continue;
    }
    if (!area) continue;
    const fm = FILE_RE.exec(raw);
    if (fm) {
      file = { id: fm[1], path: fm[2].trim(), areaId: area.id };
      area.files.push(file); continue;
    }
    if (!ignoreH2 && raw.startsWith("## ")) { area = null; file = null; continue; }
    const t = parseTask(raw, area, file ?? { id: `${area.id}.F1`, path: "(unspecified)", areaId: area.id });
    if (t) { area.tasks.push(t); if (!file) { const f = area.files.find((x) => x.id === t.fileId); if (!f) area.files.push({ id: t.fileId, path: t.file, areaId: area.id }); } }
  }
  return areas;
}

function bodyFor({ source, area, file, tasks, parent, children, kind }) {
  const lines = [];
  if (kind === "parent") {
    lines.push(`# ${area.name}`, "", `Plan area **${area.id}** from [Plan Director](${source}).`, "", "## Children", ...children.map((c) => `- ${c.id} — ${c.title}`));
  } else {
    lines.push(`# ${file.path}`, "", `Plan area **${area.id}** · file plan **${file.id}** from [Plan Director](${source}).`, "");
    if (parent) lines.push(`Parent: ${parent.title}`, "");
    lines.push("## Outcome", `Complete the accepted tasks for \`${file.path}\` in area **${area.name}**.`, "");
  }
  lines.push("## Acceptance criteria");
  for (const t of tasks) lines.push(`- [ ] \`${t.id}\`${t.fn ? ` \`${t.fn}\`` : ""} — ${t.change}. Done when: ${t.doneWhen}`);
  lines.push("", "## Evidence", ...tasks.map((t) => `- \`${t.id}\` — \`${t.file}\`${t.fn ? ` · \`${t.fn}()\`` : ""}`));
  lines.push("", "## Source", `Plan task IDs: ${tasks.map((t) => t.id).join(", ")}.`);
  return lines.join("\n");
}

/** Read an area detail file (Plan Director can move a large area's file/task breakdown beside the master plan). */
function areaIdFromPath(filePath) {
  const base = String(filePath ?? "").split(/[\\/]/).pop() ?? "";
  return /^A\d+/.exec(base)?.[0] ?? null;
}

/** Merge master areas with their `areas/*.md` detail documents; master status/proposed remains authoritative. */
function mergedAreas(planText, areaTexts) {
  const byId = new Map();
  const add = (area) => {
    const existing = byId.get(area.id);
    if (!existing) { byId.set(area.id, area); return; }
    for (const f of area.files) if (!existing.files.some((x) => x.id === f.id)) existing.files.push(f);
    for (const t of area.tasks) if (!existing.tasks.some((x) => x.id === t.id)) existing.tasks.push(t);
  };
  const master = parsePlanDirector(planText);
  for (const area of master) add(area);
  const known = new Set(master.map((a) => a.id));
  for (const doc of Array.isArray(areaTexts) ? areaTexts : []) {
    const text = typeof doc === "string" ? doc : doc?.text;
    if (typeof text !== "string") continue;
    const fallbackAreaId = areaIdFromPath(doc?.path);
    // An area detail file may have its own ## section headings; they do not end the area the master plan owns.
    for (const area of parsePlanDirector(text, { fallbackAreaId, fallbackName: fallbackAreaId, ignoreH2: true })) {
      // The master plan is the authority for which areas exist: an orphaned detail file must not file issues.
      if (!known.has(area.id)) continue;
      add(area);
    }
  }
  return [...byId.values()];
}

/**
 * Build the deterministic issue plan. The plan contains issue-sized groups, not one group per function task:
 * - one accepted area with one file -> one childless issue;
 * - an accepted area spanning several files -> a parent area issue and one child per file;
 * - completed tasks and proposed areas stay in `skipped`, with their reason.
 * `provider`, `repo`, `planPath` are carried through for the later publish step and are not contacted here.
 */
export function buildIssuePlan({ planText, areaTexts = [], planPath = "llm-doc/loop/plan/PLAN.md", provider = "github", repo = "", now = new Date().toISOString() } = {}) {
  const areas = mergedAreas(planText, areaTexts);
  const groups = [];
  const skipped = [];
  const sourceTasks = [];
  for (const area of areas) {
    if (area.proposed) {
      skipped.push({ kind: "area", id: area.id, title: area.name, reason: "status: proposed — accept this area before creating issues" });
      for (const t of area.tasks) sourceTasks.push({ id: t.id, state: "skipped", reason: "area is proposed" });
      continue;
    }
    for (const t of area.tasks) sourceTasks.push({ id: t.id, state: t.done ? "done" : "open", ...(t.done ? { reason: "completed" } : {}) });
    const open = area.tasks.filter((t) => !t.done);
    if (open.length === 0) {
      skipped.push({ kind: "area", id: area.id, title: area.name, reason: "no open tasks" });
      continue;
    }
    const byFile = new Map();
    for (const t of open) {
      const f = byFile.get(t.fileId) ?? { id: t.fileId, path: t.file, tasks: [] };
      f.tasks.push(t); byFile.set(t.fileId, f);
    }
    const children = [];
    if (byFile.size > 1) {
      const parentId = `issue:${area.id}`;
      const childGroups = [...byFile.values()].map((f) => {
        const bad = f.tasks.some((t) => !t.doneWhen);
        const g = {
          id: `issue:${f.id}`, parent: parentId, children: [], kind: "child", areaId: area.id, areaName: area.name,
          fileId: f.id, file: f.path, title: `${f.path} — ${area.name}`, decision: bad ? "needs-decision" : "create",
          reason: bad ? "one or more tasks have no Done when: check" : "",
          tasks: f.tasks.map((t) => ({ id: t.id, fn: t.fn, change: t.change, doneWhen: t.doneWhen, file: t.file })), provider, repo, planPath, dedupeKey: `${provider}:${repo}:${area.id}:${f.id}`,
        };
        g.body = bodyFor({ source: planPath, area, file: { id: f.id, path: f.path }, tasks: g.tasks, parent: { title: `${area.id} ${area.name}` }, children: [], kind: "child" });
        return g;
      });
      const bad = childGroups.some((g) => g.decision !== "create");
      const parent = {
        id: parentId, parent: null, children: childGroups.map((g) => g.id), kind: "parent", areaId: area.id, areaName: area.name,
        fileId: null, file: null, title: `${area.id} ${area.name}`, decision: bad ? "needs-decision" : "create", reason: bad ? "a child needs a decision" : "",
        tasks: [], provider, repo, planPath, dedupeKey: `${provider}:${repo}:${area.id}`,
      };
      parent.body = bodyFor({ source: planPath, area, file: null, tasks: [], parent: null, children: childGroups, kind: "parent" });
      groups.push(parent, ...childGroups); children.push(...childGroups);
    } else {
      const f = [...byFile.values()][0];
      // A single file with many function tasks is itself a large task. Split it into function children (chunking a
      // function that is still too large), while keeping the provider child limit. A small file stays one issue.
      const byFn = new Map();
      for (const t of f.tasks) {
        const key = t.fn || "(no function)";
        const list = byFn.get(key) ?? [];
        list.push(t); byFn.set(key, list);
      }
      const functionChildren = [];
      if (f.tasks.length > MAX_SINGLE_FILE_TASKS) {
        for (const [fn, tasks] of byFn) {
          for (let i = 0; i < tasks.length; i += MAX_SINGLE_FILE_TASKS) {
            functionChildren.push({ fn, tasks: tasks.slice(i, i + MAX_SINGLE_FILE_TASKS), part: Math.floor(i / MAX_SINGLE_FILE_TASKS) + 1 });
          }
        }
      }
      if (functionChildren.length > 1 && functionChildren.length <= MAX_ISSUE_CHILDREN) {
        const parentId = `issue:${area.id}`;
        const childGroups = functionChildren.map(({ fn, tasks, part }) => {
          const id = `issue:${f.id}.fn.${encodeURIComponent(fn)}.${part}`;
          const bad = tasks.some((t) => !t.doneWhen);
          const g = {
            id, parent: parentId, children: [], kind: "child", areaId: area.id, areaName: area.name,
            fileId: f.id, file: f.path, title: `${f.path} — ${fn}${part > 1 ? ` (part ${part})` : ""}`, decision: bad ? "needs-decision" : "create",
            reason: bad ? "one or more tasks have no Done when: check" : "",
            tasks: tasks.map((t) => ({ id: t.id, fn: t.fn, change: t.change, doneWhen: t.doneWhen, file: t.file })), provider, repo, planPath, dedupeKey: `${provider}:${repo}:${area.id}:${f.id}:${fn}:${part}`,
          };
          g.body = bodyFor({ source: planPath, area, file: { id: f.id, path: f.path }, tasks: g.tasks, parent: { title: `${area.id} ${area.name}` }, children: [], kind: "child" });
          return g;
        });
        const bad = childGroups.some((g) => g.decision !== "create");
        const parent = {
          id: parentId, parent: null, children: childGroups.map((g) => g.id), kind: "parent", areaId: area.id, areaName: area.name,
          fileId: null, file: null, title: `${area.id} ${area.name}`, decision: bad ? "needs-decision" : "create", reason: bad ? "a child needs a decision" : "",
          tasks: [], provider, repo, planPath, dedupeKey: `${provider}:${repo}:${area.id}`,
        };
        parent.body = bodyFor({ source: planPath, area, file: null, tasks: [], parent: null, children: childGroups, kind: "parent" });
        groups.push(parent, ...childGroups);
      } else {
        const bad = f.tasks.some((t) => !t.doneWhen);
        const g = {
          id: `issue:${f.id}`, parent: null, children: [], kind: "single", areaId: area.id, areaName: area.name, fileId: f.id, file: f.path,
          title: `${f.path} — ${area.name}`, decision: bad ? "needs-decision" : "create", reason: bad ? "one or more tasks have no Done when: check" : "",
          tasks: f.tasks.map((t) => ({ id: t.id, fn: t.fn, change: t.change, doneWhen: t.doneWhen, file: t.file })), provider, repo, planPath, dedupeKey: `${provider}:${repo}:${area.id}:${f.id}`,
        };
        g.body = bodyFor({ source: planPath, area, file: { id: f.id, path: f.path }, tasks: g.tasks, parent: null, children: [], kind: "single" });
        groups.push(g);
      }
    }
  }
  return {
    version: ISSUE_PLAN_VERSION, source: "plan-director", planPath, provider, repo, generatedAt: now,
    groups: groups.map((g) => ({ ...g, body: g.body.trim() + "\n" })),
    skipped, sourceTasks,
    summary: {
      areas: areas.length, groups: groups.length, children: groups.filter((g) => g.parent !== null).length,
      openTasks: sourceTasks.filter((t) => t.state === "open").length, doneTasks: sourceTasks.filter((t) => t.state === "done").length,
      skippedTasks: sourceTasks.filter((t) => t.state === "skipped").length,
    },
  };
}

/** Plan tasks store file refs and symbols as objects (or plain strings in older data). */
function planFileRef(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") return String(value.ref ?? value.path ?? value.title ?? "");
  return "";
}
function planSymbolName(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") return String(value.title ?? value.name ?? value.symbol_id ?? "");
  return "";
}
function planFileRefs(task) { return (Array.isArray(task.files) ? task.files : []).map(planFileRef).filter(Boolean); }
function planSymbolNames(task) { return (Array.isArray(task.symbols) ? task.symbols : []).map(planSymbolName).filter(Boolean); }

/** Render a meeting plan task as an issue body without importing the dispatcher's provider-specific helpers. */
function meetingPlanBody(plan, task) {
  const lines = [`# ${task.title}`, "", task.description ? String(task.description) : "", "", `**Plan:** ${plan.title}`];
  if (task.owner) lines.push(`**Owner:** ${task.owner}`);
  if (task.risk) lines.push(`**Risk:** ${task.risk}${task.riskReason ? ` — ${task.riskReason}` : ""}`);
  const files = planFileRefs(task);
  const symbols = planSymbolNames(task);
  if (files.length) lines.push(`**Files:** ${files.join(", ")}`);
  if (symbols.length) lines.push(`**Symbols:** ${symbols.join(", ")}`);
  if (Array.isArray(task.dependsOn) && task.dependsOn.length) lines.push(`**Depends on:** ${task.dependsOn.join(", ")}`);
  return lines.filter((line) => line !== null).join("\n").trim() + "\n";
}

/**
 * Build the same issue-plan contract from a meeting plan's stored tasks. One task is one issue; the legacy
 * dispatcher already had that shape, and this path adds the shared validation, evidence, mapping and provider
 * hierarchy support. Completed/cancelled tasks are not filed.
 */
export function buildIssuePlanFromPlanTasks({ plan, tasks = [], planPath = `meeting-plan:${plan?.id ?? ""}`, provider = "github", repo = "", now = new Date().toISOString() } = {}) {
  const groups = [];
  const skipped = [];
  const sourceTasks = [];
  for (const task of tasks) {
    if (task.status === "done" || task.status === "cancelled") {
      sourceTasks.push({ id: task.id, state: task.status === "done" ? "done" : "skipped", reason: task.status });
      skipped.push({ kind: "task", id: task.id, title: task.title, reason: `status: ${task.status}` });
      continue;
    }
    const files = planFileRefs(task);
    const symbols = planSymbolNames(task);
    const file = files[0] ?? "(unspecified)";
    const fn = symbols[0] ?? "";
    const doneWhen = String(task.description || "").trim() || "The plan task is complete.";
    const id = `issue:task:${encodeURIComponent(task.id)}`;
    const t = { id: task.id, fn, change: task.description || task.title, doneWhen, file };
    sourceTasks.push({ id: task.id, state: "open" });
    const g = {
      id, parent: null, children: [], kind: "single", areaId: plan.id, areaName: plan.title, fileId: file, file,
      title: task.title, decision: "create", reason: "", tasks: [t],
      provider, repo, planPath, dedupeKey: `${provider}:${repo}:${plan.id}:${task.id}`,
      body: meetingPlanBody(plan, task),
    };
    groups.push(g);
  }
  return {
    version: ISSUE_PLAN_VERSION, source: "meeting-plan", planPath, provider, repo, generatedAt: now,
    groups: groups.map((g) => ({ ...g, body: g.body.trim() + "\n" })), skipped, sourceTasks,
    summary: {
      areas: 1, groups: groups.length, children: 0,
      openTasks: sourceTasks.filter((t) => t.state === "open").length,
      doneTasks: sourceTasks.filter((t) => t.state === "done").length,
      skippedTasks: sourceTasks.filter((t) => t.state === "skipped").length,
    },
  };
}

/** Validate a plan before any provider call. Returns human-readable failures; empty means safe to publish. */
export function validateIssuePlan(plan) {
  const failures = [];
  if (!plan || plan.version !== ISSUE_PLAN_VERSION) return ["The issue plan has no supported version."];
  const groups = Array.isArray(plan.groups) ? plan.groups : [];
  const ids = new Set();
  const taskOwners = new Map();
  for (const g of groups) {
    if (!g || typeof g.id !== "string" || !g.id) { failures.push("A group has no id."); continue; }
    if (ids.has(g.id)) failures.push(`${g.id}: duplicate group id`); ids.add(g.id);
    if (!["create", "needs-decision"].includes(g.decision)) failures.push(`${g.id}: unknown decision ${g.decision}`);
    if (!g.title) failures.push(`${g.id}: no title`);
    if (!Array.isArray(g.tasks)) failures.push(`${g.id}: tasks must be an array`);
    if (g.decision !== "create") failures.push(`${g.id}: needs a decision before publishing${g.reason ? ` (${g.reason})` : ""}`);
    if (!g.body) failures.push(`${g.id}: no issue body`);
    if (g.decision === "create" && !g.children?.length && (!Array.isArray(g.tasks) || g.tasks.length === 0)) failures.push(`${g.id}: no accepted tasks`);
    for (const t of Array.isArray(g.tasks) ? g.tasks : []) {
      if (!t?.doneWhen) failures.push(`${g.id}: ${t?.id ?? "task"} has no Done when: check`);
      if (taskOwners.has(t?.id)) failures.push(`${g.id}: task ${t?.id} appears in more than one group`);
      taskOwners.set(t?.id, g.id);
    }
    if (g.children?.length > MAX_ISSUE_CHILDREN) failures.push(`${g.id}: more than ${MAX_ISSUE_CHILDREN} children`);
  }
  for (const g of groups) {
    for (const cid of g.children ?? []) {
      const child = groups.find((x) => x.id === cid);
      if (!child) { failures.push(`${g.id}: child ${cid} does not exist`); continue; }
      if (child.parent !== g.id) failures.push(`${g.id}: child ${cid} names another parent`);
      if (child.children?.length) failures.push(`${cid}: hierarchy deeper than two levels`);
    }
    if (g.parent) {
      const parent = groups.find((x) => x.id === g.parent);
      if (!parent) failures.push(`${g.id}: parent ${g.parent} does not exist`);
      else if (!parent.children?.includes(g.id)) failures.push(`${g.id}: parent ${g.parent} does not list this child`);
    }
  }
  for (const t of plan.sourceTasks ?? []) {
    if (t.state === "open" && !taskOwners.has(t.id)) failures.push(`${t.id}: open plan task is not in any issue group`);
  }
  for (const s of plan.skipped ?? []) if (!s.reason) failures.push(`${s.kind ?? "item"} ${s.id ?? ""}: skipped without a reason`);
  return failures;
}

/** Render the plan for a human preview beside the JSON artifact. */
export function renderIssuePlan(plan) {
  const lines = ["# Issue Plan", "", `Source: \`${plan.planPath}\` — ${plan.summary.groups} issue group(s), ${plan.summary.openTasks} open task(s).`, ""];
  for (const g of plan.groups) {
    lines.push(`## ${g.decision === "create" ? "Create" : "Needs decision"} · ${g.id}`, `**${g.title}**`, g.reason ? `Reason: ${g.reason}` : "", g.body, "");
  }
  if (plan.skipped?.length) {
    lines.push("## Skipped", ...plan.skipped.map((s) => `- **${s.id} ${s.title}**: ${s.reason}`), "");
  }
  const notFiled = (plan.sourceTasks ?? []).filter((t) => t.state !== "open");
  if (notFiled.length) {
    lines.push("## Not filed", ...notFiled.map((t) => `- ${t.id} — ${t.reason ?? (t.state === "done" ? "completed" : "not accepted")}`), "");
  }
  if (plan.codeEvidence) {
    const c = plan.codeEvidence.counts ?? {};
    lines.push("## Code evidence", `code ${c.code ?? 0}; todo ${c.todo ?? 0}; file-only ${c.file ?? 0}; new-file ${c.newFile ?? 0}.`, ...(plan.codeEvidence.warnings ?? []).map((w) => `- ${w}`), "");
  }
  return lines.join("\n");
}
