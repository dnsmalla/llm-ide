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
  type ScreenRect,
  type SeatTone,
  ndcToLayerPixels,
  seatHeadAnchor,
  officeChipText,
  OFFICE_STATUS_WORD,
  rectContainsPoint,
  seatRingLook,
  wrapText,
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
  opacity: number;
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
  fov: number;
  updateProjectionMatrix(): void;
  lookAt(x: number, y: number, z: number): void;
  setViewOffset(fullWidth: number, fullHeight: number, x: number, y: number, width: number, height: number): void;
  clearViewOffset(): void;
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
  CircleGeometry: new (radius: number, segments: number) => BufferGeometryLike;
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
    blending?: number;
  }) => MeshBasicMaterialLike;
  Color: new (value?: number | string) => ColorLike;
  AdditiveBlending: number;
  NormalBlending: number;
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
  /** The viewport rect the console covers; name labels under it are hidden. null clears it. */
  setObstruction(getRect: (() => ScreenRect | null) | null): void;
  /** Redraws now, for a change the scene cannot see (a resized bar). */
  refresh(): void;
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

const ROOM_CENTER_Z = 0.6;
const TABLE_SURFACE_Y = 0.82;
const SEAT_LOCAL_Z = -0.08;
const KEYBOARD_LOCAL_Z = 0.68;
const MONITOR_LOCAL_Z = 0.84;
const LABEL_Y = 1.72;
const PLATFORM_RADIUS = 6.8;
// The wall screens float on a gentle arc behind the platform, turned toward the room's centre.
const ARC_RADIUS = 9.2;
const ARC_CENTER_Z = -1.4;
const DASHBOARD_Y = 2.7;
// Three screens: project, roster and the selected agent (index 2, the largest, centre-right). Each canvas keeps its
// screen's aspect ratio, so the texture is not stretched.
const DASHBOARD_LAYOUT = [
  { angle: -0.6, width: 3.3, height: 2.3, canvas: { width: 660, height: 460 } },
  { angle: -0.16, width: 4.1, height: 2.5, canvas: { width: 820, height: 500 } },
  { angle: 0.36, width: 4.9, height: 3.2, canvas: { width: 980, height: 640 } },
] as const;
// Framed so the platform and the arc of screens sit centred and fill the stage.
const CAMERA = { fov: 40, x: 0, y: 9.2, z: 15.5, targetX: 0, targetY: 1.1, targetZ: -1.2 };
const MAX_PIXEL_RATIO = 1.5;

interface Palette {
  floor: ColorLike;
  wall: ColorLike;
  sideWall: ColorLike;
  table: ColorLike;
  tableBase: ColorLike;
  chair: ColorLike;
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
  trim: ColorLike;
  inlay: ColorLike;
  seatEmpty: ColorLike;
  seatAvailable: ColorLike;
  seatSelected: ColorLike;
  seatAnswering: ColorLike;
  seatError: ColorLike;
  bezel: ColorLike;
  shadow: ColorLike;
}

interface SceneThemeSpec {
  clear: number;
  ambientColor: number;
  ambientIntensity: number;
  sunColor: number;
  sunIntensity: number;
  fillColor: number;
  fillIntensity: number;
  /** A cool rim light from behind the room. */
  rimColor: number;
  rimIntensity: number;
  /** Scales every seat ring and halo: full strength in the dark neon room, softer on the daylight room. */
  glowScale: number;
  /** Additive neon trim and rings (dark) or plain alpha lines (daylight). */
  neon: boolean;
  /** The soft shadow under the platform: none in the dark void, a gentle one on the daylight studio. */
  shadowOpacity: number;
  colors: {
    floor: number;
    wall: number;
    sideWall: number;
    table: number;
    tableBase: number;
    chair: number;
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
    trim: number;
    inlay: number;
    seatEmpty: number;
    seatAvailable: number;
    seatSelected: number;
    seatAnswering: number;
    seatError: number;
    bezel: number;
    shadow: number;
  };
}

