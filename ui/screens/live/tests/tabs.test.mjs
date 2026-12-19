// The Duet section's tabs (LiveTabs.tsx): Meeting capture records a meeting, Agent meeting is the status meeting, Hub Agent is the Hub surface.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bundleDir } from "../../../../desktop/scripts/test-outdir.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../../../..");
const req = createRequire(join(REPO, "desktop/package.json"));
const h = req("react").createElement;
const html = req("react-dom/server").renderToStaticMarkup;
let M;
before(async () => {
  const { build } = req("esbuild");
  const outfile = join(bundleDir("live-tabs"), "tabs.mjs");
  await build({ entryPoints: [join(HERE, "../LiveTabs.tsx")], outfile, bundle: true, format: "esm", platform: "node", packages: "external", jsx: "automatic", logLevel: "silent" });
  M = await import(pathToFileURL(outfile).href);
});

const online = () => h("p", null, "capture screen");

test("Meeting capture is the first tab; Agent meeting is not mounted until it is opened", () => {
  let calls = 0;
  const out = html(h(M.LiveTabs, { online: online(), agent: () => { calls += 1; return h("p", null, "agent body"); } }));
  assert.match(out, /role="tablist"/);
  assert.match(out, /id="lv-tab-online"[^>]*aria-selected="true"/);
  assert.match(out, /id="lv-tab-agent"[^>]*aria-selected="false"/);
  assert.match(out, /capture screen/);
  assert.doesNotMatch(out, /agent body/);
  assert.equal(calls, 0);
  assert.match(out, /id="lv-panel-agent"[^>]*hidden/);
  assert.doesNotMatch(out, /id="lv-panel-online"[^>]*hidden/);
});

test("opening Agent keeps the Online panel mounted and hidden, so a capture keeps running", () => {
  const seen = [];
  const out = html(h(M.LiveTabs, { initialTab: "agent", online: online(), agent: (visible) => { seen.push(visible); return h("p", null, "agent meeting"); } }));
  assert.match(out, /id="lv-tab-agent"[^>]*aria-selected="true"/);
  assert.match(out, /id="lv-tab-online"[^>]*aria-selected="false"/);
  assert.match(out, /id="lv-panel-online"[^>]*hidden[^>]*>.*capture screen/s);
  assert.match(out, /agent meeting/);
  assert.deepEqual(seen, [true]);
  assert.doesNotMatch(out, /id="lv-panel-agent"[^>]*hidden/);
});

test("Hub is a third tab and mounts only when opened", () => {
  const out = html(h(M.LiveTabs, { online: online(), hub: () => h("p", null, "hub agent") }));
  assert.match(out, /id="lv-tab-hub"[^>]*aria-selected="false"/);
  assert.match(out, /id="lv-panel-hub"[^>]*hidden/);
  assert.doesNotMatch(out, /hub agent/);
  const open = html(h(M.LiveTabs, { online: online(), initialTab: "hub", hub: () => h("p", null, "hub agent") }));
  assert.match(open, /id="lv-tab-hub"[^>]*aria-selected="true"/);
  assert.match(open, /id="lv-tab-online"[^>]*aria-selected="false"/);
  assert.match(open, /hub agent/);
});

test("Hub works without Online (SSH server mode)", () => {
  const out = html(h(M.LiveTabs, { agent: null, hub: () => h("p", null, "hub agent") }));
  assert.doesNotMatch(out, /lv-tab-online/);
  assert.match(out, /id="lv-tab-hub"[^>]*aria-selected="true"/);
  assert.match(out, /hub agent/);
});

test("without the agent meeting there is no Agent tab and Online is shown", () => {
  const out = html(h(M.LiveTabs, { initialTab: "agent", online: online(), agent: null }));
  assert.doesNotMatch(out, /lv-tab-agent|lv-panel-agent/);
  assert.match(out, /id="lv-tab-online"[^>]*aria-selected="true"/);
  assert.doesNotMatch(out, /id="lv-panel-online"[^>]*hidden/);
  assert.match(out, /capture screen/);
});

test("the Duet workspace uses a vertical sidebar with the mode tabs", () => {
  const out = html(h(M.LiveTabs, {
    online: online(),
    agent: () => h("p", null, "agent body"),
    hub: () => h("p", null, "hub body"),
    sessions: () => h("p", { className: "session-test" }, "recent session"),
  }));
  assert.match(out, /class="lv-section lv-shell"/);
  assert.match(out, /class="lv-sidebar"/);
  assert.match(out, /aria-orientation="vertical"/);
  assert.match(out, /class="lv-duet-title">Duet</);
  assert.match(out, /class="session-test">recent session/);
  assert.doesNotMatch(out, /class="lv-duet-head"/, "the old masthead is gone");
});

test("the sessions slot is only shown when Hub Agent is available", () => {
  const out = html(h(M.LiveTabs, { online: online(), sessions: () => h("p", null, "recent session") }));
  assert.doesNotMatch(out, /recent session/);
});

test("AI Office is a Duet tab between Agent meeting and Hub Agent and mounts only when opened", () => {
  const out = html(h(M.LiveTabs, {
    online: online(),
    agent: () => h("p", null, "agent body"),
    office: () => h("p", null, "office body"),
    hub: () => h("p", null, "hub body"),
  }));
  assert.match(out, /id="lv-tab-agent"[^>]*>.*Agent meeting/s);
  assert.match(out, /id="lv-tab-office"[^>]*aria-selected="false"/);
  assert.match(out, /id="lv-tab-hub"[^>]*>.*Hub Agent/s);
  assert.doesNotMatch(out, /office body/);
  assert.match(out, /id="lv-panel-office"[^>]*hidden/);
});

