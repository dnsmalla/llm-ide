// The AI Office's constrained Three.js scene: one oval command table, eight workstations around it
// and a three-panel dashboard wall behind. It only presents state; the screen owns the roster, the
// selected agent, the ask flow and the accessible 2D list. The room has two looks selected from the
// app's `data-theme` by the screen: the neon dark room and the daylight office.
import {
  OFFICE_DESKS,
  OFFICE_SEAT_ORBIT,
  OFFICE_TABLE,
  type OfficeAgentStatus,
  type OfficeDashboardSummary,
  type OfficeDeskEntry,
  type OfficeThemeMode,
} from "./office-model.ts";

// @types/three is not a desktop dependency (the bundled Three package ships no declarations) and
// this task adds none. These are the few structural types the scene uses; the runtime module is
// resolved and bundled by Vite through the desktop alias. Keeping the surface explicit also keeps
// this module loadable by plain Node, which has no resolver path for desktop/node_modules.
interface Vector3Like {
  x: number;
  y: number;
  z: number;
  set(x: number, y: number, z: number): this;
  setScalar(value: number): this;
  project(camera: PerspectiveCameraLike): this;
}
interface Vector2Like { x: number; y: number }
interface ColorLike {
  clone(): ColorLike;
  copy(color: ColorLike): this;
  lerp(color: ColorLike, alpha: number): this;
  setStyle(style: string): this;
}
interface TextureLike {
  needsUpdate: boolean;
  colorSpace?: string;
  dispose(): void;
}
interface MaterialLike { dispose(): void }
interface MeshStandardMaterialLike extends MaterialLike {
  color: ColorLike;
  emissive: ColorLike;
  emissiveIntensity: number;
}
interface MeshBasicMaterialLike extends MaterialLike {
  color: ColorLike;
  map?: TextureLike;
}
interface BufferGeometryLike { dispose(): void }
interface RotationLike { x: number; y: number; z: number }
interface Object3DLike {
  name: string;
  visible: boolean;
  parent: Object3DLike | null;
  position: Vector3Like;
  rotation: RotationLike;
  scale: Vector3Like;
  userData: Record<string, unknown>;
  add(...objects: Object3DLike[]): this;
}
interface GroupLike extends Object3DLike {}
interface MeshLike extends Object3DLike {
  geometry: BufferGeometryLike;
  material: MaterialLike | MaterialLike[];
}
interface SceneLike {
  add(...objects: Object3DLike[]): this;
  traverse(callback: (object: Object3DLike) => void): void;
  clear(): this;
}
interface PerspectiveCameraLike extends Object3DLike {
  aspect: number;
  updateProjectionMatrix(): void;
  lookAt(x: number, y: number, z: number): void;
}
interface WebGLRendererLike {
  setClearColor(color: number, alpha: number): void;
  setPixelRatio(ratio: number): void;
  setSize(width: number, height: number, updateStyle?: boolean): void;
  render(scene: SceneLike, camera: PerspectiveCameraLike): void;
  dispose(): void;
  forceContextLoss(): void;
}
interface OrbitControlsLike {
  target: Vector3Like;
  enablePan: boolean;
  enableDamping: boolean;
  dampingFactor: number;
  rotateSpeed: number;
  zoomSpeed: number;
  minDistance: number;
  maxDistance: number;
  minPolarAngle: number;
  maxPolarAngle: number;
  minAzimuthAngle: number;
  maxAzimuthAngle: number;
  update(): void;
  addEventListener(type: "change", listener: () => void): void;
  removeEventListener(type: "change", listener: () => void): void;
  dispose(): void;
}
type OrbitControlsConstructor = new (camera: PerspectiveCameraLike, domElement: HTMLCanvasElement) => OrbitControlsLike;
interface RaycasterLike {
  setFromCamera(coords: Vector2Like, camera: PerspectiveCameraLike): void;
  intersectObjects(objects: Object3DLike[], recursive?: boolean): Array<{ object: Object3DLike }>;
}
interface ThreeApi {
  WebGLRenderer: new (parameters: { canvas: HTMLCanvasElement; antialias?: boolean; alpha?: boolean }) => WebGLRendererLike;
  Scene: new () => SceneLike;
  PerspectiveCamera: new (fov: number, aspect: number, near: number, far: number) => PerspectiveCameraLike;
  AmbientLight: new (color: number, intensity: number) => Object3DLike;
  DirectionalLight: new (color: number, intensity: number) => Object3DLike;
  Group: new () => GroupLike;
  Mesh: new (geometry: BufferGeometryLike, material: MaterialLike) => MeshLike;
  PlaneGeometry: new (width: number, height: number) => BufferGeometryLike;
  BoxGeometry: new (width: number, height: number, depth: number) => BufferGeometryLike;
  CylinderGeometry: new (radiusTop: number, radiusBottom: number, height: number, radialSegments: number) => BufferGeometryLike;
  SphereGeometry: new (radius: number, widthSegments: number, heightSegments: number) => BufferGeometryLike;
  RingGeometry: new (innerRadius: number, outerRadius: number, thetaSegments: number) => BufferGeometryLike;
  CanvasTexture: new (canvas: HTMLCanvasElement) => TextureLike;
  MeshStandardMaterial: new (parameters: {
    color: ColorLike;
    roughness?: number;
    metalness?: number;
    emissive?: ColorLike;
    emissiveIntensity?: number;
  }) => MeshStandardMaterialLike;
  MeshBasicMaterial: new (parameters: {
    color: ColorLike;
    map?: TextureLike;
    transparent?: boolean;
    opacity?: number;
    depthWrite?: boolean;
  }) => MeshBasicMaterialLike;
  Color: new (value?: number | string) => ColorLike;
  Vector2: new () => Vector2Like;
  Vector3: new () => Vector3Like;
  Raycaster: new () => RaycasterLike;
}

export interface OfficeSceneState {
  desks: readonly OfficeDeskEntry[];
  selectedId: string | null;
  answering: ReadonlySet<string>;
  /** Per-agent status; absent entries count as available. */
  statuses: Readonly<Record<string, OfficeAgentStatus>>;
  /** The only numbers the dashboard wall may draw. */
  summary: OfficeDashboardSummary;
}