// Deep navy/black with cyan-blue glow for dark and midnight; pale daylight for light. These are the
// scene's own colours (not the reference's mock numbers): the dashboards draw only real state.
const SCENE_PALETTES: Record<OfficeThemeMode, SceneThemeSpec> = {
  dark: {
    clear: 0x061225,
    ambientColor: 0xd7e9ff,
    ambientIntensity: 0.95,
    sunColor: 0xa9d8ff,
    sunIntensity: 2.35,
    fillColor: 0x3f9dff,
    fillIntensity: 0.75,
    rimColor: 0x2fd6ff,
    rimIntensity: 0.9,
    glowScale: 1,
    neon: true,
    shadowOpacity: 0,
    colors: {
      floor: 0x06142a,
      wall: 0x081b38,
      sideWall: 0x061630,
      table: 0xc9782c,
      tableBase: 0x1a2a42,
      chair: 0x1e3050,
      monitorBody: 0x17263f,
      keyboard: 0x2d405e,
      screen: 0x0f2440,
      add: 0x93e4ff,
      hover: 0x57d9ff,
      selected: 0x86eaff,
      answering: 0xffd166,
      error: 0xff7088,
      accent: 0x69ddff,
      docs: 0x69ddff,
      code: 0x8f9fff,
      graph: 0x5aebb0,
      selfHeal: 0xff8095,
      folder: 0xffd56b,
      floorGlow: 0x37d2ff,
      trim: 0x4fe3ff,
      inlay: 0xffc66b,
      seatEmpty: 0x35557a,
      seatAvailable: 0x4fd8ff,
      seatSelected: 0xa6f3ff,
      seatAnswering: 0xffb547,
      seatError: 0xff5a72,
      bezel: 0x050d1f,
      shadow: 0x000000,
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
    rimColor: 0xffffff,
    rimIntensity: 0.35,
    glowScale: 0.55,
    neon: false,
    shadowOpacity: 0.2,
    colors: {
      floor: 0xe3ebf2,
      wall: 0xf3f7fb,
      sideWall: 0xe9f0f6,
      table: 0xc98f58,
      tableBase: 0x9c8a6d,
      chair: 0xcfdae5,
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
      trim: 0x9cc7dc,
      inlay: 0xe2a050,
      seatEmpty: 0xb4c3d0,
      seatAvailable: 0x6fb3cc,
      seatSelected: 0x2a86a8,
      seatAnswering: 0xd8922a,
      seatError: 0xd0584c,
      bezel: 0xc9d6e2,
      shadow: 0x5f7388,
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
    background: "#061321",
    border: "#2c86a8",
    title: "#8ff2ff",
    text: "#f2fdff",
    muted: "#8bb6cc",
    accent: "#6fe4ff",
    track: "#12314a",
    grid: "#1c4b66",
    available: "#5df0b2",
    answering: "#ffd166",
    error: "#ff8398",
  },
  light: {
    background: "#f6fafd",
    border: "#a9c3d6",
    title: "#1c6f92",
    text: "#12283b",
    muted: "#4f687e",
    accent: "#1f7fa8",
    track: "#dbe8f1",
    grid: "#d7e4ee",
    available: "#24855b",
    answering: "#a86b00",
    error: "#b3413a",
  },
};

const STATUS_TEXT = OFFICE_STATUS_WORD;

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
    trim: c(colors.trim),
    inlay: c(colors.inlay),
    seatEmpty: c(colors.seatEmpty),
    seatAvailable: c(colors.seatAvailable),
    seatSelected: c(colors.seatSelected),
    seatAnswering: c(colors.seatAnswering),
    seatError: c(colors.seatError),
    bezel: c(colors.bezel),
    shadow: c(colors.shadow),
  };
}

function seatToneColor(palette: Palette, tone: SeatTone): ColorLike {
  switch (tone) {
    case "empty": return palette.seatEmpty;
    case "available": return palette.seatAvailable;
    case "selected": return palette.seatSelected;
    case "answering": return palette.seatAnswering;
    case "error": return palette.seatError;
  }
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
  ctx.lineWidth = 4;
  ctx.strokeRect(14, 14, width - 28, height - 28);
  ctx.strokeStyle = colors.grid;
  ctx.lineWidth = 2;
  ctx.strokeRect(24, 24, width - 48, height - 48);
  ctx.fillStyle = colors.accent;
  ctx.fillRect(14, 14, width - 28, 8);
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  setDashboardFont(ctx, 700, 48);
  ctx.fillStyle = colors.title;
  return ctx;
}

