import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DEFAULT_AGENTS } from "../../meeting/agents.ts";
import { OFFICE_DESKS, officeDashboardSummary, officeDesks } from "../office-model.ts";
import { createOfficeScene, prefersReducedMotion, webglAvailable } from "../office-scene.ts";

const sceneSrc = () => readFileSync(new URL("../office-scene.ts", import.meta.url), "utf8");
const idleState = () => ({
  desks: officeDesks(DEFAULT_AGENTS),
  selectedId: null,
  answering: new Set(),
  statuses: {},
  summary: officeDashboardSummary({ project: "demo", agents: DEFAULT_AGENTS, selectedId: null }),
});

test("the office scene reports WebGL availability without throwing", () => {
  assert.equal(webglAvailable({ getContext: () => ({}) }), true);
  assert.equal(webglAvailable({ getContext: () => null }), false);
  assert.equal(webglAvailable({ getContext: () => { throw new Error("no context"); } }), false);
});

test("reduced motion is read from the OS preference without throwing", () => {
  const queries = [];
  assert.equal(prefersReducedMotion((query) => {
    queries.push(query);
    return { matches: true };
  }), true);
  assert.deepEqual(queries, ["(prefers-reduced-motion: reduce)"]);
  assert.equal(prefersReducedMotion(() => ({ matches: false })), false);
  assert.equal(prefersReducedMotion(() => null), false);
  assert.equal(prefersReducedMotion(() => { throw new Error("matchMedia failed"); }), false);
  assert.equal(prefersReducedMotion(), false);
});

test("WebGL availability falls back from webgl2 to webgl", () => {
  const requested = [];
  const canvas = {
    getContext: (name) => {
      requested.push(name);
      return name === "webgl" ? {} : null;
    },
  };
  assert.equal(webglAvailable(canvas), true);
  assert.deepEqual(requested, ["webgl2", "webgl"]);
});

test("the office scene declines to start without WebGL", () => {
  const scene = createOfficeScene(
    { getContext: () => null },
    idleState(),
    { select() {}, addAgent() {} },
  );
  assert.equal(scene, null);
});