export interface OfficeSceneCallbacks {
  select(agentId: string | null): void;
  addAgent(): void;
  /** Called once when the WebGL context is lost, so the screen can fall back to its 2D roster. */
  onUnavailable?(): void;
}

export interface OfficeScene {
  update(state: OfficeSceneState): void;
  resize(): void;
  dispose(): void;
}

/** The scene's only WebGL probe. It never throws: a missing context is just the 2D fallback. */
export function webglAvailable(canvas: Pick<HTMLCanvasElement, "getContext">): boolean {
  try {
    const context = canvas.getContext("webgl2") ?? canvas.getContext("webgl");
    return context !== null && context !== undefined;
  } catch {
    return false;
  }
}

type MotionQuery = (query: string) => { matches: boolean } | null | undefined;

/** Whether the OS asks for less motion. The injected matcher keeps this testable under Node. */
export function prefersReducedMotion(
  match: MotionQuery | undefined = typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? (query) => window.matchMedia(query)
    : undefined,
): boolean {
  if (!match) return false;
  try {
    return match("(prefers-reduced-motion: reduce)")?.matches === true;
  } catch {
    return false;
  }
}

// Plain-Node tests import webglAvailable without desktop/node_modules on their resolver path. Load
// the browser-only renderer at module init; if it is unavailable, createOfficeScene returns null and
// the office screen shows its accessible roster instead. The lazy office chunk means Three is still
// absent from the Duet shell.
let threeModule: ThreeApi | null = null;
let orbitControlsClass: OrbitControlsConstructor | null = null;
try {
  // Casting the specifiers to string keeps TypeScript from resolving the desktop-only package;
  // TS strips the cast, leaving the exact literal Vite needs for its alias and lazy chunk.
  const [three, controls] = await Promise.all([
    import("three" as string) as Promise<ThreeApi>,
    import("three/examples/jsm/controls/OrbitControls.js" as string) as Promise<{ OrbitControls: OrbitControlsConstructor }>,
  ]);
  threeModule = three;
  orbitControlsClass = controls.OrbitControls;
} catch {
  threeModule = null;
  orbitControlsClass = null;
}

const ROOM_WIDTH = 13.6;
const ROOM_DEPTH = 9.4;
const ROOM_CENTER_Z = 0.6;
const BACK_Z = ROOM_CENTER_Z - ROOM_DEPTH / 2;
const WALL_HEIGHT = 3.8;
const TABLE_SURFACE_Y = 0.82;
const SEAT_LOCAL_Z = -0.08;
const KEYBOARD_LOCAL_Z = 0.68;
const MONITOR_LOCAL_Z = 0.84;
const LABEL_Y = 1.98;
const DASHBOARD_WIDTH = 3.85;
const DASHBOARD_HEIGHT = 1.925;
const DASHBOARD_Y = 2.46;
const DASHBOARD_XS = [-4.45, 0, 4.45];
const DASHBOARD_CANVAS = { width: 768, height: 384 };
const CAMERA = { fov: 38, x: 0, y: 8.7, z: 12.4, targetX: 0, targetY: 0.95, targetZ: -0.35 };
const MAX_PIXEL_RATIO = 1.5;

interface Palette {
  floor: ColorLike;
  wall: ColorLike;
  sideWall: ColorLike;
  table: ColorLike;
  tableBase: ColorLike;
  chair: ColorLike;
  leg: ColorLike;
  monitorBody: ColorLike;
  keyboard: ColorLike;
  screen: ColorLike;
  add: ColorLike;
  hover: ColorLike;
  selected: ColorLike;
  answering: ColorLike;
  error: ColorLike;
  accent: ColorLike;
  black: ColorLike;
  docs: ColorLike;
  code: ColorLike;
  graph: ColorLike;
  selfHeal: ColorLike;
  folder: ColorLike;
  floorGlow: ColorLike;
}

interface SceneThemeSpec {
  clear: number;
  ambientColor: number;
  ambientIntensity: number;
  sunColor: number;
  sunIntensity: number;
  fillColor: number;
  fillIntensity: number;
  colors: {
    floor: number;
    wall: number;
    sideWall: number;
    table: number;
    tableBase: number;
    chair: number;
    leg: number;
    monitorBody: number;
    keyboard: number;
    screen: number;
    add: number;
    hover: number;
    selected: number;
    answering: number;
    error: number;
    accent: number;
    docs: number;
    code: number;
    graph: number;
    selfHeal: number;
    folder: number;
    floorGlow: number;
  };
}

// Deep navy/black with cyan-blue glow for dark and midnight; pale daylight for light. These are the
// scene's own colours (not the reference's mock numbers): the dashboards draw only real state.
const SCENE_PALETTES: Record<OfficeThemeMode, SceneThemeSpec> = {
  dark: {
    clear: 0x050b16,
    ambientColor: 0xdcecff,
    ambientIntensity: 0.85,
    sunColor: 0xb8e0ff,
    sunIntensity: 2.25,
    fillColor: 0x4fa8ff,
    fillIntensity: 0.5,
    colors: {
      floor: 0x081426,
      wall: 0x0a1830,
      sideWall: 0x081326,
      table: 0xcf9358,
      tableBase: 0x1a2638,
      chair: 0x1c2b45,
      leg: 0x162033,
      monitorBody: 0x162238,
      keyboard: 0x2b3a55,
      screen: 0x0f2138,
      add: 0x8fdcff,
      hover: 0x4fd1ff,
      selected: 0x7fe3ff,
      answering: 0xffcf5c,
      error: 0xff6b81,
      accent: 0x5fd8ff,
      docs: 0x5fd8ff,
      code: 0x8b9bff,
      graph: 0x56e6a5,
      selfHeal: 0xff7a8a,
      folder: 0xffd166,
      floorGlow: 0x2ac7ff,
    },
  },
  light: {
    clear: 0xdfe9f2,
    ambientColor: 0xffffff,
    ambientIntensity: 1.35,
    sunColor: 0xfff2dc,
    sunIntensity: 2.4,
    fillColor: 0xdfeaf5,
    fillIntensity: 0.45,
    colors: {
      floor: 0xe3ebf2,
      wall: 0xf3f7fb,
      sideWall: 0xe9f0f6,
      table: 0xc98f58,
      tableBase: 0x9c8a6d,
      chair: 0xcfdae5,
      leg: 0x8494a5,
      monitorBody: 0x8f9baa,
      keyboard: 0xb3bfcc,
      screen: 0xd8ecf4,
      add: 0x1f7fa8,
      hover: 0x2a9dc4,
      selected: 0x1d86b0,
      answering: 0xc98512,
      error: 0xc0392b,
      accent: 0x2a86a8,
      docs: 0x2a86a8,
      code: 0x3b66c4,
      graph: 0x2e9d6b,
      selfHeal: 0xc0392b,
      folder: 0xb8860b,
      floorGlow: 0x5bb8da,
    },
  },
};