function paintProjectPanel(panel: DashboardPanel, summary: OfficeDashboardSummary, colors: DashboardColors): void {
  const ctx = paintDashboardBase(panel, colors);
  if (!ctx) return;
  const { width } = panel.canvas;
  ctx.fillText("AI OFFICE", 48, 62);
  setDashboardFont(ctx, 700, 82);
  ctx.fillStyle = colors.text;
  ctx.fillText(fitDashboardText(ctx, summary.project, width - 96), 48, 150);
  setDashboardFont(ctx, 600, 36);
  ctx.fillStyle = colors.muted;
  ctx.fillText("WORKSTATIONS", 48, 206);
  setDashboardFont(ctx, 700, 130);
  ctx.fillStyle = colors.accent;
  ctx.fillText(`${summary.occupied} / ${summary.capacity}`, 48, 366);
  // The status counts sit beside the workstation total; their words are large enough to read at the
  // smallest stage height (the number already carries the colour, so the label needs no extra dot).
  const statX = Math.round(width * 0.56);
  ctx.strokeStyle = colors.grid;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(statX - 24, 226);
  ctx.lineTo(statX - 24, 398);
  ctx.stroke();
  const rows: Array<{ label: string; count: number; color: string }> = [
    { label: STATUS_TEXT.available, count: summary.available, color: colors.available },
    { label: STATUS_TEXT.answering, count: summary.answering, color: colors.answering },
    { label: STATUS_TEXT.error, count: summary.error, color: colors.error },
  ];
  rows.forEach((row, index) => {
    const y = 238 + index * 76;
    setDashboardFont(ctx, 600, 48);
    ctx.textAlign = "left";
    ctx.fillStyle = colors.text;
    ctx.fillText(row.label, statX, y);
    setDashboardFont(ctx, 700, 64);
    ctx.textAlign = "right";
    ctx.fillStyle = row.color;
    ctx.fillText(String(row.count), width - 48, y + 4);
  });
  ctx.textAlign = "left";
}

function paintRosterPanel(panel: DashboardPanel, summary: OfficeDashboardSummary, colors: DashboardColors): void {
  const ctx = paintDashboardBase(panel, colors);
  if (!ctx) return;
  const { width, height } = panel.canvas;
  ctx.fillText("AGENTS", 48, 64);
  const roster = summary.roster;
  const count = roster.length;
  if (count === 0) {
    setDashboardFont(ctx, 700, 64);
    ctx.fillStyle = colors.text;
    ctx.fillText("No agents yet", 48, 190);
    setDashboardFont(ctx, 500, 42);
    ctx.fillStyle = colors.muted;
    ctx.fillText("Use Add agent to fill a workstation.", 48, 260);
    return;
  }
  // Up to eight agents reflow into one or two columns, with the row height driving the type size.
  const columns = count <= 2 ? 1 : 2;
  const rows = Math.max(1, Math.ceil(count / columns));
  const gridTop = 96;
  const bottomPadding = 28;
  const colGap = 24;
  const rowHeight = (height - gridTop - bottomPadding) / rows;
  const colWidth = (width - 96 - colGap * (columns - 1)) / columns;
  const nameSize = Math.min(50, Math.max(26, rowHeight * 0.48));
  const statusSize = Math.min(38, Math.max(24, rowHeight * 0.48));
  const dotRadius = Math.min(12, Math.max(6, rowHeight * 0.08));
  if (columns > 1) {
    ctx.strokeStyle = colors.grid;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(width / 2, gridTop - 4);
    ctx.lineTo(width / 2, height - bottomPadding / 2);
    ctx.stroke();
  }
  roster.forEach((agent, index) => {
    const row = Math.floor(index / columns);
    const column = index % columns;
    const x = 48 + column * (colWidth + colGap);
    const y = gridTop + row * rowHeight;
    const nameY = y + rowHeight * 0.36;
    const statusY = y + rowHeight * 0.86;
    const color = dashboardStatusColor(colors, agent.status);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x + dotRadius + 2, nameY - nameSize * 0.3, dotRadius, 0, Math.PI * 2);
    ctx.fill();
    setDashboardFont(ctx, 700, nameSize);
    ctx.textAlign = "left";
    ctx.fillStyle = colors.text;
    ctx.fillText(fitDashboardText(ctx, agent.name, colWidth - 32), x + 32, nameY);
    setDashboardFont(ctx, 600, statusSize);
    ctx.fillStyle = color;
    ctx.fillText(STATUS_TEXT[agent.status], x + 32, statusY);
  });
}

