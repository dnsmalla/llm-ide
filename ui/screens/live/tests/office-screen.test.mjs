// The AI Office screen: a full-bleed 3D command room with a small HUD and on-demand overlays. The
// 3D canvas is decorative; the Agents dialog (and its full-screen fallback) owns every accessible
// action. There is no persistent side panel or bottom roster card.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bundleDir } from "../../../../desktop/scripts/test-outdir.mjs";
import { DEFAULT_AGENTS, MAX_AGENTS, attendees } from "../../meeting/agents.ts";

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
  meeting: null,
  onControlMeeting: noop,
  ...props,
}));
const count = (out, re) => (out.match(re) ?? []).length;
const detailOf = (agents, id) => attendees(agents).find((a) => a.key === id)?.detail ?? "";
const roster = (agents = DEFAULT_AGENTS, over = {}) => html(h(M.OfficeRoster, {
  agents,
  statusOf: () => "available",
  detailOf: (id) => detailOf(agents, id),
  selectedId: null,
  projectRoot: "/work/demo",
  asking: null,
  onSelect: noop,
  onEdit: noop,
  onRemove: noop,
  onAdd: noop,
  onOpenMeeting: noop,
  onStartMeeting: noop,
  meeting: null,
  onControlMeeting: noop,
  ...over,
}));

test("the full-bleed office keeps only a compact floating Agents button over the scene", async () => {
  const out = screen();
  assert.match(out, /aria-label="AI Office"/);
  assert.match(out, /class="of-room"/);
  assert.match(out, /class="of-stage"/);
  assert.match(out, /class="of-hud"/);
  assert.match(out, /aria-label="Open the agent roster, 4 of 8 workstations used"/);
  assert.match(out, /class="of-hud-badge" aria-hidden="true">4<\/span>/);
  assert.doesNotMatch(out, /of-hud-title/, "no separate AI Office title block");
  assert.doesNotMatch(out, /of-hud-project/, "no separate project header; project stays on the wall");
  assert.doesNotMatch(out, /class="of-head"/, "no full header block");
  assert.doesNotMatch(out, /class="of-left"/, "no left column");
  assert.doesNotMatch(out, /class="of-roster-card"/, "no bottom roster card");
  assert.doesNotMatch(out, /class="of-panel"/, "no persistent right inspector");
  assert.doesNotMatch(out, /class="of-roster-seat"/, "the roster is on demand, not persistent");
});

test("the accessible roster lists every shared agent, its status and Select/Edit/Remove, with Add and the meeting shortcuts", () => {
  const out = roster();
  assert.equal(count(out, /class="of-roster-seat"/g), 4);
  assert.match(out, /4 of 8 workstations used/);
  assert.match(out, /class="of-agent-name">Docs agent<\/span><span class="of-agent-detail">Documentation evidence · meeting-docs<\/span>/);
  for (const name of ["Docs agent", "Code agent", "Graph agent", "Self-Heal agent"]) {
    assert.match(out, new RegExp(`aria-label="Select ${name}"`));
    assert.match(out, new RegExp(`aria-label="Edit ${name}"`));
    assert.match(out, new RegExp(`aria-label="Remove ${name} from the office"`));
  }
  assert.match(out, /aria-label="Add agent"/);
  assert.match(out, /aria-label="Open the Agent meeting tab"/);
  assert.match(out, /aria-label="Start agent meeting: open the Agent meeting tab and start it"/);
  assert.match(out, /class="of-roster"[^>]*aria-label="Agents in the office"/);
  assert.match(out, /Available/);
});

test("the roster's selected row has an accessible, visible selected state, not colour alone", () => {
  const out = roster(DEFAULT_AGENTS, { selectedId: "docs" });
  assert.match(out, /aria-current="true"/);
  assert.match(out, /<span class="of-selected">Selected<\/span>/);
});