interface DashboardColors {
  background: string;
  border: string;
  title: string;
  text: string;
  muted: string;
  accent: string;
  track: string;
  grid: string;
  available: string;
  answering: string;
  error: string;
}

const DASHBOARD_THEMES: Record<OfficeThemeMode, DashboardColors> = {
  dark: {
    background: "#07131f",
    border: "#1d4b63",
    title: "#7fe3ff",
    text: "#e8fbff",
    muted: "#7fa7bd",
    accent: "#5fd8ff",
    track: "#122a3c",
    grid: "#16384c",
    available: "#56e6a5",
    answering: "#ffcf5c",
    error: "#ff7a8a",
  },
  light: {
    background: "#f6fafd",
    border: "#b8cddc",
    title: "#1c6f92",
    text: "#12283b",
    muted: "#5c7387",
    accent: "#1f7fa8",
    track: "#dbe8f1",
    grid: "#d7e4ee",
    available: "#24855b",
    answering: "#b27400",
    error: "#b3413a",
  },
};

const STATUS_TEXT: Record<OfficeAgentStatus, string> = { available: "Available", answering: "Answering", error: "Error" };

const DASHBOARD_FONT = 'system-ui, -apple-system, "Segoe UI", sans-serif';

/** Token colours are no longer the scene's paint; the two theme variants own their rooms. */
function readPalette(THREE: ThreeApi, mode: OfficeThemeMode): Palette {
  const c = (value: number): ColorLike => new THREE.Color(value);
  const colors = SCENE_PALETTES[mode].colors;
  return {
    floor: c(colors.floor),
    wall: c(colors.wall),
    sideWall: c(colors.sideWall),
    table: c(colors.table),
    tableBase: c(colors.tableBase),
    chair: c(colors.chair),
    leg: c(colors.leg),
    monitorBody: c(colors.monitorBody),
    keyboard: c(colors.keyboard),
    screen: c(colors.screen),
    add: c(colors.add),
    hover: c(colors.hover),
    selected: c(colors.selected),
    answering: c(colors.answering),
    error: c(colors.error),
    accent: c(colors.accent),
    black: c(0x000000),
    docs: c(colors.docs),
    code: c(colors.code),
    graph: c(colors.graph),
    selfHeal: c(colors.selfHeal),
    folder: c(colors.folder),
    floorGlow: c(colors.floorGlow),
  };
}

function readSourceColor(palette: Palette, source: string): ColorLike {
  switch (source) {
    case "docs": return palette.docs;
    case "code": return palette.code;
    case "graph": return palette.graph;
    case "selfHeal": return palette.selfHeal;
    case "folder": return palette.folder;
    default: return palette.accent;
  }
}

// ---- Dashboard canvas textures --------------------------------------------------------------
function setDashboardFont(ctx: CanvasRenderingContext2D, weight: number, size: number): void {
  ctx.font = `${weight} ${size}px ${DASHBOARD_FONT}`;
}

function fitDashboardText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let cut = text;
  while (cut.length > 0 && ctx.measureText(`${cut}…`).width > maxWidth) cut = cut.slice(0, -1).trimEnd();
  return `${cut}…`;
}

function dashboardStatusColor(colors: DashboardColors, status: OfficeAgentStatus): string {
  return status === "answering" ? colors.answering : status === "error" ? colors.error : colors.available;
}

function paintDashboardBase(panel: DashboardPanel, colors: DashboardColors): CanvasRenderingContext2D | null {
  const ctx = panel.ctx;
  if (!ctx) return null;
  const { width, height } = panel.canvas;
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = colors.background;
  ctx.fillRect(0, 0, width, height);
  ctx.strokeStyle = colors.border;
  ctx.lineWidth = 3;
  ctx.strokeRect(14, 14, width - 28, height - 28);
  ctx.fillStyle = colors.accent;
  ctx.fillRect(14, 14, width - 28, 6);
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  setDashboardFont(ctx, 700, 30);
  ctx.fillStyle = colors.title;
  return ctx;
}

function paintProjectPanel(panel: DashboardPanel, summary: OfficeDashboardSummary, colors: DashboardColors): void {
  const ctx = paintDashboardBase(panel, colors);
  if (!ctx) return;
  const { width, height } = panel.canvas;
  ctx.fillText("AI OFFICE", 48, 78);
  setDashboardFont(ctx, 700, 52);
  ctx.fillStyle = colors.text;
  ctx.fillText(fitDashboardText(ctx, summary.project, width - 96), 48, 158);
  setDashboardFont(ctx, 600, 24);
  ctx.fillStyle = colors.muted;
  ctx.fillText("WORKSTATIONS", 48, 218);
  setDashboardFont(ctx, 700, 88);
  ctx.fillStyle = colors.accent;
  ctx.fillText(`${summary.occupied} / ${summary.capacity}`, 48, 318);
  const barX = 48;
  const barY = height - 40;
  const barWidth = width - 96;
  const barHeight = 14;
  ctx.fillStyle = colors.track;
  ctx.fillRect(barX, barY, barWidth, barHeight);
  const fraction = summary.capacity > 0 ? Math.min(1, summary.occupied / summary.capacity) : 0;
  ctx.fillStyle = colors.accent;
  ctx.fillRect(barX, barY, barWidth * fraction, barHeight);
}