test("the scene's overlay labels use their own class and disposal releases the WebGL context", () => {
  const src = sceneSrc();
  assert.match(src, /label\.className = "of-scene-label"/);
  assert.doesNotMatch(src, /label\.className = "of-label"/);
  assert.match(src, /label\.style\.cssText = labelStyle;/);
  assert.match(src, /"position:absolute;inset:0;overflow:hidden;pointer-events:none;z-index:1;"/, "the label layer is inside the stage, not the page");
  assert.doesNotMatch(src, /document\.body\.appendChild\(labelLayer\)/);
  assert.match(src, /host\.appendChild\(labelLayer\)/);
  assert.doesNotMatch(src, /"border:1px solid transparent"/, "state borders must come from office.css, not inline");
  assert.doesNotMatch(src, /"box-shadow:/, "state glow must come from office.css, not inline");
  assert.match(src, /forceContextLoss\(\): void;/);
  assert.match(src, /renderer\.dispose\(\);\s*renderer\.forceContextLoss\(\);/);
});

test("the scene builds one oval command table, a glowing floor ring and a three-panel dashboard wall", () => {
  const src = sceneSrc();
  assert.match(src, /room\.name = "office-room"/);
  assert.match(src, /name = "office-command-table"/);
  assert.match(src, /name = "office-floor-ring"/);
  assert.match(src, /name = "office-dashboard-wall"/);
  assert.match(src, /office-dashboard-panel-\$\{/);
  assert.match(src, /new THREE\.CanvasTexture\(canvas\)/);
  assert.match(src, /getContext\("2d"\)/);
  assert.doesNotMatch(src, /name = `office-desk-\$\{/);
  assert.match(src, /OFFICE_DESKS/);
});

test("workstation avatars, monitors and hitboxes follow the oval seat positions", () => {
  const src = sceneSrc();
  assert.match(src, /name = `office-workstation-\$\{desk\.index\}`/);
  assert.match(src, /name = `office-avatar-\$\{desk\.index\}`/);
  assert.match(src, /name = `office-seat-hitbox-\$\{desk\.index\}`/);
  assert.match(src, /group\.position\.set\(desk\.x, 0, desk\.z\)/);
  assert.match(src, /group\.rotation\.y = desk\.rotation/);
  assert.match(src, /callbacks\.addAgent\(\)/);
  assert.match(src, /callbacks\.select\(agent\.id\)/);
});

test("the room shell, table and dashboard wall occlude workstations behind them", () => {
  const src = sceneSrc();
  assert.match(src, /const occluders: Object3DLike\[\] = \[room, table, dashboard\.group\];/);
  const pick = src.slice(src.indexOf("function pick("), src.indexOf("function statusFor("));
  assert.match(pick, /intersectObjects\(\[\.\.\.workstationTargets, \.\.\.occluders\], true\)/);
  assert.match(pick, /const first = hits\[0\];/);
  assert.match(pick, /return first \? findSlot\(first\.object\) : null;/);
  assert.doesNotMatch(pick, /for \(const hit of hits\)/, "a table hit must not pass through to the next seat");
});

test("the scene has a neon dark room and a daylight light room", () => {
  const src = sceneSrc();
  assert.match(src, /SCENE_PALETTES/);
  assert.match(src, /dark:\s*\{/);
  assert.match(src, /light:\s*\{/);
  assert.match(src, /theme: OfficeThemeMode/);
});

test("the dashboard canvases draw only roster, status, selection and skill data", () => {
  const src = sceneSrc();
  for (const field of ["summary.project", "summary.occupied", "summary.capacity", "summary.available", "summary.answering", "summary.error"]) {
    assert.ok(src.includes(field), `dashboard reads ${field}`);
  }
  assert.match(src, /summary\.roster/);
  assert.match(src, /roster\.length/);
  assert.match(src, /agent\.name/);
  assert.match(src, /agent\.status/);
  assert.match(src, /summary\.selected/);
  assert.match(src, /selected\.name/);
  assert.match(src, /selected\.focus/);
  assert.match(src, /selected\.skill/);
  assert.match(src, /selected\.status/);
  assert.doesNotMatch(src, /\b(revenue|pipeline|profit|sales|ARR|MRR)\b/i, "no invented financial metrics");
});

test("the dashboard canvases are sized and typed for the smallest stage height", () => {
  const src = sceneSrc();
  assert.match(src, /DASHBOARD_SIDE_WIDTH = 4\.15/);
  assert.match(src, /DASHBOARD_CENTER_WIDTH = 5/);
  assert.match(src, /DASHBOARD_HEIGHT = 2\.4/);
  assert.match(src, /DASHBOARD_CANVAS_SIDE = \{ width: 768, height: 444 \}/);
  assert.match(src, /DASHBOARD_CANVAS_CENTER = \{ width: 925, height: 444 \}/);
  assert.match(src, /setDashboardFont\(ctx, 700, 130\)/, "the workstation count stays large");
  assert.match(src, /setDashboardFont\(ctx, 600, 48\)/, "the project status labels stay legible at the minimum stage");
  assert.match(src, /setDashboardFont\(ctx, 700, 64\)/, "the project status counts stay legible at the minimum stage");
  assert.match(src, /setDashboardFont\(ctx, 700, 86\)/, "the selected agent name stays large");
  assert.match(src, /setDashboardFont\(ctx, 700, 62\)/, "the selected agent status stays large");
  assert.doesNotMatch(src, /setDashboardFont\(ctx, 600, 24\)/, "the old tiny project status labels are gone");
});

test("the wall roster reflows for up to eight agents and shows each real status word", () => {
  const src = sceneSrc();
  assert.match(src, /function paintRosterPanel\(/);
  assert.match(src, /const columns = count <= 2 \? 1 : 2;/);
  assert.match(src, /const rows = Math\.max\(1, Math\.ceil\(count \/ columns\)\);/);
  assert.match(src, /const rowHeight = \(height - gridTop - bottomPadding\) \/ rows;/);
  assert.match(src, /const nameSize = Math\.min\(50, Math\.max\(26, rowHeight \* 0\.48\)\);/);
  assert.match(src, /const statusSize = Math\.min\(38, Math\.max\(24, rowHeight \* 0\.48\)\);/);
  assert.match(src, /STATUS_TEXT\[agent\.status\]/);
  assert.match(src, /fitDashboardText\(ctx, agent\.name, colWidth - 32\)/);
});

test("agent status reaches the monitor glow, the answering orb and the labels", () => {
  const src = sceneSrc();
  assert.match(src, /palette\.answering/);
  assert.match(src, /palette\.error/);
  assert.match(src, /dataset\.status = status/);
  assert.match(src, /status === "answering"/);
  assert.match(src, /status === "error"/);
});

test("theme changes recreate the scene without a second renderer dependency", () => {
  const screen = readFileSync(new URL("../OfficeScreen.tsx", import.meta.url), "utf8");
  assert.match(screen, /officeSceneTheme\(/);
  assert.match(screen, /MutationObserver/);
  assert.match(screen, /attributeFilter:\s*\["data-theme"\]/);
  assert.match(screen, /}, \[active, theme, sceneRetry\]\);/);
  assert.match(screen, /createOfficeScene\(canvas, sceneStateRef\.current, \{[\s\S]*?\}, theme\)/);
});

test("the console shift uses the camera's view offset for both the room and picking, is reset on resize and dispose, and hides labels under the console", () => {
  const src = sceneSrc();
  assert.match(src, /camera\.setViewOffset\(viewWidth, viewHeight, viewShift, 0, viewWidth, viewHeight\)/);
  assert.match(src, /else camera\.clearViewOffset\(\);/);
  assert.match(src, /function resize\(\): void \{[\s\S]*?applyViewOffset\(\);[\s\S]*?\}/, "a resize reapplies the shift");
  assert.match(src, /camera\.clearViewOffset\(\);\s*obstruction = null;/, "dispose resets the view and the obstruction");
  assert.match(src, /raycaster\.setFromCamera\(pointer, camera\);/, "picking reads the same shifted projection");
  assert.match(src, /rectContainsPoint\(obstruction, x, y\)/);
  assert.match(src, /return \{ update, resize, setConsoleWidth, setObstruction, dispose \};/);
});