/** A pill with rounded ends, filled with a status colour. */
function dashboardPill(ctx: CanvasRenderingContext2D, x: number, y: number, width: number, height: number, fill: string): void {
  const r = height / 2;
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.arc(x + width - r, y + r, r, -Math.PI / 2, Math.PI / 2);
  ctx.lineTo(x + r, y + height);
  ctx.arc(x + r, y + r, r, Math.PI / 2, -Math.PI / 2);
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();
}

/** The canvas's measure for the shared wrap: a word wider than the line breaks by code point, and the last line ends in an ellipsis. */
function wrapDashboardText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, maxLines: number): string[] {
  return wrapText(text, maxWidth, maxLines, (value) => ctx.measureText(value).width);
}

// The selected screen: the agent's name, status, facts and its latest real exchange. Nothing is invented: with no
// selection it shows a plain prompt.
function paintSelectedPanel(panel: DashboardPanel, summary: OfficeDashboardSummary, colors: DashboardColors): void {
  const ctx = paintDashboardBase(panel, colors);
  if (!ctx) return;
  const { width, height } = panel.canvas;
  const pad = 56;
  const inner = width - pad * 2;
  setDashboardFont(ctx, 700, 26);
  ctx.fillStyle = colors.accent;
  ctx.fillText("SELECTED AGENT", pad, 78);
  const selected = summary.selected;
  if (!selected) {
    setDashboardFont(ctx, 700, 64);
    ctx.fillStyle = colors.text;
    ctx.fillText("Select a workstation", pad, 220);
    setDashboardFont(ctx, 500, 32);
    ctx.fillStyle = colors.muted;
    ctx.fillText("Its name, status and latest exchange appear here.", pad, 282);
    return;
  }
  setDashboardFont(ctx, 700, 74);
  ctx.fillStyle = colors.text;
  ctx.fillText(fitDashboardText(ctx, selected.name, inner), pad, 176);
  setDashboardFont(ctx, 700, 28);
  const pillLabel = STATUS_TEXT[selected.status];
  const pillWidth = ctx.measureText(pillLabel).width + 48;
  dashboardPill(ctx, pad, 204, pillWidth, 52, dashboardStatusColor(colors, selected.status));
  ctx.fillStyle = colors.background;
  ctx.fillText(pillLabel, pad + 24, 238);
  // The facts in three columns.
  const columns = [["Source", selected.source], ["Skill", selected.skill], ["Template", selected.template]] as const;
  const step = inner / 3;
  columns.forEach(([label, value], index) => {
    const x = pad + step * index;
    setDashboardFont(ctx, 600, 22);
    ctx.fillStyle = colors.muted;
    ctx.fillText(label.toUpperCase(), x, 330);
    setDashboardFont(ctx, 600, 30);
    ctx.fillStyle = colors.text;
    ctx.fillText(fitDashboardText(ctx, value, step - 24), x, 372);
  });
  // The latest real exchange.
  setDashboardFont(ctx, 600, 22);
  ctx.fillStyle = colors.muted;
  ctx.fillText("LAST QUESTION", pad, 430);
  setDashboardFont(ctx, 500, 28);
  if (selected.question) {
    ctx.fillStyle = colors.text;
    wrapDashboardText(ctx, selected.question, inner, 2).forEach((line, index) => ctx.fillText(line, pad, 468 + index * 36));
  } else {
    ctx.fillStyle = colors.muted;
    ctx.fillText("No questions yet.", pad, 468);
  }
  setDashboardFont(ctx, 600, 22);
  ctx.fillStyle = colors.muted;
  ctx.fillText("LAST ANSWER", pad, 548);
  setDashboardFont(ctx, 500, 28);
  if (selected.answer) {
    ctx.fillStyle = colors.text;
    wrapDashboardText(ctx, selected.answer, inner, 2).forEach((line, index) => ctx.fillText(line, pad, 586 + index * 36));
  } else {
    ctx.fillStyle = colors.muted;
    ctx.fillText(selected.question ? "Waiting for an answer." : "Nothing asked yet.", pad, 586);
  }
  // The neon edge of the selected screen.
  ctx.strokeStyle = colors.accent;
  ctx.lineWidth = 10;
  ctx.strokeRect(5, 5, width - 10, height - 10);
}