test("the office is absent when the Agent meeting is absent", () => {
  const out = html(h(M.LiveTabs, { online: online(), agent: null, office: null }));
  assert.doesNotMatch(out, /lv-tab-office|lv-panel-office/);
});

test("the office is absent when only the office renderer is supplied", () => {
  const out = html(h(M.LiveTabs, { online: online(), agent: null, office: () => h("p", null, "office body") }));
  assert.doesNotMatch(out, /lv-tab-office|lv-panel-office|office body/);
});

test("opening the AI Office mounts it once and hands it the Agent meeting actions", () => {
  const seen = [];
  const out = html(h(M.LiveTabs, {
    online: online(),
    initialTab: "office",
    agent: () => h("p", null, "agent body"),
    office: (visible, actions) => {
      seen.push([visible, typeof actions.openAgent, typeof actions.startAgent]);
      return h("p", null, "office body");
    },
  }));
  assert.match(out, /id="lv-tab-office"[^>]*aria-selected="true"/);
  assert.match(out, /id="lv-panel-office"[^>]*>.*office body/s);
  assert.deepEqual(seen, [[true, "function", "function"]]);
});

test("the office start action opens the Agent tab and raises the start request; opening it does not start", () => {
  const src = readFileSync(new URL("../LiveTabs.tsx", import.meta.url), "utf8");
  assert.match(src, /const \[startRequest, setStartRequest\] = useState\(0\)/);
  assert.match(src, /const startAgent = \(\) => \{[\s\S]*?choose\("agent"\)[\s\S]*?setStartRequest\(\(n\) => n \+ 1\)/);
  assert.match(src, /agent\(shown === "agent", \{ startRequest, command, onStatus: reportMeeting \}\)/);
  assert.doesNotMatch(src, /startRequestSeen|subscribeAgents/, "the tab only carries the request; the meeting consumes it");
});

test("Live lazy-loads the AI Office with the shared meeting task and gates it with Agent meeting", () => {
  const src = readFileSync(new URL("../index.tsx", import.meta.url), "utf8");
  assert.match(src, /const AgentOffice = lazy\(\(\) => import\("\.\/Office\.tsx"\)\)/);
  assert.match(src, /createOfficeDeps\(run, shellCore\)/);
  assert.match(src, /registeredProjectId\(shellCore, root\)/);
  assert.match(src, /office=\{agentOn \? officePanel : null\}/);
  assert.match(src, /agent=\{agentOn \? agentPanel : null\}/);
});

test("the office start request is passed through Meeting to MeetingScreen and starts once through the ref effect", () => {
  const live = readFileSync(new URL("../index.tsx", import.meta.url), "utf8");
  const meeting = readFileSync(new URL("../../meeting/index.tsx", import.meta.url), "utf8");
  const screen = readFileSync(new URL("../../meeting/MeetingScreen.tsx", import.meta.url), "utf8");
  assert.match(live, /<AgentMeeting[\s\S]*?startRequest=\{startRequest\}/);
  assert.match(meeting, /startRequest\?: number/);
  assert.match(meeting, /<MeetingScreen[\s\S]*?startRequest=\{startRequest\}/);
  assert.match(screen, /startRequest\?: number/);
  assert.match(screen, /const startRequestSeen = useRef\(0\)/);
  assert.match(screen, /const next = takeStartRequest\(startRequestSeen\.current, startRequest \?\? 0, active, projectRoot, chat\.phase, autoBusy, saved\?\.state === "saving"\);/);
  assert.match(screen, /startRequestSeen\.current = next\.seen;/);
  assert.match(screen, /if \(next\.start === "new"\) dispatch\(\{ type: "reset" \}\);/);
  assert.match(screen, /startRef\.current\(\);/);
});

test("the office control sends a command without switching tabs, and the meeting status comes back to the office", () => {
  const src = readFileSync(new URL("../LiveTabs.tsx", import.meta.url), "utf8");
  const control = src.match(/const control = \(kind: MeetingCommandKind\) => (.*);/);
  assert.ok(control, "the office control is one line");
  assert.match(control[1], /setCommand\(/);
  assert.doesNotMatch(control[1], /choose\(|setTab\(/, "a control command never switches the tab");
  assert.match(src, /const reportMeeting = useCallback\(\(status: MeetingStatus\) => setMeetingStatus\(status\), \[\]\);/, "the status callback is stable, so the meeting does not re-report in a loop");
  assert.match(src, /officeView\(shown === "office", \{ openAgent, startAgent, meeting: meetingStatus, control \}\)/);
});

test("the office receives the meeting status and a control function, and starts nothing when only controlling", () => {
  const seen = [];
  html(h(M.LiveTabs, {
    online: online(),
    initialTab: "office",
    agent: () => h("p", null, "agent body"),
    office: (visible, actions) => {
      seen.push([actions.meeting, typeof actions.control]);
      return h("p", null, "office body");
    },
  }));
  assert.deepEqual(seen, [[null, "function"]], "no meeting is reported until the Agent meeting mounts and reports");
});
