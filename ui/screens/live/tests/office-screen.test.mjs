// The AI Office screen: the shared per-project roster, its accessible 2D path, and the agent panel.
// The 3D canvas is decorative; every action must render through the server-rendered roster even when
// WebGL never starts (the scene itself is initialized only after mount).
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bundleDir } from "../../../../desktop/scripts/test-outdir.mjs";
import { DEFAULT_AGENTS, MAX_AGENTS } from "../../meeting/agents.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../../../..");
const requireFromDesktop = createRequire(join(REPO, "desktop/package.json"));

let M;
let h;
let html;
before(async () => {
  const { build } = requireFromDesktop("esbuild");
  const outfile = join(bundleDir("office-screen"), "office-screen.mjs");
  await build({
    entryPoints: [join(HERE, "../OfficeScreen.tsx")],
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    packages: "external",
    alias: { "@llmide/ui-kit": join(REPO, "ui/kit/src/index.ts") },
    jsx: "automatic",
    logLevel: "silent",
  });
  M = await import(`${pathToFileURL(outfile).href}?t=${Date.now()}`);
  h = requireFromDesktop("react").createElement;
  html = requireFromDesktop("react-dom/server").renderToStaticMarkup;
});

const noop = () => {};
const fakeOfficeDeps = (over = {}) => ({
  ask: async () => { throw new Error("not used when rendering"); },
  allowProject: async () => {},
  listSkills: async () => [],
  readAgents: () => DEFAULT_AGENTS,
  writeAgents: noop,
  describeError: (e) => (e instanceof Error ? e.message : String(e)),
  ...over,
});
const screen = (props = {}) => html(h(M.OfficeScreen, {
  active: false,
  projectRoot: "/work/demo",
  deps: fakeOfficeDeps(),
  onOpenAgentMeeting: noop,
  onStartAgentMeeting: noop,
  ...props,
}));
const count = (out, re) => (out.match(re) ?? []).length;

test("the office renders the shared roster and the no-WebGL fallback", async () => {
  const out = screen();
  assert.match(out, /aria-label="AI Office"/);
  assert.match(out, /Docs agent/);
  assert.match(out, /Code agent/);
  assert.match(out, /Add agent/);
  assert.match(out, /Open Agent meeting/);
  assert.match(out, /Start agent meeting/);
});

test("the accessible roster lists eight workstations, each agent's source and skill, and Select/Edit/Remove; empty workstations offer Add agent", () => {
  const out = screen();
  assert.equal(count(out, /class="of-roster-seat"/g), 8);
  assert.match(out, /class="of-agent-name">Docs agent<\/span><span class="of-agent-detail">Documentation evidence · meeting-docs<\/span>/);
  assert.match(out, /4 of 8 workstations used/);
  assert.equal(count(out, /class="of-agent-detail">Empty workstation<\/span>/g), 4);
  for (const name of ["Docs agent", "Code agent", "Graph agent", "Self-Heal agent"]) {
    assert.match(out, new RegExp(`aria-label="Select ${name}"`));
    assert.match(out, new RegExp(`aria-label="Edit ${name}"`));
    assert.match(out, new RegExp(`aria-label="Remove ${name} from the office"`));
  }
  assert.equal(count(out, /aria-label="Add agent to an empty workstation"/g), 4);
  assert.match(out, /class="of-roster"[^>]*aria-label="Agents in the office"/);
});

test("the roster's selected row has an accessible, visible selected state, not colour alone", () => {
  const src = readFileSync(new URL("../OfficeScreen.tsx", import.meta.url), "utf8");
  assert.match(src, /aria-current=\{isSelected \? "true" : undefined\}/);
  assert.match(src, /<span className="of-selected">Selected<\/span>/);
});

test("the last agent cannot be removed and adding is disabled at eight agents", () => {
  const only = { agents: [{ id: "custom-tests", name: "Tests", source: "folder", folder: "extension/tests", skillId: "skills/meeting-folder", template: "" }] };
  const one = screen({ deps: fakeOfficeDeps({ readAgents: () => only }) });
  assert.match(one, /class="of-agent-name">Tests<\/span>/);
  assert.match(one, /<button[^>]*disabled=""[^>]*aria-label="Remove Tests \(a meeting needs at least one agent\)"/);

  const extras = Array.from({ length: MAX_AGENTS - DEFAULT_AGENTS.agents.length }, (_, i) => ({
    id: `custom-${i}`, name: `Extra ${i}`, source: "docs", folder: "", skillId: "skills/meeting-docs", template: "",
  }));
  const full = screen({ deps: fakeOfficeDeps({ readAgents: () => ({ agents: [...DEFAULT_AGENTS.agents, ...extras] }) }) });
  assert.equal(count(full, /class="of-roster-seat"/g), 8);
  assert.doesNotMatch(full, /aria-label="Add agent to an empty workstation"/, "no empty workstation at eight agents");
  assert.equal(count(full, /<button[^>]*disabled=""[^>]*>Add agent<\/button>/g), 2, "both Add agent controls are disabled");
});

test("an inactive office keeps the roster but renders no canvas; an active office renders the canvas", () => {
  const off = screen();
  assert.doesNotMatch(off, /<canvas/);
  assert.match(off, /aria-label="AI Office"/);
  const on = screen({ active: true });
  assert.match(on, /<canvas class="of-canvas" aria-hidden="true"><\/canvas>/);
  assert.match(on, /<div class="of-stage">/);
  assert.match(on, /aria-label="AI Office"/);
});