interface DashboardPanel {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D | null;
  texture: TextureLike;
}

interface DashboardWall {
  group: GroupLike;
  panels: DashboardPanel[];
  /** The selected screen's neon edge: the accent while an agent is selected, the trim colour otherwise. */
  setSelected(on: boolean): void;
}

function createDashboardWall(THREE: ThreeApi, palette: Palette): DashboardWall {
  const group = new THREE.Group();
  group.name = "office-dashboard-wall";
  const panels: DashboardPanel[] = [];
  const edges: MeshBasicMaterialLike[] = [];
  const bezelMaterial = new THREE.MeshBasicMaterial({ color: palette.bezel });
  DASHBOARD_LAYOUT.forEach((spec, index) => {
    const screen = new THREE.Group();
    screen.name = `office-dashboard-screen-${index}`;
    // Each screen turns to face the room's centre and tilts a little toward the camera.
    screen.position.set(ARC_RADIUS * Math.sin(spec.angle), DASHBOARD_Y, ARC_CENTER_Z - ARC_RADIUS * Math.cos(spec.angle));
    screen.rotation.x = 0.05;
    screen.rotation.y = -spec.angle;
    const bezel = new THREE.Mesh(new THREE.PlaneGeometry(spec.width + 0.22, spec.height + 0.22), bezelMaterial);
    bezel.position.z = -0.02;
    screen.add(bezel);
    const canvas = document.createElement("canvas");
    canvas.width = spec.canvas.width;
    canvas.height = spec.canvas.height;
    const ctx = canvas.getContext("2d");
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = "srgb";
    texture.needsUpdate = true;
    const panel = new THREE.Mesh(
      new THREE.PlaneGeometry(spec.width, spec.height),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(0xffffff), map: texture }),
    );
    panel.name = `office-dashboard-panel-${index}`;
    screen.add(panel);
    const edgeMaterial = new THREE.MeshBasicMaterial({ color: palette.trim, transparent: true, opacity: 0.9, depthWrite: false, blending: THREE.NormalBlending });
    edges.push(edgeMaterial);
    const edgeGeometry = new THREE.PlaneGeometry(spec.width + 0.22, 0.05);
    for (const y of [spec.height / 2 + 0.11, -(spec.height / 2 + 0.11)]) {
      const strip = new THREE.Mesh(edgeGeometry, edgeMaterial);
      strip.position.set(0, y, 0.01);
      screen.add(strip);
    }
    group.add(screen);
    panels.push({ canvas, ctx, texture });
  });
  return {
    group,
    panels,
    setSelected(on: boolean) {
      const selectedEdge = edges[2];
      if (selectedEdge) selectedEdge.color.copy(on ? palette.seatSelected : palette.trim);
    },
  };
}

