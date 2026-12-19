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

test("the dashboard canvases draw only roster, status, selection and the selected agent's real card data", () => {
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
  assert.match(src, /selected\.source/);
  assert.match(src, /selected\.template/);
  assert.match(src, /selected\.question/);
  assert.match(src, /selected\.answer/);
  assert.match(src, /selected\.skill/);
  assert.match(src, /selected\.status/);
  assert.doesNotMatch(src, /\b(revenue|pipeline|profit|sales|ARR|MRR)\b/i, "no invented financial metrics");
});

test("the wall screens are sized to their canvases, on an arc, and the selected screen is the largest", () => {
  const src = sceneSrc();
  assert.match(src, /const ARC_RADIUS = 9\.2;/);
  assert.match(src, /const DASHBOARD_Y = 2\.7;/);
  assert.match(src, /canvas: \{ width: 980, height: 640 \} \}/, "the selected screen has the largest canvas");
  assert.match(src, /setDashboardFont\(ctx, 700, 130\)/, "the workstation count stays large");
  assert.match(src, /setDashboardFont\(ctx, 600, 48\)/, "the project status labels stay legible at the minimum stage");
  assert.match(src, /screen\.rotation\.y = -spec\.angle;/, "each screen faces the room's centre");
  assert.match(src, /screen\.rotation\.x = 0\.05;/, "a slight tilt toward the camera");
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


test("the dark room is a neon command room and the daylight room keeps its bright palette, with every new key in both themes", () => {
  const src = sceneSrc();
  for (const key of ["trim", "inlay", "seatEmpty", "seatAvailable", "seatSelected", "seatAnswering", "seatError"]) {
    assert.match(src, new RegExp(`${key}: 0x[0-9a-f]{6},`), `${key} is a palette value`);
    assert.match(src, new RegExp(`${key}: c\\(colors\\.${key}\\)`), `${key} is read into the palette`);
  }
  assert.match(src, /rimColor: 0x2fd6ff,/);
  assert.match(src, /rimColor: 0xffffff,/);
  assert.match(src, /glowScale: 1,\s*neon: true,/, "dark is the full neon treatment");
  assert.match(src, /glowScale: 0\.55,\s*neon: false,/, "daylight rings are softer");
  assert.match(src, /new THREE\.DirectionalLight\(themeSpec\.rimColor, themeSpec\.rimIntensity\)/);
});

test("the seat rings and the name chips are built from the real status with no post-processing and no new textures", () => {
  const src = sceneSrc();
  assert.match(src, /const look = seatRingLook\(status, selected\);/);
  assert.match(src, /slot\.seatRingMaterial\.opacity = look\.ring \* themeSpec\.glowScale;/);
  assert.match(src, /slot\.seatHalo\.visible = look\.halo > 0;/);
  assert.match(src, /slot\.chipName\.textContent = chip\.name;/, "agent names are set as text, never as markup");
  assert.match(src, /label\.append\(chipDot, chipName, chipState\);/);
  assert.doesNotMatch(src, /innerHTML|insertAdjacentHTML/, "no markup from data");
  assert.doesNotMatch(src, /EffectComposer|UnrealBloomPass|postprocessing/, "no post-processing pipeline");
  assert.equal((src.match(/new THREE\.CanvasTexture\(/g) ?? []).length, 1, "only the dashboard wall uses a texture, so dispose stays complete");
  assert.match(src, /AdditiveBlending: number;/);
  assert.match(src, /blending: themeSpec\.neon \? THREE\.AdditiveBlending : THREE\.NormalBlending/);
});

test("the answering pulse runs only with motion allowed; under reduced motion the rings stay static and brighter", () => {
  const src = sceneSrc();
  assert.match(src, /if \(!reduceMotion\) animateAnswering\(performance\.now\(\)\);/);
  assert.match(src, /slot\.seatRingMaterial\.opacity = Math\.min\(1, 0\.95 \* pulse\) \* themeSpec\.glowScale;/);
});

test("the name label is absolutely placed inside the stage layer, never fixed to the page", () => {
  const src = sceneSrc();
  assert.match(src, /const labelStyle = \["position:absolute", "left:0", "top:0", "display:none"/);
  assert.doesNotMatch(src, /"position:fixed"/);
});