function paintStatusPanel(panel: DashboardPanel, summary: OfficeDashboardSummary, colors: DashboardColors): void {
  const ctx = paintDashboardBase(panel, colors);
  if (!ctx) return;
  const { width } = panel.canvas;
  ctx.fillText("TEAM STATUS", 48, 78);
  const rows: Array<{ label: string; count: number; color: string }> = [
    { label: STATUS_TEXT.available, count: summary.available, color: colors.available },
    { label: STATUS_TEXT.answering, count: summary.answering, color: colors.answering },
    { label: STATUS_TEXT.error, count: summary.error, color: colors.error },
  ];
  rows.forEach((row, index) => {
    const y = 152 + index * 80;
    ctx.fillStyle = row.color;
    ctx.beginPath();
    ctx.arc(64, y - 10, 12, 0, Math.PI * 2);
    ctx.fill();
    setDashboardFont(ctx, 600, 30);
    ctx.textAlign = "left";
    ctx.fillStyle = colors.text;
    ctx.fillText(row.label, 94, y);
    setDashboardFont(ctx, 700, 64);
    ctx.textAlign = "right";
    ctx.fillStyle = row.color;
    ctx.fillText(String(row.count), width - 48, y + 6);
    ctx.textAlign = "left";
    if (index < rows.length - 1) {
      ctx.strokeStyle = colors.grid;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(48, y + 28);
      ctx.lineTo(width - 48, y + 28);
      ctx.stroke();
    }
  });
}

function paintSelectedPanel(panel: DashboardPanel, summary: OfficeDashboardSummary, colors: DashboardColors): void {
  const ctx = paintDashboardBase(panel, colors);
  if (!ctx) return;
  const { width } = panel.canvas;
  ctx.fillText("SELECTED AGENT", 48, 78);
  const selected = summary.selected;
  if (!selected) {
    setDashboardFont(ctx, 700, 52);
    ctx.fillStyle = colors.text;
    ctx.fillText("No agent selected", 48, 176);
    setDashboardFont(ctx, 500, 28);
    ctx.fillStyle = colors.muted;
    ctx.fillText("Select a seat to focus an agent.", 48, 232);
    return;
  }
  setDashboardFont(ctx, 600, 22);
  ctx.fillStyle = colors.muted;
  ctx.fillText("AGENT", 48, 128);
  setDashboardFont(ctx, 700, 52);
  ctx.fillStyle = colors.text;
  ctx.fillText(fitDashboardText(ctx, selected.name, width - 96), 48, 182);
  setDashboardFont(ctx, 600, 22);
  ctx.fillStyle = colors.muted;
  ctx.fillText("FOCUS", 48, 228);
  setDashboardFont(ctx, 600, 32);
  ctx.fillStyle = colors.text;
  ctx.fillText(fitDashboardText(ctx, selected.focus, width - 96), 48, 270);
  const color = dashboardStatusColor(colors, selected.status);
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(64, 326, 12, 0, Math.PI * 2);
  ctx.fill();
  setDashboardFont(ctx, 700, 36);
  ctx.textAlign = "left";
  ctx.fillText(STATUS_TEXT[selected.status], 92, 338);
}

interface DashboardPanel {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D | null;
  texture: TextureLike;
}

interface DashboardWall {
  group: GroupLike;
  panels: DashboardPanel[];
}

function createDashboardWall(THREE: ThreeApi): DashboardWall {
  const group = new THREE.Group();
  group.name = "office-dashboard-wall";
  const panels: DashboardPanel[] = [];
  const geometry = new THREE.PlaneGeometry(DASHBOARD_WIDTH, DASHBOARD_HEIGHT);
  for (let index = 0; index < DASHBOARD_XS.length; index += 1) {
    const canvas = document.createElement("canvas");
    canvas.width = DASHBOARD_CANVAS.width;
    canvas.height = DASHBOARD_CANVAS.height;
    const ctx = canvas.getContext("2d");
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = "srgb";
    texture.needsUpdate = true;
    const material = new THREE.MeshBasicMaterial({ color: new THREE.Color(0xffffff), map: texture });
    const panel = new THREE.Mesh(geometry, material);
    panel.name = `office-dashboard-panel-${index}`;
    panel.position.set(DASHBOARD_XS[index], DASHBOARD_Y, BACK_Z + 0.04);
    group.add(panel);
    panels.push({ canvas, ctx, texture });
  }
  return { group, panels };
}

function paintDashboardPanels(panels: DashboardPanel[], summary: OfficeDashboardSummary, mode: OfficeThemeMode): void {
  const colors = DASHBOARD_THEMES[mode];
  if (panels[0]) paintProjectPanel(panels[0], summary, colors);
  if (panels[1]) paintStatusPanel(panels[1], summary, colors);
  if (panels[2]) paintSelectedPanel(panels[2], summary, colors);
  for (const panel of panels) panel.texture.needsUpdate = true;
}

interface WorkSlot {
  index: number;
  group: GroupLike;
  screenMaterial: MeshStandardMaterialLike;
  avatar: GroupLike;
  avatarMaterial: MeshStandardMaterialLike;
  orb: MeshLike;
  orbMaterial: MeshBasicMaterialLike;
  hoverPlane: MeshLike;
  selectionPlane: MeshLike;
  addMarker: GroupLike;
  label: HTMLDivElement;
  agent: OfficeDeskEntry["agent"];
  status: OfficeAgentStatus | null;
  answering: boolean;
}