function paintDashboardPanels(panels: DashboardPanel[], summary: OfficeDashboardSummary, mode: OfficeThemeMode): void {
  const colors = DASHBOARD_THEMES[mode];
  if (panels[0]) paintProjectPanel(panels[0], summary, colors);
  if (panels[1]) paintRosterPanel(panels[1], summary, colors);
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
  chipName: HTMLSpanElement;
  chipState: HTMLSpanElement;
  seatRing: MeshLike;
  seatRingMaterial: MeshBasicMaterialLike;
  seatHalo: MeshLike;
  seatHaloMaterial: MeshBasicMaterialLike;
  agent: OfficeDeskEntry["agent"];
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
  // The label layer lives inside the stage, so the console and the HUD stack above it.
  const host = canvas.parentElement;
  if (!host) return null;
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
  // A transparent clear: the stage's CSS void shows where the platform does not reach.
  renderer.setClearColor(themeSpec.clear, 0);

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
  const rim = new THREE.DirectionalLight(themeSpec.rimColor, themeSpec.rimIntensity);
  rim.position.set(0, 6, -9);
  scene.add(rim);

  // ---- The stage: a round floating platform in an open void, with no walls or boxed room ----
  const room = new THREE.Group();
  room.name = "office-room";
  const neonBlend = themeSpec.neon ? THREE.AdditiveBlending : THREE.NormalBlending;
  // A soft shadow under the platform (the daylight studio only).
  const shadow = new THREE.Mesh(
    new THREE.CircleGeometry(PLATFORM_RADIUS + 0.9, 96),
    new THREE.MeshBasicMaterial({ color: palette.shadow, transparent: true, opacity: themeSpec.shadowOpacity, depthWrite: false }),
  );
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.set(0, -0.32, ROOM_CENTER_Z);
  room.add(shadow);
  // The platform: a thick rim and a floor disc on top.
  const platformRim = new THREE.Mesh(
    new THREE.CylinderGeometry(PLATFORM_RADIUS, PLATFORM_RADIUS + 0.22, 0.28, 96),
    new THREE.MeshStandardMaterial({ color: palette.floor, roughness: 0.85, metalness: 0.1 }),
  );
  platformRim.position.set(0, -0.14, ROOM_CENTER_Z);
  room.add(platformRim);
  const floor = new THREE.Mesh(
    new THREE.CircleGeometry(PLATFORM_RADIUS - 0.12, 96),
    new THREE.MeshStandardMaterial({ color: palette.floor, roughness: 0.9, metalness: 0.08 }),
  );
  floor.rotation.x = -Math.PI / 2;
  floor.position.set(0, 0.002, ROOM_CENTER_Z);
  room.add(floor);
  // A subtle radial gradient on the floor: two faint concentric discs.
  for (const [radius, opacity] of [[PLATFORM_RADIUS * 0.72, 0.07], [PLATFORM_RADIUS * 0.4, 0.07]] as const) {
    const disc = new THREE.Mesh(
      new THREE.CircleGeometry(radius, 96),
      new THREE.MeshBasicMaterial({ color: palette.floorGlow, transparent: true, opacity: opacity * themeSpec.glowScale, depthWrite: false, blending: neonBlend }),
    );
    disc.rotation.x = -Math.PI / 2;
    disc.position.set(0, 0.004, ROOM_CENTER_Z);
    room.add(disc);
  }
  // The soft glowing edge ring of the platform.
  const edgeRing = new THREE.Mesh(
    new THREE.RingGeometry(PLATFORM_RADIUS - 0.04, PLATFORM_RADIUS + 0.1, 128),
    new THREE.MeshBasicMaterial({ color: palette.trim, transparent: true, opacity: 0.9, depthWrite: false, blending: THREE.NormalBlending }),
  );
  edgeRing.rotation.x = -Math.PI / 2;
  edgeRing.position.set(0, 0.006, ROOM_CENTER_Z);
  room.add(edgeRing);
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
  // A faint glowing inlay ring in the table top.
  const inlay = new THREE.Mesh(
    new THREE.RingGeometry(0.8, 0.84, 96),
    new THREE.MeshBasicMaterial({ color: palette.inlay, transparent: true, opacity: 0.55 * themeSpec.glowScale, depthWrite: false, blending: themeSpec.neon ? THREE.AdditiveBlending : THREE.NormalBlending }),
  );
  inlay.rotation.x = -Math.PI / 2;
  inlay.scale.set(OFFICE_TABLE.radiusX, OFFICE_TABLE.radiusZ, 1);
  inlay.position.y = TABLE_SURFACE_Y + 0.004;
  table.add(inlay);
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

  // ---- Three wall screens floating on a gentle back arc -------------------------------------
  const dashboard = createDashboardWall(THREE, palette);
  scene.add(dashboard.group);
  // The room, table and wall screens join the raycast only as occluders, so a click on them is no-seat rather than
  // passing through to a workstation behind them.
  const occluders: Object3DLike[] = [room, table, dashboard.group];
  let dashboardKey = "";
  function refreshDashboard(summary: OfficeDashboardSummary): void {
    dashboard.setSelected(summary.selected !== null);
    const key = JSON.stringify(summary);
    if (key === dashboardKey) return;
    dashboardKey = key;
    paintDashboardPanels(dashboard.panels, summary, theme);
  }

  // ---- Shared workstation/avatar geometry and materials -------------------------------------
  const geometry = {
    seatRing: new THREE.RingGeometry(0.28, 0.34, 48),
    seatHalo: new THREE.RingGeometry(0.34, 0.5, 48),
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
  labelLayer.style.cssText = "position:absolute;inset:0;overflow:hidden;pointer-events:none;z-index:1;";
  host.appendChild(labelLayer);
  // Positioning only: the chip's look (pill, dot, glow) is office.css's .of-scene-label, so each theme restyles it.
  const labelStyle = ["position:absolute", "left:0", "top:0", "display:none", "white-space:nowrap", "transform:translate(-50%,-100%)", "will-change:transform"].join(";");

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

    // The floor ring under the seat, and a halo around it: tinted by the real status in refreshSlot.
    const seatRingMaterial = new THREE.MeshBasicMaterial({
      color: palette.seatEmpty,
      transparent: true,
      opacity: 0.28,
      depthWrite: false,
      blending: themeSpec.neon ? THREE.AdditiveBlending : THREE.NormalBlending,
    });
    const seatRing = new THREE.Mesh(geometry.seatRing, seatRingMaterial);
    seatRing.rotation.x = -Math.PI / 2;
    seatRing.position.set(0, 0.02, SEAT_LOCAL_Z);
    group.add(seatRing);
    const seatHaloMaterial = new THREE.MeshBasicMaterial({
      color: palette.seatEmpty,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      blending: themeSpec.neon ? THREE.AdditiveBlending : THREE.NormalBlending,
    });
    const seatHalo = new THREE.Mesh(geometry.seatHalo, seatHaloMaterial);
    seatHalo.rotation.x = -Math.PI / 2;
    seatHalo.position.set(0, 0.018, SEAT_LOCAL_Z);
    group.add(seatHalo);

    // The name chip is a DOM pill: a status dot, the name and the state word. Text is set with textContent only.
    const label = document.createElement("div");
    label.className = "of-scene-label";
    label.setAttribute("aria-hidden", "true");
    label.style.cssText = labelStyle;
    const chipDot = document.createElement("span");
    chipDot.className = "of-chip-dot";
    const chipName = document.createElement("span");
    chipName.className = "of-chip-name";
    const chipState = document.createElement("span");
    chipState.className = "of-chip-state";
    label.append(chipDot, chipName, chipState);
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
      chipName,
      chipState,
      seatRing,
      seatRingMaterial,
      seatHalo,
      seatHaloMaterial,
      agent: null,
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
    // Stop at the first opaque hit: a table/room hit is no-seat, never a pass-through to the seat
    // hidden behind it. Workstation children still resolve to their seat through findSlot.
    const hits = raycaster.intersectObjects([...workstationTargets, ...occluders], true);
    const first = hits[0];
    return first ? findSlot(first.object) : null;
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
    const look = seatRingLook(status, selected);
    const ringColor = seatToneColor(palette, look.tone);
    slot.seatRingMaterial.color.copy(ringColor);
    slot.seatRingMaterial.opacity = look.ring * themeSpec.glowScale;
    slot.seatHaloMaterial.color.copy(ringColor);
    slot.seatHaloMaterial.opacity = look.halo * themeSpec.glowScale;
    slot.seatHalo.visible = look.halo > 0;
    if (agent) {
      const chip = officeChipText(agent.name, status ?? "available");
      slot.chipName.textContent = chip.name;
      slot.chipState.textContent = chip.state;
      slot.label.dataset.selected = selected ? "true" : "false";
      slot.label.dataset.status = status ?? "available";
    } else {
      slot.chipName.textContent = "";
      slot.chipState.textContent = "";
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
  function updateLabels(covered: ScreenRect | null): void {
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
    // The chip sits above the seated agent's head: the anchor uses the same desk transform as the 3D seat, and the
    // projected NDC point becomes layer pixels through the canvas's own rect (the viewport the renderer draws into).
    const layerRect = labelLayer.getBoundingClientRect();
    for (const slot of slots) {
      if (!slot.agent) continue;
      const anchor = seatHeadAnchor({ x: slot.group.position.x, z: slot.group.position.z, rotation: slot.group.rotation.y }, SEAT_LOCAL_Z, LABEL_Y);
      labelProjection.set(anchor.x, anchor.y, anchor.z).project(camera);
      const p = ndcToLayerPixels(labelProjection.x, labelProjection.y, rect, layerRect);
      const inFront = labelProjection.z > -1 && labelProjection.z < 1;
      const onCanvas = p.viewX >= rect.left && p.viewX <= rect.right && p.viewY >= rect.top && p.viewY <= rect.bottom;
      if (!inFront || !onCanvas || rectContainsPoint(covered, p.viewX, p.viewY)) {
        slot.label.style.display = "none";
        continue;
      }
      slot.label.style.display = "";
      slot.label.style.transform = `translate(-50%,-100%) translate(${p.x}px,${p.y}px)`;
    }
  }

  function animateAnswering(now: number): void {
    const pulse = 1 + Math.sin(now * 0.006) * 0.22;
    for (const slot of slots) {
      if (!slot.answering) continue;
      slot.orb.scale.setScalar(pulse);
      slot.screenMaterial.emissiveIntensity = 1.15 + (pulse - 1) * 1.2;
      slot.seatRingMaterial.opacity = Math.min(1, 0.95 * pulse) * themeSpec.glowScale;
      slot.seatHaloMaterial.opacity = Math.min(1, 0.5 * pulse) * themeSpec.glowScale;
    }
  }

  function draw(): void {
    if (disposed || contextLost || !visible || document.hidden) return;
    if (!reduceMotion) animateAnswering(performance.now());
    const covered = obstruction?.() ?? null;
    applyLift(covered);
    renderer.render(scene, camera);
    updateLabels(covered);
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

  // The bar that covers the bottom of the stage, read through a getter so it is current at every draw.
  let obstruction: (() => ScreenRect | null) | null = null;
  // While the bar covers the bottom, the room lifts so the front seats stay clickable. The lift is part of the camera's
  // projection, so picking and the name chips read the same image the renderer draws.
  let lift = 0;
  let viewWidth = 1;
  let viewHeight = 1;
  function applyLift(covered: ScreenRect | null): void {
    const next = covered ? Math.round(Math.min((covered.bottom - covered.top) * 0.6, viewHeight * 0.2)) : 0;
    if (next === lift) return;
    lift = next;
    if (lift > 0) camera.setViewOffset(viewWidth, viewHeight, 0, lift, viewWidth, viewHeight);
    else camera.clearViewOffset();
  }
  function setObstruction(getRect: (() => ScreenRect | null) | null): void {
    if (disposed) return;
    obstruction = getRect;
    draw();
  }
  function refresh(): void {
    draw();
  }

  function resize(): void {
    if (disposed) return;
    const width = Math.max(1, canvas.clientWidth || canvas.width || 1);
    const height = Math.max(1, canvas.clientHeight || canvas.height || 1);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO));
    renderer.setSize(width, height, false);
    viewWidth = width;
    viewHeight = height;
    camera.aspect = width / height;
    // A portrait window keeps the same horizontal view: the vertical field widens to match the narrower aspect.
    const halfFov = (CAMERA.fov * Math.PI) / 360;
    camera.fov = camera.aspect < 1 ? (2 * Math.atan(Math.tan(halfFov) / camera.aspect) * 180) / Math.PI : CAMERA.fov;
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
    draw();
    start();
  }

  function onControlsChange(): void {
    if (!reduceMotion) return;
    draw();
  }

  function onScroll(): void {
    // No loop under reduced motion means labels must follow the canvas while a parent scrolls.
    if (!reduceMotion || disposed) return;
    draw();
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
    obstruction = null;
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
  return { update, resize, setObstruction, refresh, dispose };
}