test("the last agent cannot be removed and adding is disabled at eight agents", () => {
  const only = { agents: [{ id: "custom-tests", name: "Tests", source: "folder", folder: "extension/tests", skillId: "skills/meeting-folder", template: "" }] };
  const one = roster(only);
  assert.match(one, /class="of-agent-name">Tests<\/span>/);
  assert.match(one, /<button[^>]*disabled=""[^>]*aria-label="Remove Tests \(a meeting needs at least one agent\)"/);

  const extras = Array.from({ length: MAX_AGENTS - DEFAULT_AGENTS.agents.length }, (_, i) => ({
    id: `custom-${i}`, name: `Extra ${i}`, source: "docs", folder: "", skillId: "skills/meeting-docs", template: "",
  }));
  const full = roster({ agents: [...DEFAULT_AGENTS.agents, ...extras] });
  assert.equal(count(full, /class="of-roster-seat"/g), 8);
  assert.match(full, /<button[^>]*disabled=""[^>]*aria-label="Add agent \(a meeting can have at most 8 agents\)"/);
  assert.equal(count(full, /aria-label="Add agent/g), 1, "the one Add agent control is disabled at eight");
});

test("inactive office renders no canvas; an active office renders the canvas with the HUD", () => {
  const off = screen();
  assert.doesNotMatch(off, /<canvas/);
  const on = screen({ active: true });
  assert.match(on, /<canvas class="of-canvas" aria-hidden="true"><\/canvas>/);
  assert.match(on, /class="of-stage"/);
  assert.match(on, /aria-label="AI Office"/);
});

test("without a project the compact Agents button remains and the roster cannot add, ask or start", () => {
  const out = screen({ projectRoot: null });
  assert.match(out, /class="of-hud"/);
  assert.match(out, /aria-label="Open the agent roster, 4 of 8 workstations used"/);
  const noProject = roster(DEFAULT_AGENTS, { projectRoot: null });
  assert.match(noProject, /<button[^>]*disabled=""[^>]*aria-label="Add agent"/);
  assert.match(noProject, /<button[^>]*disabled=""[^>]*aria-label="Start agent meeting: open the Agent meeting tab and start it"/);
  assert.match(noProject, /aria-label="Open the Agent meeting tab"/);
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
  assert.match(src, /latest: latestQuestion === null \? null : \{ question: latestQuestion, answer: latestAnswer \}/, "the wall gets the selected agent's real latest exchange");
  assert.match(src, /MutationObserver/);
  assert.match(src, /attributeFilter:\s*\["data-theme"\]/);
  assert.match(src, /officeSceneTheme\(typeof document === "undefined" \? null : document\.documentElement\.dataset\.theme\)/);
  assert.match(src, /officeProjectName\(projectRoot\)/);
  assert.match(src, /createOfficeScene\(canvas, sceneStateRef\.current, \{[\s\S]*?\}, theme\)/);
  assert.match(src, /statuses,\s*summary,/);
  assert.match(src, /}, \[active, theme, sceneRetry\]\);/);
  assert.match(src, /<canvas key=\{`\$\{theme\}-\$\{sceneRetry\}`\}/, "a theme switch or a retry gets a fresh canvas instead of a lost context");
  // The project label lives on the wall summary and in the HUD's accessible Agents button, not in a header.

  assert.doesNotMatch(src, /of-hud-project|of-hud-title/);
  assert.match(src, /const sceneState = useMemo<OfficeSceneState>\(\(\) => \(\{/);
});

test("the full-bleed root fills the panel and overlays the scene instead of adding side or bottom cards", () => {
  const css = readFileSync(new URL("../office.css", import.meta.url), "utf8");
  assert.match(css, /\.of-screen\.st-root\s*\{[^}]*height: 100%;[^}]*overflow: hidden;/);
  assert.match(css, /\.of-room\s*\{[^}]*position: absolute;[^}]*inset: 0;/);
  assert.match(css, /\.of-stage\s*\{[^}]*position: absolute;[^}]*inset: 0;/);
  assert.match(css, /\.of-hud\s*\{[^}]*position: absolute;[^}]*right: 12px;[^}]*top: 12px;[^}]*z-index: 30;/, "the Agents button sits top-right, clear of the bottom command bar");
  assert.doesNotMatch(css, /\.of-hud\s*\{[^}]*left: 0;[^}]*right: 0;/, "the floating Agents button is not a full-width header bar");
  assert.match(css, /\.of-fallback\s*\{[^}]*position: absolute;[^}]*inset: 0;[^}]*z-index: 20;/);
  assert.match(css, /\.of-overlay-backdrop\s*\{[^}]*position: fixed;[^}]*inset: 0;[^}]*z-index: 900;/);
  assert.match(css, /\.of-console\s*\{[^}]*position: absolute;[^}]*bottom: 14px;/);
  assert.match(css, /\.of-overlay\s*\{[^}]*max-height: calc\(100vh - 32px\);/);
  assert.doesNotMatch(css, /\.of-hud-title\s*\{|\.of-hud-project\s*\{/, "no separate title/project styles");
  assert.doesNotMatch(css, /\.of-panel\s*\{/, "no persistent inspector styles");
  assert.doesNotMatch(css, /\.of-roster-card\s*\{/, "no persistent roster card styles");
  assert.doesNotMatch(css, /\.of-head\s*\{/, "no full header styles");
  assert.doesNotMatch(css, /\.of-left\s*\{/, "no left column styles");
});

test("clicking a seat opens the agent overlay; an empty seat opens the shared AgentDialog", () => {
  const src = readFileSync(new URL("../OfficeScreen.tsx", import.meta.url), "utf8");
  assert.match(src, /select: \(id\) => \{ focusConsoleOnSelect\.current = id !== null; setSelectedId\(id\); \}/);
  assert.match(src, /addAgent: \(\) => \{[\s\S]*?setEditing\(null\);/);
  assert.match(src, /\{selectedAgent && \([\s\S]*?<aside ref=\{consoleRef\} tabIndex=\{-1\} className="of-console" data-kind="console" aria-label=\{`\$\{selectedAgent\.name\} console`\}/);
  assert.match(src, /\{editing !== undefined && \([\s\S]*?<AgentDialog/);
});

test("the roster dialog stays a focused modal, and its shared overlay still closes on Escape and returns focus", () => {
  const src = readFileSync(new URL("../OfficeScreen.tsx", import.meta.url), "utf8");
  assert.match(src, /function OfficeOverlay\(/);
  assert.match(src, /role="dialog" aria-modal="true"/);
  assert.match(src, /useDialogFocus\(box\)/);
  assert.match(src, /if \(e\.key === "Escape"\)/);
  assert.match(src, /onMouseDown=\{\(e\) => \{ if \(e\.target === e\.currentTarget\) onClose\(\); \}\}/);
  assert.match(src, /const restoreFocusRef = useRef\(getRestoreFocus\);/);
  assert.match(src, /const target = restoreFocusRef\.current\(\);/);
  assert.match(src, /if \(target\?\.isConnected\) target\.focus\(\);/);
  assert.match(src, /<Button onClick=\{onClose\} label=\{closeLabel\}>Close<\/Button>/);
  assert.match(src, /<dt>Source<\/dt>/);
  assert.match(src, /<dt>Folder<\/dt>/);
  assert.match(src, /<dt>Skill<\/dt>/);
  assert.match(src, /<dt>Template<\/dt>/);
  assert.match(src, /<textarea[\s\S]*?aria-label=\{`Ask \$\{selectedAgent\.name\} a question`\}/);
  assert.match(src, /aria-label=\{`Conversation with \$\{selectedAgent\.name\}`\}/);
  assert.match(src, /label=\{`Edit \$\{selectedAgent\.name\}`\}>Edit agent<\/Button>/);
  assert.match(src, /label=\{agents\.agents\.length <= 1 \? `Remove \$\{selectedAgent\.name\} \(a meeting needs at least one agent\)` : `Remove \$\{selectedAgent\.name\} from the office`\}>Remove agent<\/Button>/);
  assert.match(src, /onClick=\{onOpenAgentMeeting\} label="Open the Agent meeting tab">Open Agent meeting<\/Button>/);
  assert.match(src, /<OfficeMeetingControls meeting=\{meeting\} projectRoot=\{projectRoot\} live=\{false\} onStart=\{startAgentMeeting\}/);
  assert.match(src, /onClick=\{onStart\} disabled=\{!ready \|\| !actions\.start\}[^>]*label="Start agent meeting: open the Agent meeting tab and start it">Start agent meeting<\/Button>/);
});

test("the Agents overlay is the accessible roster path and selecting an agent closes it into the agent overlay", () => {
  const src = readFileSync(new URL("../OfficeScreen.tsx", import.meta.url), "utf8");
  assert.match(src, /if \(e\.key === "Escape"\)/);
  assert.match(src, /<OfficeOverlay kind="roster" title="Agents"/);
  assert.match(src, /onSelect=\{\(agent\) => \{ focusConsoleOnSelect\.current = true; setRosterOpen\(false\); setSelectedId\(agent\.id\); \}\}/);
  assert.match(src, /onOpenMeeting=\{onOpenAgentMeeting\}/);
  assert.match(src, /onStartMeeting=\{startAgentMeeting\}/);
  assert.match(src, /onAdd=\{openAdd\}/);
});

test("a WebGL failure renders the accessible roster as a full-screen fallback with its notice", () => {
  const src = readFileSync(new URL("../OfficeScreen.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("../office.css", import.meta.url), "utf8");
  assert.match(src, /const fallback = active && sceneStatus === "unavailable";/);
  assert.match(src, /\{fallback && \(/);
  assert.match(src, /const FALLBACK_MESSAGE = /);
  assert.match(src, /<div ref=\{fallbackRef\} className="of-fallback" data-fallback="true" data-console=\{selectedAgent \? "true" : undefined\} role="region"/);
  assert.match(src, /aria-label="AI Office fallback roster" aria-describedby="of-fallback-note" tabIndex=\{-1\}/);
  assert.match(src, /<p id="of-fallback-note" className="of-fallback-note">\{FALLBACK_MESSAGE\}<\/p>/);
  assert.doesNotMatch(src, /className="of-fallback-note" role="status"/, "the inserted note is not the announcement mechanism");
  assert.match(src, /\{roster\}\s*<\/div>\s*<\/div>/);
  assert.match(css, /\.of-fallback\s*\{[^}]*position: absolute;[^}]*inset: 0;[^}]*overflow: auto;/);
  assert.match(css, /\.of-fallback-inner\s*\{[^}]*width: min\(760px, 100%\);/);
});

test("a post-mount WebGL failure moves focus into the fallback and announces it persistently", () => {
  const src = readFileSync(new URL("../OfficeScreen.tsx", import.meta.url), "utf8");
  const out = screen();
  assert.match(out, /data-live="fallback"><\/p>/);
  assert.match(src, /<section ref=\{rootRef\} className="of-screen st-root"/);
  assert.match(src, /ref=\{fallbackRef\} className="of-fallback"/);
  assert.match(src, /if \(!fallback \|\| modalOpen\) return;/);
  assert.match(src, /const currentFocus = typeof document === "undefined" \? null : document\.activeElement as HTMLElement \| null;/);
  assert.match(src, /const officeHadFocus = currentFocus === null \|\| currentFocus === document\.body \|\| root\.contains\(currentFocus\);/);
  assert.match(src, /if \(officeHadFocus\) target\.focus\(\);/);
  assert.match(src, /\}, \[fallback, modalOpen\]\);/);
  assert.match(src, /data-live="fallback">\{fallback \? FALLBACK_MESSAGE : ""\}/);
});

test("every office dialog makes the room inert, including the shared AgentDialog", () => {
  const src = readFileSync(new URL("../OfficeScreen.tsx", import.meta.url), "utf8");
  assert.match(src, /const modalOpen = rosterOpen \|\| editing !== undefined;/);
  assert.doesNotMatch(src, /selectedAgent !== null;\s*\n\s*const modalOpen/, "the docked console is not part of the modal state");
  assert.match(src, /<div className="of-room" aria-hidden=\{modalOpen \? "true" : undefined\} inert=\{modalOpen \? true : undefined\}>/);
});

test("Add and Edit close the lower office overlay before the shared AgentDialog opens", () => {
  const src = readFileSync(new URL("../OfficeScreen.tsx", import.meta.url), "utf8");
  assert.match(src, /const openAdd = \(\) => \{[\s\S]*?setRosterOpen\(false\);[\s\S]*?setSelectedId\(null\);[\s\S]*?setEditing\(null\);/);
  assert.match(src, /const openEdit = \(agent: MeetingAgent\) => \{[\s\S]*?setRosterOpen\(false\);[\s\S]*?setSelectedId\(null\);[\s\S]*?setEditing\(agent\);/);
  assert.match(src, /editing !== undefined && \([\s\S]*?<AgentDialog/);
});

test("the scene labels get selected, answering and error styling without losing the overlay styles", () => {
  const css = readFileSync(new URL("../office.css", import.meta.url), "utf8");
  assert.match(css, /\.of-scene-label \{ display: inline-flex;/);
  assert.match(css, /\.of-scene-label\[data-selected="true"\]/);
  assert.match(css, /\.of-scene-label\[data-status="answering"\]/);
  assert.match(css, /\.of-scene-label\[data-status="error"\]/);
  assert.match(css, /\.of-overlay \{/);
  assert.match(css, /\.of-roster \{/);
  assert.match(css, /\.of-stage \{/);
  assert.match(css, /\.of-fallback \{/);
});

test("the completed-answer live status lives inside the active agent dialog, without making the conversation live", () => {
  const out = screen();
  assert.match(out, /<p class="of-sr" role="status" aria-live="polite" aria-atomic="true" data-live="fallback"><\/p>/);
  assert.doesNotMatch(out, /data-live="answer"/, "the answer status is inside the agent dialog, not the page root");
  const src = readFileSync(new URL("../OfficeScreen.tsx", import.meta.url), "utf8");
  const agentStart = src.indexOf('<aside ref={consoleRef}');
  const agentEnd = src.indexOf("</aside>", agentStart);
  const agentOverlay = src.slice(agentStart, agentEnd);
  assert.match(agentOverlay, /<p className="of-sr" role="status" aria-live="polite" aria-atomic="true" data-live="answer">\{announcement\}<\/p>/);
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

test("the roster and agent overlay Start buttons call the click-time unlock helper before onStartAgentMeeting", () => {
  const src = readFileSync(new URL("../OfficeScreen.tsx", import.meta.url), "utf8");
  assert.match(src, /startAgentMeetingFromOffice\(voice, readSound\(\), onStartAgentMeeting\)/);
  assert.match(src, /onStartMeeting=\{startAgentMeeting\}/);
  assert.match(src, /<OfficeMeetingControls meeting=\{meeting\} projectRoot=\{projectRoot\} live=\{false\} onStart=\{startAgentMeeting\}/);
  assert.match(src, /onClick=\{onStart\} disabled=\{!ready \|\| !actions\.start\}[^>]*label="Start agent meeting: open the Agent meeting tab and start it">Start agent meeting<\/Button>/);
});

test("the roster and selected-agent panel render the meeting controls and keep Open Agent meeting", () => {
  const out = roster(DEFAULT_AGENTS, { meeting: { phase: "open", busy: false, canSave: true, saving: false } });
  assert.match(out, /aria-label="Open the Agent meeting tab">Open Agent meeting/);
  assert.match(out, /<p class="of-meeting-status" aria-live="polite">In progress<\/p>/);
  assert.match(out, /<button[^>]*aria-label="End meeting: close the Agent meeting"/);
  assert.match(out, /<button[^>]*aria-label="Ask everyone: every agent in the meeting reports"/);
  assert.match(out, /<button[^>]*disabled=""[^>]*aria-label="Save to Library: file the ended meeting"/);
  const src = readFileSync(new URL("../OfficeScreen.tsx", import.meta.url), "utf8");
  assert.equal(count(src, /<OfficeMeetingControls/g), 2, "the roster and the agent panel both render the controls");
  assert.match(src, /onControlMeeting=\{onControlMeeting\}/);
});

test("the meeting controls are disabled per the office rules: no meeting, a busy meeting, an ended meeting that cannot be saved, no project", () => {
  const none = roster();
  assert.match(none, /<p class="of-meeting-status" aria-live="polite">Meeting not opened yet<\/p>/);
  assert.match(none, /<button[^>]*disabled=""[^>]*aria-label="End meeting: close the Agent meeting"/);
  assert.match(none, /<button[^>]*disabled=""[^>]*aria-label="Ask everyone: every agent in the meeting reports"/);
  assert.match(none, /<button[^>]*disabled=""[^>]*aria-label="Save to Library: file the ended meeting"/);
  assert.match(none, /<button(?![^>]*disabled)[^>]*aria-label="Start agent meeting: open the Agent meeting tab and start it"/);

  const busy = roster(DEFAULT_AGENTS, { meeting: { phase: "open", busy: true, canSave: false, saving: false } });
  assert.match(busy, /In progress, agents are working/);
  assert.match(busy, /<button[^>]*disabled=""[^>]*aria-label="Ask everyone: every agent in the meeting reports"/);
  assert.match(busy, /<button(?![^>]*disabled)[^>]*aria-label="End meeting: close the Agent meeting"/);

  const ended = roster(DEFAULT_AGENTS, { meeting: { phase: "ended", busy: false, canSave: false, saving: false } });
  assert.match(ended, /Ended/);
  assert.match(ended, /<button[^>]*disabled=""[^>]*aria-label="Save to Library: file the ended meeting"/);

  const saveable = roster(DEFAULT_AGENTS, { meeting: { phase: "ended", busy: false, canSave: true, saving: false } });
  assert.match(saveable, /<button(?![^>]*disabled)[^>]*aria-label="Save to Library: file the ended meeting"/);

  const noProject = roster(DEFAULT_AGENTS, { projectRoot: null, meeting: { phase: "open", busy: false, canSave: false, saving: false } });
  assert.match(noProject, /<button[^>]*disabled=""[^>]*aria-label="End meeting: close the Agent meeting"/);
  assert.match(noProject, /<button[^>]*disabled=""[^>]*aria-label="Start agent meeting: open the Agent meeting tab and start it"/);
});

test("Start agent meeting is off while the meeting is open, and only the roster announces the status live", () => {
  const open = roster(DEFAULT_AGENTS, { meeting: { phase: "open", busy: false, canSave: false, saving: false, saved: false } });
  assert.match(open, /<button[^>]*disabled=""[^>]*aria-label="Start agent meeting: open the Agent meeting tab and start it"/);
  assert.equal(count(open, /aria-live="polite"/g), 1, "one live status in the roster");
  const src = readFileSync(new URL("../OfficeScreen.tsx", import.meta.url), "utf8");
  assert.match(src, /<OfficeMeetingControls meeting=\{meeting\} projectRoot=\{projectRoot\} live onStart/);
  assert.match(src, /<OfficeMeetingControls meeting=\{meeting\} projectRoot=\{projectRoot\} live=\{false\} onStart/);
});

test("the office control buttons send a command through onControlMeeting and never switch tabs", () => {
  const src = readFileSync(new URL("../OfficeScreen.tsx", import.meta.url), "utf8");
  assert.match(src, /onClick=\{\(\) => onControl\("end"\)\}/);
  assert.match(src, /onClick=\{\(\) => onControl\("askEveryone"\)\}/);
  assert.match(src, /onClick=\{\(\) => onControl\("save"\)\}/);
});

test("closing the Add/Edit editor puts focus back on the HUD after the room is live again, not on the body", () => {
  const src = readFileSync(new URL("../OfficeScreen.tsx", import.meta.url), "utf8");
  assert.match(src, /const getRestoreFocus = useCallback\(\(\): HTMLElement \| null => \{/, "the restore target is stable");
  assert.match(src, /if \(wasEditing\.current && !isEditing\) getRestoreFocus\(\)\?\.focus\(\);/);
  assert.match(src, /\}, \[editing, getRestoreFocus\]\);/);
});

test("a lost 3D context shows the fallback and Retry 3D view builds a fresh scene instead of restoring in place", () => {
  const src = readFileSync(new URL("../OfficeScreen.tsx", import.meta.url), "utf8");
  const scene = readFileSync(new URL("../office-scene.ts", import.meta.url), "utf8");
  assert.match(src, /const \[sceneRetry, setSceneRetry\] = useState\(0\);/);
  assert.match(src, /\}, \[active, theme, sceneRetry\]\);/, "the scene effect re-runs on retry");
  assert.match(src, /onClick=\{\(\) => setSceneRetry\(\(n\) => n \+ 1\)\}[^>]*label="Retry 3D view: start the room again">Retry 3D view</, "the retry button is in the fallback");
  assert.match(src, /onUnavailable: \(\) => \{[\s\S]*?setSceneStatus\("unavailable"\);/, "a lost context still shows the fallback");
  assert.match(scene, /callbacks\.onUnavailable\?\.\(\);/, "the scene reports the loss through onUnavailable");
});

test("the allow-and-ask button is disabled while the folder is being allowed, and nothing starts after unmount", () => {
  const src = readFileSync(new URL("../OfficeScreen.tsx", import.meta.url), "utf8");
  assert.match(src, /const \[allowing, setAllowing\] = useState\(false\);/);
  assert.match(src, /if \(!projectRoot \|\| !blocked \|\| allowing\) return;/);
  assert.match(src, /onClick=\{allowAndAsk\} disabled=\{allowing\}/);
  assert.match(src, /if \(!mounted\.current\) return;\n\s+setAllowing\(false\);/);
  assert.match(src, /useEffect\(\(\) => \{ mounted\.current = true; return \(\) => \{ mounted\.current = false; \}; \}, \[\]\);/);
});

test("a question replaced by a newer one is shown as cancelled, through the shared pure helper", () => {
  const src = readFileSync(new URL("../OfficeScreen.tsx", import.meta.url), "utf8");
  assert.match(src, /if \(previousTurn\) setTurns\(\(prev\) => cancelPendingTurn\(prev, previousTurn\.agentId, previousTurn\.index\)\);/);
});

test("a folder-blocked question is cancelled when a new ask replaces it, and the status reads only live turns", () => {
  const src = readFileSync(new URL("../OfficeScreen.tsx", import.meta.url), "utf8");
  assert.match(src, /const blockedRef = useRef<BlockedAsk \| null>\(null\);[\s\S]*?blockedRef\.current = blocked;/);
  assert.match(src, /const orphan = blockedRef\.current;[\s\S]*?if \(orphan\) setTurns\(\(prev\) => cancelPendingTurn\(prev, orphan\.agentId, orphan\.turnIndex\)\);/);
  assert.match(src, /const list = officeLiveTurns\(turns\[agent\.id\] \?\? \[\]\);/);
});

test("the selected agent is a docked console, not a modal: no dialog role, no aria-modal, no inert, and the room stays live", () => {
  const src = readFileSync(new URL("../OfficeScreen.tsx", import.meta.url), "utf8");
  const start = src.indexOf('<aside ref={consoleRef}');
  const end = src.indexOf("</aside>", start);
  assert.ok(start > 0 && end > start, "the console block exists");
  const consoleBlock = src.slice(start, end);
  assert.doesNotMatch(consoleBlock, /role="dialog"|aria-modal|inert=|aria-hidden=\{modalOpen/, "the console is not a modal");
  assert.doesNotMatch(consoleBlock, /useDialogFocus|OfficeOverlay/, "no focus trap and no backdrop for the console");
  assert.match(src, /<div className="of-stage">[\s\S]*?<aside ref=\{consoleRef\}/, "the console is rendered inside the stage over the room");
  assert.match(src, /const modalOpen = rosterOpen \|\| editing !== undefined;/);
  assert.match(src, /<div className="of-room" aria-hidden=\{modalOpen \? "true" : undefined\} inert=\{modalOpen \? true : undefined\}>/);
});

test("the console closes with its Close button and with Escape while focus is inside it, and returns focus to the HUD", () => {
  const src = readFileSync(new URL("../OfficeScreen.tsx", import.meta.url), "utf8");
  assert.match(src, /const closeConsole = \(\) => \{\s*setSelectedId\(null\);\s*getRestoreFocus\(\)\?\.focus\(\);\s*\};/);
  assert.match(src, /<Button onClick=\{closeConsole\} label=\{`Close \$\{selectedAgent\.name\}`\}>Close<\/Button>/);
  assert.match(src, /onKeyDown=\{\(e\) => \{[\s\S]*?if \(e\.key === "Escape"\) \{ e\.preventDefault\(\); e\.stopPropagation\(\); closeConsole\(\); \}/);
});

test("the selected agent is a slim glass command bar at the bottom centre: not modal, reduced-motion guarded, wraps on narrow widths", () => {
  const css = readFileSync(new URL("../office.css", import.meta.url), "utf8");
  assert.match(css, /\.of-console \{[^}]*position: absolute;[^}]*left: 50%;[^}]*bottom: 14px;/);
  assert.match(css, /\.of-console \{[^}]*pointer-events: none;/, "the stage stays clickable around the bar");
  assert.match(css, /\.of-console > \* \{ pointer-events: auto; \}/);
  assert.match(css, /\.of-bar \{[^}]*backdrop-filter: blur\(22px\) saturate\(160%\);/);
  assert.match(css, /\.of-bar \{[^}]*border-radius: 18px;/);
  assert.match(css, /@media \(prefers-reduced-motion: no-preference\) \{\s*\.of-console \{ animation: of-bar-in/);
  assert.match(css, /@media \(max-width: 720px\) \{\s*\.of-console \{ bottom: 10px;/, "narrow widths keep the bar on screen");
  assert.match(css, /\.of-conversation \{[^}]*max-height: 28vh;[^}]*overflow: auto;/, "the conversation scrolls, capped near 28% of the stage");
  assert.doesNotMatch(css, /\.of-console[^{]*\{[^}]*position: fixed/, "the bar is not a fixed modal");
});

test("the console is focusable, takes focus only after a user selection, and removing the open agent hands focus back", () => {
  const src = readFileSync(new URL("../OfficeScreen.tsx", import.meta.url), "utf8");
  assert.match(src, /<aside ref=\{consoleRef\} tabIndex=\{-1\} className="of-console"/);
  assert.match(src, /<h2 ref=\{consoleHeadingRef\} tabIndex=\{-1\} id="of-agent-title"/);
  assert.match(src, /select: \(id\) => \{ focusConsoleOnSelect\.current = id !== null; setSelectedId\(id\); \}/);
  assert.match(src, /onSelect=\{\(agent\) => \{ focusConsoleOnSelect\.current = true; setRosterOpen\(false\); setSelectedId\(agent\.id\); \}\}/);
  assert.match(src, /if \(!focusConsoleOnSelect\.current\) return;\s*focusConsoleOnSelect\.current = false;\s*consoleHeadingRef\.current\?\.focus\(\);\s*\}, \[selectedId\]\);/);
  assert.match(src, /if \(selectedId === id\) closeConsole\(\);/);
});

test("the command bar hides name chips under it through the scene's obstruction, with no camera shift", () => {
  const src = readFileSync(new URL("../OfficeScreen.tsx", import.meta.url), "utf8");
  assert.match(src, /const consoleOpen = selectedAgent !== null;/);
  assert.match(src, /sceneRef\.current\?\.setObstruction\(rectOf\);/, "the scene pulls the live rect through a getter");
  assert.match(src, /const rectOf = \(\): ScreenRect \| null => \{[\s\S]*?getBoundingClientRect\(\)/);
  assert.match(src, /sceneRef\.current\?\.refresh\(\);/, "a bar resize redraws the scene");
  assert.match(src, /sceneRef\.current\?\.setObstruction\(null\);/);
  assert.match(src, /\}, \[consoleOpen, sceneStatus\]\);/);
  assert.doesNotMatch(src, /setConsoleWidth/, "no console camera shift remains");
});

test("the fallback roster keeps its rows clear of the command bar while an agent is selected", () => {
  const css = readFileSync(new URL("../office.css", import.meta.url), "utf8");
  assert.match(css, /\.of-fallback\[data-console="true"\] \{ padding-bottom: calc\(var\(--of-bar-h, 240px\) \+ 24px\); \}/, "the padding follows the bar's live height");
  assert.doesNotMatch(css, /\.of-fallback\[data-console="true"\] \{ padding-right/, "no right-hand margin for a card that is gone");
  assert.doesNotMatch(css, /\.of-console[^{]*\{[^}]*opacity: \.[0-5]/, "no reduced-opacity console styles");
});

test("the name chips are pills with a status dot that pulses only with motion allowed, and the selected chip has an accent glow", () => {
  const css = readFileSync(new URL("../office.css", import.meta.url), "utf8");
  assert.match(css, /\.of-scene-label \{ display: inline-flex;[^}]*border-radius: 999px;/);
  assert.match(css, /@media \(prefers-reduced-motion: no-preference\) \{\s*\.of-scene-label\[data-status="answering"\] \.of-chip-dot \{ animation: of-pulse/);
  assert.match(css, /\.of-scene-label\[data-selected="true"\] \{[^}]*0 0 18px color-mix\(in srgb, var\(--tok-color-accent\)/);
  assert.doesNotMatch(css, /\.of-chip[^{]*\{[^}]*opacity: \.[0-5]/, "no reduced-opacity chip styles");
});

test("the bar's Conversation is collapsed by default and opens for an error turn, so a role=alert is never hidden", () => {
  const src = readFileSync(new URL("../OfficeScreen.tsx", import.meta.url), "utf8");
  assert.match(src, /<details className="of-conversation" open=\{turnsList\.some\(\(turn\) => turn\.error !== null\)\}>/);
  assert.doesNotMatch(src, /<details className="of-conversation" open>/, "not open unconditionally");
});

test("the room lifts while the bar covers the bottom, through the camera's projection, and a portrait window widens the vertical field", () => {
  const scene = readFileSync(new URL("../office-scene.ts", import.meta.url), "utf8");
  assert.match(scene, /camera\.setViewOffset\(viewWidth, viewHeight, 0, lift, viewWidth, viewHeight\)/);
  assert.match(scene, /const next = covered \? Math\.round\(Math\.min\(\(covered\.bottom - covered\.top\) \* 0\.6, viewHeight \* 0\.2\)\) : 0;/);
  assert.match(scene, /applyLift\(covered\);\s*renderer\.render\(scene, camera\);\s*updateLabels\(covered\);/, "the lift is applied before the render, so the frame and the chips agree");
  assert.match(scene, /camera\.fov = camera\.aspect < 1 \?/);
  assert.match(scene, /rectContainsPoint\(covered, p\.viewX, p\.viewY\)/);
});

test("the chip name ellipsises at 160px, the edge rings use normal blending on the transparent void, and the dark void is navy-black", () => {
  const css = readFileSync(new URL("../office.css", import.meta.url), "utf8");
  const scene = readFileSync(new URL("../office-scene.ts", import.meta.url), "utf8");
  assert.match(css, /\.of-chip-name \{ display: inline-block; max-width: 160px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;/);
  assert.match(scene, /opacity: 0\.9, depthWrite: false, blending: THREE\.NormalBlending/);
  assert.match(css, /:root:not\(\[data-theme="light"\]\) \.of-stage \{ background: [^}]*var\(--tok-color-body\) 70%[^}]*var\(--tok-color-body\) 72%/);
  assert.match(scene, /const edgeRing = new THREE\.Mesh\(/);
});