export function createOfficeScene(
  canvas: HTMLCanvasElement,
  initial: OfficeSceneState,
  callbacks: OfficeSceneCallbacks,
  theme: OfficeThemeMode = "dark",
): OfficeScene | null {
  if (!webglAvailable(canvas)) return null;
  if (!threeModule || !orbitControlsClass) return null;
  if (typeof window === "undefined" || typeof document === "undefined" || !document.body) return null;
  const THREE = threeModule;
  const OrbitControls = orbitControlsClass;
  const reduceMotion = prefersReducedMotion();
  const themeSpec = SCENE_PALETTES[theme];

  let renderer: WebGLRendererLike;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  } catch {
    return null;
  }
  renderer.setClearColor(themeSpec.clear, 1);

  const palette = readPalette(THREE, theme);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(CAMERA.fov, 1, 0.1, 120);
  camera.position.set(CAMERA.x, CAMERA.y, CAMERA.z);
  camera.lookAt(CAMERA.targetX, CAMERA.targetY, CAMERA.targetZ);
  const controls = new OrbitControls(camera, canvas);
  controls.target.set(CAMERA.targetX, CAMERA.targetY, CAMERA.targetZ);
  controls.enablePan = false;
  // Reduced motion: no camera easing and no idle loop; the scene redraws on state/control changes.
  controls.enableDamping = !reduceMotion;
  controls.dampingFactor = 0.08;
  controls.rotateSpeed = 0.55;
  controls.zoomSpeed = 0.7;
  controls.minDistance = 9.5;
  controls.maxDistance = 18.5;
  controls.minPolarAngle = 0.58;
  controls.maxPolarAngle = 1.12;
  controls.minAzimuthAngle = -0.48;
  controls.maxAzimuthAngle = 0.48;
  controls.update();

  scene.add(new THREE.AmbientLight(themeSpec.ambientColor, themeSpec.ambientIntensity));
  const sun = new THREE.DirectionalLight(themeSpec.sunColor, themeSpec.sunIntensity);
  sun.position.set(5, 10, 7);
  scene.add(sun);
  const fill = new THREE.DirectionalLight(themeSpec.fillColor, themeSpec.fillIntensity);
  fill.position.set(-6, 6, 3);
  scene.add(fill);

  // ---- Room shell: floor, back wall, side walls ---------------------------------------------
  const room = new THREE.Group();
  room.name = "office-room";
  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(ROOM_WIDTH, ROOM_DEPTH),
    new THREE.MeshStandardMaterial({ color: palette.floor, roughness: 0.9, metalness: 0.08 }),
  );
  floor.rotation.x = -Math.PI / 2;
  floor.position.set(0, 0, ROOM_CENTER_Z);
  room.add(floor);
  const wall = new THREE.Mesh(
    new THREE.PlaneGeometry(ROOM_WIDTH, WALL_HEIGHT),
    new THREE.MeshStandardMaterial({ color: palette.wall, roughness: 0.96 }),
  );
  wall.position.set(0, WALL_HEIGHT / 2, BACK_Z);
  room.add(wall);
  const sideWallGeometry = new THREE.PlaneGeometry(ROOM_DEPTH, WALL_HEIGHT);
  const sideWallMaterial = new THREE.MeshStandardMaterial({ color: palette.sideWall, roughness: 0.96 });
  for (const side of [-1, 1]) {
    const sideWall = new THREE.Mesh(sideWallGeometry, sideWallMaterial);
    sideWall.position.set(side * (ROOM_WIDTH / 2), WALL_HEIGHT / 2, ROOM_CENTER_Z);
    sideWall.rotation.y = side < 0 ? Math.PI / 2 : -Math.PI / 2;
    room.add(sideWall);
  }
  scene.add(room);

  // ---- One oval command table and the glowing floor ring ------------------------------------
  const table = new THREE.Group();
  table.name = "office-command-table";
  table.position.set(OFFICE_TABLE.x, 0, OFFICE_TABLE.z);
  const tableTop = new THREE.Mesh(
    new THREE.CylinderGeometry(1, 1, 0.14, 64),
    new THREE.MeshStandardMaterial({ color: palette.table, roughness: 0.5, metalness: 0.06 }),
  );
  tableTop.scale.set(OFFICE_TABLE.radiusX, 1, OFFICE_TABLE.radiusZ);
  tableTop.position.y = TABLE_SURFACE_Y - 0.07;
  table.add(tableTop);
  const tableBase = new THREE.Mesh(
    new THREE.CylinderGeometry(1, 1.18, 0.7, 28),
    new THREE.MeshStandardMaterial({ color: palette.tableBase, roughness: 0.82, metalness: 0.12 }),
  );
  tableBase.scale.set(OFFICE_TABLE.radiusX * 0.32, 1, OFFICE_TABLE.radiusZ * 0.32);
  tableBase.position.y = 0.35;
  table.add(tableBase);
  scene.add(table);

  const floorRing = new THREE.Group();
  floorRing.name = "office-floor-ring";
  floorRing.position.set(OFFICE_TABLE.x, 0, OFFICE_TABLE.z);
  const ringGlow = new THREE.Mesh(
    new THREE.RingGeometry(0.94, 1, 96),
    new THREE.MeshBasicMaterial({ color: palette.floorGlow, transparent: true, opacity: 0.55, depthWrite: false }),
  );
  ringGlow.rotation.x = -Math.PI / 2;
  ringGlow.scale.set(OFFICE_SEAT_ORBIT.radiusX + 0.28, OFFICE_SEAT_ORBIT.radiusZ + 0.28, 1);
  ringGlow.position.y = 0.012;
  floorRing.add(ringGlow);
  const ringHalo = new THREE.Mesh(
    new THREE.RingGeometry(0.82, 1, 96),
    new THREE.MeshBasicMaterial({ color: palette.floorGlow, transparent: true, opacity: 0.1, depthWrite: false }),
  );
  ringHalo.rotation.x = -Math.PI / 2;
  ringHalo.scale.set(OFFICE_SEAT_ORBIT.radiusX + 0.38, OFFICE_SEAT_ORBIT.radiusZ + 0.38, 1);
  ringHalo.position.y = 0.011;
  floorRing.add(ringHalo);
  scene.add(floorRing);

  // ---- Three large dashboard panels on the back wall ----------------------------------------
  const dashboard = createDashboardWall(THREE);
  scene.add(dashboard.group);
  let dashboardKey = "";
  function refreshDashboard(summary: OfficeDashboardSummary): void {
    const key = JSON.stringify(summary);
    if (key === dashboardKey) return;
    dashboardKey = key;
    paintDashboardPanels(dashboard.panels, summary, theme);
  }

  // ---- Shared workstation/avatar geometry and materials -------------------------------------
  const geometry = {
    chairSeat: new THREE.BoxGeometry(0.44, 0.07, 0.44),
    chairBack: new THREE.BoxGeometry(0.44, 0.58, 0.07),
    chairPost: new THREE.CylinderGeometry(0.045, 0.045, 0.42, 6),
    monitorBase: new THREE.BoxGeometry(0.34, 0.03, 0.2),
    monitorNeck: new THREE.BoxGeometry(0.06, 0.2, 0.06),
    monitorScreen: new THREE.BoxGeometry(0.68, 0.42, 0.05),
    keyboard: new THREE.BoxGeometry(0.46, 0.02, 0.16),
    body: new THREE.CylinderGeometry(0.19, 0.23, 0.46, 8),
    head: new THREE.SphereGeometry(0.15, 10, 6),
    orb: new THREE.SphereGeometry(0.075, 10, 6),
    highlight: new THREE.PlaneGeometry(1.45, 1.15),
    hitbox: new THREE.PlaneGeometry(1.6, 1.4),
    addHorizontal: new THREE.BoxGeometry(0.34, 0.055, 0.03),
    addVertical: new THREE.BoxGeometry(0.055, 0.34, 0.03),
  };
  const material = {
    chair: new THREE.MeshStandardMaterial({ color: palette.chair, roughness: 0.86 }),
    leg: new THREE.MeshStandardMaterial({ color: palette.leg, roughness: 0.88 }),
    monitorBody: new THREE.MeshStandardMaterial({ color: palette.monitorBody, roughness: 0.74 }),
    keyboard: new THREE.MeshStandardMaterial({ color: palette.keyboard, roughness: 0.8 }),
    hover: new THREE.MeshBasicMaterial({ color: palette.hover, transparent: true, opacity: 0.16, depthWrite: false }),
    selection: new THREE.MeshBasicMaterial({ color: palette.selected, transparent: true, opacity: 0.28, depthWrite: false }),
    hitbox: new THREE.MeshBasicMaterial({ color: palette.hover, transparent: true, opacity: 0.001, depthWrite: false }),
    add: new THREE.MeshBasicMaterial({ color: palette.add, transparent: true, opacity: 0.85 }),
  };

  // Name labels are a small DOM overlay above the canvas. They are decorative: aria-hidden, no
  // pointer events, and the Office screen's roster is the accessible equivalent.
  const labelLayer = document.createElement("div");
  labelLayer.className = "of-scene-labels";
  labelLayer.setAttribute("aria-hidden", "true");
  labelLayer.style.cssText = "position:fixed;inset:0;overflow:hidden;pointer-events:none;z-index:1;";
  document.body.appendChild(labelLayer);
  const labelStyle = [
    "position:fixed",
    "left:0",
    "top:0",
    "display:none",
    "padding:1px 6px",
    "border-radius:5px",
    "border:1px solid transparent",
    "background:rgba(0,0,0,.55)",
    "background:color-mix(in srgb,var(--tok-color-surface,#1b1f27) 86%,transparent)",
    "color:var(--tok-color-text,#eef0f4)",
    "font:600 11px/1.5 system-ui,-apple-system,sans-serif",
    "white-space:nowrap",
    "box-shadow:0 1px 4px rgba(0,0,0,.35)",
    "transform:translate(-50%,-100%)",
    "will-change:transform",
  ].join(";");

  // ---- Eight workstations around the oval table ---------------------------------------------
  const slots: WorkSlot[] = [];
  const workstationTargets: GroupLike[] = [];
  for (const desk of OFFICE_DESKS) {
    const group = new THREE.Group();
    group.name = `office-workstation-${desk.index}`;
    group.position.set(desk.x, 0, desk.z);
    group.rotation.y = desk.rotation;
    group.userData.deskIndex = desk.index;
    group.userData.agentId = null;
    workstationTargets.push(group);

    const seat = new THREE.Mesh(geometry.chairSeat, material.chair);
    seat.position.set(0, 0.46, SEAT_LOCAL_Z);
    group.add(seat);
    const chairBack = new THREE.Mesh(geometry.chairBack, material.chair);
    chairBack.position.set(0, 0.79, SEAT_LOCAL_Z - 0.2);
    group.add(chairBack);
    const chairPost = new THREE.Mesh(geometry.chairPost, material.chair);
    chairPost.position.set(0, 0.22, SEAT_LOCAL_Z);
    group.add(chairPost);

    const monitorBase = new THREE.Mesh(geometry.monitorBase, material.monitorBody);
    monitorBase.position.set(0, TABLE_SURFACE_Y + 0.015, MONITOR_LOCAL_Z);
    group.add(monitorBase);
    const monitorNeck = new THREE.Mesh(geometry.monitorNeck, material.monitorBody);
    monitorNeck.position.set(0, TABLE_SURFACE_Y + 0.13, MONITOR_LOCAL_Z);
    group.add(monitorNeck);
    const screenMaterial = new THREE.MeshStandardMaterial({
      color: palette.screen,
      emissive: palette.accent,
      emissiveIntensity: 0.2,
      roughness: 0.3,
      metalness: 0.1,
    });
    const screen = new THREE.Mesh(geometry.monitorScreen, screenMaterial);
    screen.position.set(0, TABLE_SURFACE_Y + 0.4, MONITOR_LOCAL_Z);
    group.add(screen);
    const keyboard = new THREE.Mesh(geometry.keyboard, material.keyboard);
    keyboard.position.set(0, TABLE_SURFACE_Y + 0.012, KEYBOARD_LOCAL_Z);
    group.add(keyboard);

    const hitbox = new THREE.Mesh(geometry.hitbox, material.hitbox);
    hitbox.name = `office-seat-hitbox-${desk.index}`;
    hitbox.rotation.x = -Math.PI / 2;
    hitbox.position.set(0, 0.025, SEAT_LOCAL_Z);
    group.add(hitbox);
    const hoverPlane = new THREE.Mesh(geometry.highlight, material.hover);
    hoverPlane.rotation.x = -Math.PI / 2;
    hoverPlane.position.set(0, 0.03, SEAT_LOCAL_Z);
    hoverPlane.visible = false;
    group.add(hoverPlane);
    const selectionPlane = new THREE.Mesh(geometry.highlight, material.selection);
    selectionPlane.rotation.x = -Math.PI / 2;
    selectionPlane.position.set(0, 0.032, SEAT_LOCAL_Z);
    selectionPlane.visible = false;
    group.add(selectionPlane);

    const addMarker = new THREE.Group();
    addMarker.position.set(0, 1.52, SEAT_LOCAL_Z);
    addMarker.visible = false;
    const addH = new THREE.Mesh(geometry.addHorizontal, material.add);
    const addV = new THREE.Mesh(geometry.addVertical, material.add);
    addMarker.add(addH, addV);
    group.add(addMarker);

    const avatar = new THREE.Group();
    avatar.name = `office-avatar-${desk.index}`;
    avatar.position.set(0, 0, SEAT_LOCAL_Z);
    avatar.visible = false;
    avatar.userData.deskIndex = desk.index;
    avatar.userData.agentId = null;
    const avatarMaterial = new THREE.MeshStandardMaterial({ color: palette.accent.clone(), roughness: 0.7, metalness: 0.02 });
    const body = new THREE.Mesh(geometry.body, avatarMaterial);
    body.position.y = 0.73;
    avatar.add(body);
    const head = new THREE.Mesh(geometry.head, avatarMaterial);
    head.position.y = 1.12;
    avatar.add(head);
    const orbMaterial = new THREE.MeshBasicMaterial({ color: palette.answering, transparent: true, opacity: 0.92 });
    const orb = new THREE.Mesh(geometry.orb, orbMaterial);
    orb.position.y = 1.4;
    orb.visible = false;
    avatar.add(orb);
    group.add(avatar);

    const label = document.createElement("div");
    label.className = "of-scene-label";
    label.setAttribute("aria-hidden", "true");
    label.style.cssText = labelStyle;
    labelLayer.appendChild(label);

    scene.add(group);
    slots.push({
      index: desk.index,
      group,
      screenMaterial,
      avatar,
      avatarMaterial,
      orb,
      orbMaterial,
      hoverPlane,
      selectionPlane,
      addMarker,
      label,
      agent: null,
      status: null,
      answering: false,
    });
  }

  // ---- Interaction: constrained orbit + raycast selection --------------------------------
  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  const labelProjection = new THREE.Vector3();
  let state: OfficeSceneState = initial;
  let hoveredIndex = -1;
  let frame = 0;
  let visible = true;
  let contextLost = false;
  let unavailableNotified = false;
  let disposed = false;
  let pointerDownX = 0;
  let pointerDownY = 0;
  let pointerDown = false;
  const previousCursor = canvas.style.cursor;

  function findSlot(object: Object3DLike | null): WorkSlot | null {
    let current = object;
    while (current) {
      const index = current.userData.deskIndex;
      if (typeof index === "number" && slots[index]) return slots[index];
      current = current.parent;
    }
    return null;
  }

  function pick(event: PointerEvent): WorkSlot | null {
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointer, camera);
    const hits = raycaster.intersectObjects(workstationTargets, true);
    for (const hit of hits) {
      const slot = findSlot(hit.object);
      if (slot) return slot;
    }
    return null;
  }

  function statusFor(agent: OfficeDeskEntry["agent"]): OfficeAgentStatus | null {
    if (!agent) return null;
    return state.statuses?.[agent.id] ?? (state.answering.has(agent.id) ? "answering" : "available");
  }

  function refreshSlot(slot: WorkSlot): void {
    const agent = slot.agent;
    const selected = agent !== null && state.selectedId === agent.id;
    const hovered = slot.index === hoveredIndex;
    const status = statusFor(agent);
    const answering = status === "answering";
    const errored = status === "error";
    slot.status = status;
    slot.answering = answering;
    slot.selectionPlane.visible = selected;
    slot.hoverPlane.visible = hovered && !selected;
    slot.avatar.visible = agent !== null;
    slot.addMarker.visible = agent === null;
    slot.orb.visible = answering || errored;
    slot.orb.scale.setScalar(1);
    slot.orbMaterial.color.copy(answering ? palette.answering : palette.error);
    slot.group.userData.agentId = agent?.id ?? null;
    slot.avatar.userData.agentId = agent?.id ?? null;
    const agentColor = agent ? readSourceColor(palette, agent.source) : palette.add;
    // The monitor takes the agent's colour, or the warning/danger colour while it works or fails.
    const glow = !agent ? palette.add : answering ? palette.answering : errored ? palette.error : agentColor;
    slot.screenMaterial.emissive.copy(glow);
    slot.screenMaterial.emissiveIntensity = !agent ? 0.12 : answering ? 1.2 : errored ? 0.9 : selected ? 0.8 : 0.55;
    slot.avatarMaterial.color.copy(agentColor);
    slot.avatarMaterial.emissive.copy(selected ? palette.selected : errored ? palette.error : palette.black);
    slot.avatarMaterial.emissiveIntensity = selected ? 0.35 : errored ? 0.25 : 0;
    if (agent) {
      slot.label.textContent = agent.name;
      slot.label.dataset.selected = selected ? "true" : "false";
      slot.label.dataset.status = status ?? "available";
    } else {
      slot.label.textContent = "";
      slot.label.dataset.selected = "false";
      slot.label.dataset.status = "empty";
      slot.label.style.display = "none";
    }
  }

  function setHovered(index: number): void {
    if (hoveredIndex === index) return;
    const previous = hoveredIndex;
    hoveredIndex = index;
    if (previous >= 0) refreshSlot(slots[previous]);
    if (index >= 0) refreshSlot(slots[index]);
    canvas.style.cursor = index >= 0 ? "pointer" : previousCursor;
    if (reduceMotion) draw();
  }

  function onPointerMove(event: PointerEvent): void {
    if (event.buttons !== 0) return;
    const slot = pick(event);
    setHovered(slot ? slot.index : -1);
  }

  function onPointerDown(event: PointerEvent): void {
    if (event.button !== 0) return;
    pointerDown = true;
    pointerDownX = event.clientX;
    pointerDownY = event.clientY;
  }

  function onPointerUp(event: PointerEvent): void {
    if (!pointerDown || event.button !== 0) return;
    pointerDown = false;
    if (Math.hypot(event.clientX - pointerDownX, event.clientY - pointerDownY) > 5) return;
    const slot = pick(event);
    if (!slot) {
      if (state.selectedId !== null) callbacks.select(null);
      return;
    }
    const agent = slot.agent;
    if (agent) callbacks.select(agent.id);
    else callbacks.addAgent();
  }

  function onPointerCancel(): void {
    pointerDown = false;
  }

  function onPointerLeave(): void {
    setHovered(-1);
  }

  // ---- Rendering: pause when hidden, resize with the canvas, dispose every resource -------
  function updateLabels(): void {
    if (!visible || contextLost || document.hidden) {
      labelLayer.style.display = "none";
      return;
    }
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      labelLayer.style.display = "none";
      return;
    }
    labelLayer.style.display = "";
    for (const slot of slots) {
      if (!slot.agent) continue;
      labelProjection.set(slot.group.position.x, LABEL_Y, slot.group.position.z).project(camera);
      const x = rect.left + (labelProjection.x * 0.5 + 0.5) * rect.width;
      const y = rect.top + (-labelProjection.y * 0.5 + 0.5) * rect.height;
      const inFront = labelProjection.z > -1 && labelProjection.z < 1;
      const onCanvas = x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
      if (!inFront || !onCanvas) {
        slot.label.style.display = "none";
        continue;
      }
      slot.label.style.display = "";
      slot.label.style.transform = `translate(-50%,-100%) translate(${x}px,${y}px)`;
    }
  }

  function animateAnswering(now: number): void {
    const pulse = 1 + Math.sin(now * 0.006) * 0.22;
    for (const slot of slots) {
      if (!slot.answering) continue;
      slot.orb.scale.setScalar(pulse);
      slot.screenMaterial.emissiveIntensity = 1.15 + (pulse - 1) * 1.2;
    }
  }

  function draw(): void {
    if (disposed || contextLost || !visible || document.hidden) return;
    if (!reduceMotion) animateAnswering(performance.now());
    renderer.render(scene, camera);
    updateLabels();
  }

  function tick(): void {
    frame = 0;
    if (disposed || contextLost || !visible || document.hidden) return;
    controls.update();
    draw();
    frame = requestAnimationFrame(tick);
  }

  function start(): void {
    if (disposed || contextLost || !visible || document.hidden) return;
    if (reduceMotion) {
      // No idle loop: controls, hover, state and resize each render the current frame.
      draw();
      return;
    }
    if (frame !== 0) return;
    frame = requestAnimationFrame(tick);
  }

  function stop(): void {
    if (frame !== 0) {
      cancelAnimationFrame(frame);
      frame = 0;
    }
    labelLayer.style.display = "none";
  }

  function resize(): void {
    if (disposed) return;
    const width = Math.max(1, canvas.clientWidth || canvas.width || 1);
    const height = Math.max(1, canvas.clientHeight || canvas.height || 1);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO));
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    if (reduceMotion) draw();
  }

  function update(next: OfficeSceneState): void {
    if (disposed) return;
    state = next;
    const byIndex = new Map<number, OfficeDeskEntry>();
    for (const desk of next.desks) byIndex.set(desk.index, desk);
    for (const slot of slots) {
      const desk = byIndex.get(slot.index) ?? { ...OFFICE_DESKS[slot.index], agent: null };
      slot.group.position.set(desk.x, 0, desk.z);
      slot.group.rotation.y = desk.rotation;
      slot.agent = desk.agent;
      refreshSlot(slot);
    }
    refreshDashboard(next.summary);
    updateLabels();
    start();
  }

  function onControlsChange(): void {
    if (!reduceMotion) return;
    draw();
  }

  function onScroll(): void {
    // No loop under reduced motion means labels must follow the canvas while a parent scrolls.
    if (!reduceMotion || disposed) return;
    updateLabels();
  }

  function onVisibilityChange(): void {
    if (document.hidden) stop();
    else {
      resize();
      start();
    }
  }

  function onContextLost(event: Event): void {
    event.preventDefault();
    contextLost = true;
    stop();
    if (unavailableNotified) return;
    unavailableNotified = true;
    callbacks.onUnavailable?.();
  }

  function onContextRestored(): void {
    contextLost = false;
    unavailableNotified = false;
    resize();
    start();
  }

  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("pointercancel", onPointerCancel);
  canvas.addEventListener("pointerleave", onPointerLeave);
  canvas.addEventListener("webglcontextlost", onContextLost);
  canvas.addEventListener("webglcontextrestored", onContextRestored);
  controls.addEventListener("change", onControlsChange);
  document.addEventListener("scroll", onScroll, true);
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("resize", resize);

  let resizeObserver: ResizeObserver | null = null;
  if (typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver(() => {
      resize();
      start();
    });
    resizeObserver.observe(canvas);
  }
  let intersectionObserver: IntersectionObserver | null = null;
  if (typeof IntersectionObserver !== "undefined") {
    intersectionObserver = new IntersectionObserver((entries) => {
      visible = entries.some((entry) => entry.isIntersecting);
      if (visible) {
        resize();
        start();
      } else {
        stop();
      }
    }, { threshold: 0.01 });
    intersectionObserver.observe(canvas);
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    stop();
    resizeObserver?.disconnect();
    intersectionObserver?.disconnect();
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("resize", resize);
    canvas.removeEventListener("pointermove", onPointerMove);
    canvas.removeEventListener("pointerdown", onPointerDown);
    canvas.removeEventListener("pointerup", onPointerUp);
    canvas.removeEventListener("pointercancel", onPointerCancel);
    canvas.removeEventListener("pointerleave", onPointerLeave);
    canvas.removeEventListener("webglcontextlost", onContextLost);
    canvas.removeEventListener("webglcontextrestored", onContextRestored);
    controls.removeEventListener("change", onControlsChange);
    document.removeEventListener("scroll", onScroll, true);
    canvas.style.cursor = previousCursor;
    controls.dispose();
    for (const panel of dashboard.panels) panel.texture.dispose();
    const geometries = new Set<BufferGeometryLike>();
    const materials = new Set<MaterialLike>();
    scene.traverse((object) => {
      const mesh = object as MeshLike;
      if (mesh.geometry) geometries.add(mesh.geometry);
      const meshMaterials = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
      for (const meshMaterial of meshMaterials) materials.add(meshMaterial);
    });
    for (const item of geometries) item.dispose();
    for (const item of materials) item.dispose();
    scene.clear();
    renderer.dispose();
    renderer.forceContextLoss();
    labelLayer.remove();
  }

  refreshDashboard(initial.summary);
  resize();
  update(initial);
  return { update, resize, dispose };
}