test("without a project the office still shows the roster and the meeting shortcuts, but cannot ask or add", () => {
  const out = screen({ projectRoot: null });
  assert.match(out, /aria-label="AI Office"/);
  assert.match(out, /No project open/);
  assert.match(out, /Open Agent meeting/);
  assert.match(out, /<button[^>]*disabled=""[^>]*aria-label="Add agent">Add agent<\/button>/);
  assert.match(out, /<button[^>]*disabled=""[^>]*>Start agent meeting<\/button>/);
});

test("the lazy entry owns the stylesheets and the screen uses the shared editor without importing CSS", () => {
  const entry = readFileSync(new URL("../Office.tsx", import.meta.url), "utf8");
  const src = readFileSync(new URL("../OfficeScreen.tsx", import.meta.url), "utf8");
  assert.match(entry, /import "\.\/office\.css";/);
  assert.match(entry, /import "\.\.\/meeting\/meeting\.css";/);
  assert.match(entry, /import "\.\.\/settings\/settings\.css";/);
  const styles = [
    entry.indexOf('import "../meeting/meeting.css";'),
    entry.indexOf('import "../settings/settings.css";'),
    entry.indexOf('import "./office.css";'),
  ];
  assert.ok(styles.every((at) => at >= 0), "the entry imports all three stylesheets");
  assert.ok(styles[0] < styles[1] && styles[1] < styles[2], "base styles first and office.css last");
  assert.match(entry, /export \{ OfficeScreen as default \} from "\.\/OfficeScreen\.tsx";/);
  assert.doesNotMatch(src, /\.css"/);
  assert.match(src, /from "\.\.\/meeting\/AgentEditor\.tsx"/);
  assert.doesNotMatch(src, /function AgentDialog/, "the editor is shared, not local to the office");

  // The screen consumes the shared roster, the shared ask path and the guarded scene.
  assert.match(src, /subscribeAgents\(/);
  assert.match(src, /deps\.writeAgents\(/);
  assert.match(src, /meetingArgs\(/);
  assert.match(src, /officeHistory\(/);
  assert.match(src, /new AbortController\(\)/);
  assert.match(src, /needsFolderAllowed\(/);
  assert.match(src, /deps\.allowProject\(/);
  assert.match(src, /deps\.describeError\(/);
  assert.match(src, /webglAvailable\(canvas\)/);
  assert.match(src, /createOfficeScene\(canvas/);
  assert.match(src, /scene\.dispose\(\)/);
  assert.match(src, /onUnavailable/);
});

test("the screen passes the project name, real status summary and theme mode into the scene", () => {
  const src = readFileSync(new URL("../OfficeScreen.tsx", import.meta.url), "utf8");
  assert.match(src, /officeDashboardSummary\(/);
  assert.match(src, /MutationObserver/);
  assert.match(src, /attributeFilter:\s*\["data-theme"\]/);
  assert.match(src, /officeSceneTheme\(typeof document === "undefined" \? null : document\.documentElement\.dataset\.theme\)/);
  assert.match(src, /officeProjectName\(projectRoot\)/);
  assert.match(src, /createOfficeScene\(canvas, sceneStateRef\.current, \{[\s\S]*?\}, theme\)/);
  assert.match(src, /statuses,\s*summary,/);
  assert.match(src, /}, \[active, theme\]\);/);
  assert.match(src, /<canvas key=\{theme\}/, "a theme switch gets a fresh canvas instead of a lost context");
  // The rendered header and the dashboard summary use the same project label.
  assert.match(src, /<p className="of-project">\{projectLabel\}<\/p>/);
  assert.match(src, /const sceneState = useMemo<OfficeSceneState>\(\(\) => \(\{/);
});

test("the scene labels get selected, answering and error styling without losing the panel styles", () => {
  const css = readFileSync(new URL("../office.css", import.meta.url), "utf8");
  assert.match(css, /\.of-scene-label \{ border: 1px solid transparent; box-shadow:/);
  assert.match(css, /\.of-scene-label\[data-selected="true"\]/);
  assert.match(css, /\.of-scene-label\[data-status="answering"\]/);
  assert.match(css, /\.of-scene-label\[data-status="error"\]/);
  assert.match(css, /\.of-panel \{/);
  assert.match(css, /\.of-roster \{/);
  assert.match(css, /\.of-stage \{/);
});

test("the panel gives a completed answer a polite live region without making the conversation live", () => {
  const out = screen();
  assert.match(out, /<p class="of-sr" role="status" aria-live="polite" aria-atomic="true"><\/p>/);
  const src = readFileSync(new URL("../OfficeScreen.tsx", import.meta.url), "utf8");
  assert.match(src, /announcedAnswer\.current\.agentId !== selectedAgent\.id/);
  assert.doesNotMatch(src, /<ol className="of-turns"[^>]*aria-live/);
});

test("the Start agent meeting click unlocks the meeting voice inside the click before raising the handoff", () => {
  const order = [];
  M.startAgentMeetingFromOffice({ unlock: () => order.push("unlock") }, { on: true, volume: 80 }, () => order.push("handoff"));
  assert.deepEqual(order, ["unlock", "handoff"], "speech is unlocked before the Agent meeting handoff");
  const quiet = [];
  M.startAgentMeetingFromOffice({ unlock: () => quiet.push("unlock") }, { on: false, volume: 80 }, () => quiet.push("handoff"));
  assert.deepEqual(quiet, ["handoff"], "sound off leaves the voice alone");
});

test("the office's Start button calls the click-time unlock helper before onStartAgentMeeting", () => {
  const src = readFileSync(new URL("../OfficeScreen.tsx", import.meta.url), "utf8");
  assert.match(src, /startAgentMeetingFromOffice\(voice, readSound\(\), onStartAgentMeeting\)/);
  assert.match(src, /<Button onClick=\{startAgentMeeting\}[^>]*label="Open the Agent meeting tab and start the meeting">Start agent meeting<\/Button>/);
});
