// The AI Office's constrained Three.js scene: one procedural room, eight desks from OFFICE_DESKS and
// a low-poly avatar per occupied desk. It only presents state; the screen owns the roster, the
// selected agent and the Ask flow, and keeps an accessible 2D list as the primary path.
import { OFFICE_DESKS, type OfficeDeskEntry } from "./office-model.ts";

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
interface MaterialLike { dispose(): void }
interface MeshStandardMaterialLike extends MaterialLike {
  color: ColorLike;
  emissive: ColorLike;
  emissiveIntensity: number;
}
interface MeshBasicMaterialLike extends MaterialLike { color: ColorLike }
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
  MeshStandardMaterial: new (parameters: {
    color: ColorLike;
    roughness?: number;
    metalness?: number;
    emissive?: ColorLike;
    emissiveIntensity?: number;
  }) => MeshStandardMaterialLike;
  MeshBasicMaterial: new (parameters: {
    color: ColorLike;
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

const ROOM_WIDTH = 10.8;
const FLOOR_DEPTH = 6.6;
const FLOOR_Z = 0.9;
const BACK_Z = -2.4;
const WALL_HEIGHT = 3.2;
const DESK_TOP_Y = 0.72;
const SEAT_Z = -0.55;
const LABEL_Y = 1.85;
const CAMERA = { fov: 38, x: 0, y: 8.8, z: 11.2, targetX: 0, targetY: 0.9, targetZ: 0.5 };
const MAX_PIXEL_RATIO = 1.5;

interface Palette {
  floor: ColorLike;
  wall: ColorLike;
  desk: ColorLike;
  leg: ColorLike;
  chair: ColorLike;
  monitorBody: ColorLike;
  keyboard: ColorLike;
  screen: ColorLike;
  window: ColorLike;
  frame: ColorLike;
  add: ColorLike;
  hover: ColorLike;
  selected: ColorLike;
  answering: ColorLike;
  accent: ColorLike;
  black: ColorLike;
  docs: ColorLike;
  code: ColorLike;
  graph: ColorLike;
  selfHeal: ColorLike;
  folder: ColorLike;
}

interface DeskSlot {
  index: number;
  group: GroupLike;
  topMaterial: MeshStandardMaterialLike;
  screenMaterial: MeshStandardMaterialLike;
  avatar: GroupLike;
  avatarMaterial: MeshStandardMaterialLike;
  orb: MeshLike;
  hoverPlane: MeshLike;
  selectionPlane: MeshLike;
  addMarker: GroupLike;
  label: HTMLDivElement;
  agent: OfficeDeskEntry["agent"];
  answering: boolean;
}

/** Token colours are space-separated percentages; let the browser normalise them for THREE.Color. */
function readPalette(THREE: ThreeApi, canvas: HTMLCanvasElement): Palette {
  const styles = getComputedStyle(canvas);
  const probe = document.createElement("span");
  probe.setAttribute("aria-hidden", "true");
  probe.style.cssText = "position:absolute;left:-9999px;top:-9999px;visibility:hidden;pointer-events:none";
  document.body.appendChild(probe);
  try {
    const read = (token: string, fallback: string): ColorLike => {
      const raw = styles.getPropertyValue(token).trim() || fallback;
      probe.style.color = "";
      probe.style.color = raw;
      const resolved = getComputedStyle(probe).color || raw;
      const normalized = resolved.replace(/^rgb\(\s*([\d.]+%?)\s+([\d.]+%?)\s+([\d.]+%?)\s*\)$/, "rgb($1,$2,$3)");
      const color = new THREE.Color();
      color.setStyle(normalized);
      return color;
    };
    const surface = read("--tok-color-surface", "#1b1f27");
    const surface2 = read("--tok-color-surface2", "#232733");
    const accent = read("--tok-color-accent", "#4aa6c4");
    const accent2 = read("--tok-color-accent2", "#7b93ff");
    const accent3 = read("--tok-color-accent3", "#4be2a3");
    const accent4 = read("--tok-color-accent4", "#d9b05a");
    const danger = read("--tok-color-danger", "#c45b5b");
    const text = read("--tok-color-text", "#eef0f4");
    return {
      floor: surface2.clone(),
      wall: surface.clone(),
      desk: accent4.clone().lerp(surface2, 0.5),
      leg: surface2.clone().lerp(text, 0.12),
      chair: surface2.clone().lerp(surface, 0.25),
      monitorBody: surface2.clone().lerp(surface, 0.2),
      keyboard: surface2.clone().lerp(text, 0.2),
      screen: surface.clone().lerp(accent, 0.25),
      window: accent.clone().lerp(surface2, 0.3),
      frame: surface2.clone().lerp(text, 0.2),
      add: text.clone().lerp(surface, 0.35),
      hover: accent2.clone(),
      selected: accent.clone(),
      answering: accent3.clone(),
      accent,
      black: new THREE.Color(0x000000),
      docs: accent,
      code: accent2,
      graph: accent3,
      selfHeal: danger,
      folder: accent4,
    };
  } finally {
    probe.remove();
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

export function createOfficeScene(
  canvas: HTMLCanvasElement,
  initial: OfficeSceneState,
  callbacks: OfficeSceneCallbacks,
): OfficeScene | null {
  if (!webglAvailable(canvas)) return null;
  if (!threeModule || !orbitControlsClass) return null;
  if (typeof window === "undefined" || typeof document === "undefined" || !document.body) return null;
  const THREE = threeModule;
  const OrbitControls = orbitControlsClass;
  const reduceMotion = prefersReducedMotion();

  let renderer: WebGLRendererLike;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  } catch {
    return null;
  }
  renderer.setClearColor(0x000000, 0);

  const palette = readPalette(THREE, canvas);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(CAMERA.fov, 1, 0.1, 100);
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
  controls.minDistance = 8.5;
  controls.maxDistance = 16.5;
  controls.minPolarAngle = 0.65;
  controls.maxPolarAngle = 1.15;
  controls.minAzimuthAngle = -0.5;
  controls.maxAzimuthAngle = 0.5;
  controls.update();

  scene.add(new THREE.AmbientLight(0xffffff, 1.25));
  const sun = new THREE.DirectionalLight(0xffffff, 2.3);
  sun.position.set(4, 9, 7);
  scene.add(sun);

  // ---- Room: floor, back wall and windows ------------------------------------------------
  const room = new THREE.Group();
  room.name = "office-room";
  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(ROOM_WIDTH, FLOOR_DEPTH),
    new THREE.MeshStandardMaterial({ color: palette.floor, roughness: 0.95 }),
  );
  floor.rotation.x = -Math.PI / 2;
  floor.position.set(0, 0, FLOOR_Z);
  room.add(floor);

  const wall = new THREE.Mesh(
    new THREE.PlaneGeometry(ROOM_WIDTH, WALL_HEIGHT),
    new THREE.MeshStandardMaterial({ color: palette.wall, roughness: 0.98 }),
  );
  wall.position.set(0, WALL_HEIGHT / 2, BACK_Z);
  room.add(wall);

  const windowWidth = 1.8;
  const windowHeight = 1.35;
  const windowY = 1.95;
  const glass = new THREE.MeshBasicMaterial({ color: palette.window, transparent: true, opacity: 0.42, depthWrite: false });
  const frameMaterial = new THREE.MeshStandardMaterial({ color: palette.frame, roughness: 0.7 });
  const glassGeometry = new THREE.PlaneGeometry(windowWidth, windowHeight);
  const frameHorizontal = new THREE.BoxGeometry(windowWidth + 0.14, 0.07, 0.08);
  const frameVertical = new THREE.BoxGeometry(0.07, windowHeight, 0.08);
  for (const x of [-2.6, 0, 2.6]) {
    const pane = new THREE.Mesh(glassGeometry, glass);
    pane.position.set(x, windowY, BACK_Z + 0.012);
    room.add(pane);
    for (const side of [-1, 1]) {
      const top = new THREE.Mesh(frameHorizontal, frameMaterial);
      top.position.set(x, windowY + side * (windowHeight / 2 + 0.035), BACK_Z + 0.03);
      room.add(top);
      const vertical = new THREE.Mesh(frameVertical, frameMaterial);
      vertical.position.set(x + side * (windowWidth / 2 + 0.035), windowY, BACK_Z + 0.03);
      room.add(vertical);
    }
    const mullion = new THREE.Mesh(frameVertical, frameMaterial);
    mullion.position.set(x, windowY, BACK_Z + 0.03);
    room.add(mullion);
  }
  scene.add(room);

  // ---- Shared desk/avatar geometry and materials ------------------------------------------
  const geometry = {
    deskTop: new THREE.BoxGeometry(1.5, 0.08, 0.8),
    deskLeg: new THREE.BoxGeometry(0.07, DESK_TOP_Y, 0.72),
    chairSeat: new THREE.BoxGeometry(0.42, 0.06, 0.42),
    chairBack: new THREE.BoxGeometry(0.42, 0.55, 0.06),
    chairPost: new THREE.CylinderGeometry(0.05, 0.05, 0.42, 6),
    monitorBase: new THREE.BoxGeometry(0.32, 0.03, 0.18),
    monitorNeck: new THREE.BoxGeometry(0.06, 0.2, 0.06),
    monitorScreen: new THREE.BoxGeometry(0.64, 0.4, 0.045),
    keyboard: new THREE.BoxGeometry(0.46, 0.02, 0.15),
    body: new THREE.CylinderGeometry(0.2, 0.24, 0.52, 10),
    head: new THREE.SphereGeometry(0.15, 12, 8),
    orb: new THREE.SphereGeometry(0.075, 10, 6),
    highlight: new THREE.PlaneGeometry(1.9, 1.5),
    addHorizontal: new THREE.BoxGeometry(0.34, 0.055, 0.03),
    addVertical: new THREE.BoxGeometry(0.055, 0.34, 0.03),
  };
  const material = {
    leg: new THREE.MeshStandardMaterial({ color: palette.leg, roughness: 0.9 }),
    chair: new THREE.MeshStandardMaterial({ color: palette.chair, roughness: 0.88 }),
    monitorBody: new THREE.MeshStandardMaterial({ color: palette.monitorBody, roughness: 0.75 }),
    keyboard: new THREE.MeshStandardMaterial({ color: palette.keyboard, roughness: 0.8 }),
    hover: new THREE.MeshBasicMaterial({ color: palette.hover, transparent: true, opacity: 0.16, depthWrite: false }),
    selection: new THREE.MeshBasicMaterial({ color: palette.selected, transparent: true, opacity: 0.28, depthWrite: false }),
    add: new THREE.MeshBasicMaterial({ color: palette.add, transparent: true, opacity: 0.85 }),
    orb: new THREE.MeshBasicMaterial({ color: palette.answering, transparent: true, opacity: 0.9 }),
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
    "background:rgba(0,0,0,.55)",
    "background:color-mix(in srgb,var(--tok-color-surface,#1b1f27) 86%,transparent)",
    "color:var(--tok-color-text,#eef0f4)",
    "font:600 11px/1.5 system-ui,-apple-system,sans-serif",
    "white-space:nowrap",
    "box-shadow:0 1px 4px rgba(0,0,0,.35)",
    "transform:translate(-50%,-100%)",
    "will-change:transform",
  ].join(";");

  // ---- Eight desk slots ----------------------------------------------------------------
  const slots: DeskSlot[] = [];
  const deskTargets: GroupLike[] = [];
  for (const desk of OFFICE_DESKS) {
    const group = new THREE.Group();
    group.name = `office-desk-${desk.index}`;
    group.position.set(desk.x, 0, desk.z);
    group.rotation.y = desk.rotation;
    group.userData.deskIndex = desk.index;
    group.userData.agentId = null;
    deskTargets.push(group);

    const topMaterial = new THREE.MeshStandardMaterial({ color: palette.desk, roughness: 0.82, metalness: 0.04 });
    const top = new THREE.Mesh(geometry.deskTop, topMaterial);
    top.position.y = DESK_TOP_Y;
    group.add(top);
    for (const side of [-1, 1]) {
      const leg = new THREE.Mesh(geometry.deskLeg, material.leg);
      leg.position.set(side * 0.66, DESK_TOP_Y / 2, 0);
      group.add(leg);
    }

    const seat = new THREE.Mesh(geometry.chairSeat, material.chair);
    seat.position.set(0, 0.48, SEAT_Z);
    group.add(seat);
    const chairBack = new THREE.Mesh(geometry.chairBack, material.chair);
    chairBack.position.set(0, 0.78, SEAT_Z - 0.22);
    group.add(chairBack);
    const chairPost = new THREE.Mesh(geometry.chairPost, material.chair);
    chairPost.position.set(0, 0.24, SEAT_Z);
    group.add(chairPost);

    const monitorBase = new THREE.Mesh(geometry.monitorBase, material.monitorBody);
    monitorBase.position.set(0, 0.775, 0.1);
    group.add(monitorBase);
    const monitorNeck = new THREE.Mesh(geometry.monitorNeck, material.monitorBody);
    monitorNeck.position.set(0, 0.89, 0.1);
    group.add(monitorNeck);
    const screenMaterial = new THREE.MeshStandardMaterial({
      color: palette.screen,
      emissive: palette.accent,
      emissiveIntensity: 0.16,
      roughness: 0.35,
      metalness: 0.1,
    });
    const screen = new THREE.Mesh(geometry.monitorScreen, screenMaterial);
    screen.position.set(0, 1.17, 0.1);
    group.add(screen);
    const keyboard = new THREE.Mesh(geometry.keyboard, material.keyboard);
    keyboard.position.set(0, 0.775, 0.31);
    group.add(keyboard);

    const hoverPlane = new THREE.Mesh(geometry.highlight, material.hover);
    hoverPlane.rotation.x = -Math.PI / 2;
    hoverPlane.position.set(0, 0.012, -0.18);
    hoverPlane.visible = false;
    group.add(hoverPlane);
    const selectionPlane = new THREE.Mesh(geometry.highlight, material.selection);
    selectionPlane.rotation.x = -Math.PI / 2;
    selectionPlane.position.set(0, 0.014, -0.18);
    selectionPlane.visible = false;
    group.add(selectionPlane);

    const addMarker = new THREE.Group();
    addMarker.position.set(0, 1.5, SEAT_Z);
    addMarker.visible = false;
    const addH = new THREE.Mesh(geometry.addHorizontal, material.add);
    const addV = new THREE.Mesh(geometry.addVertical, material.add);
    addMarker.add(addH, addV);
    group.add(addMarker);

    const avatar = new THREE.Group();
    avatar.name = `office-avatar-${desk.index}`;
    avatar.position.set(0, 0, SEAT_Z);
    avatar.visible = false;
    avatar.userData.deskIndex = desk.index;
    avatar.userData.agentId = null;
    const avatarMaterial = new THREE.MeshStandardMaterial({ color: palette.accent.clone(), roughness: 0.72, metalness: 0.02 });
    const body = new THREE.Mesh(geometry.body, avatarMaterial);
    body.position.y = 0.78;
    avatar.add(body);
    const head = new THREE.Mesh(geometry.head, avatarMaterial);
    head.position.y = 1.17;
    avatar.add(head);
    const orb = new THREE.Mesh(geometry.orb, material.orb);
    orb.position.y = 1.47;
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
      topMaterial,
      screenMaterial,
      avatar,
      avatarMaterial,
      orb,
      hoverPlane,
      selectionPlane,
      addMarker,
      label,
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

  function findSlot(object: Object3DLike | null): DeskSlot | null {
    let current = object;
    while (current) {
      const index = current.userData.deskIndex;
      if (typeof index === "number" && slots[index]) return slots[index];
      current = current.parent;
    }
    return null;
  }

  function pick(event: PointerEvent): DeskSlot | null {
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointer, camera);
    const hits = raycaster.intersectObjects(deskTargets, true);
    for (const hit of hits) {
      const slot = findSlot(hit.object);
      if (slot) return slot;
    }
    return null;
  }

  function refreshDesk(slot: DeskSlot): void {
    const agent = slot.agent;
    const selected = agent !== null && state.selectedId === agent.id;
    const hovered = slot.index === hoveredIndex;
    const answering = agent !== null && state.answering.has(agent.id);
    slot.agent = agent;
    slot.answering = answering;
    slot.selectionPlane.visible = selected;
    slot.hoverPlane.visible = hovered && !selected;
    slot.avatar.visible = agent !== null;
    slot.addMarker.visible = agent === null;
    slot.orb.visible = answering;
    slot.group.userData.agentId = agent?.id ?? null;
    slot.avatar.userData.agentId = agent?.id ?? null;
    slot.topMaterial.emissive.copy(selected ? palette.selected : hovered ? palette.hover : palette.black);
    slot.topMaterial.emissiveIntensity = selected ? 0.42 : hovered ? 0.2 : 0;
    slot.screenMaterial.emissive.copy(answering ? palette.answering : palette.accent);
    slot.screenMaterial.emissiveIntensity = answering ? 1.15 : selected ? 0.6 : 0.16;
    slot.avatarMaterial.color.copy(agent ? readSourceColor(palette, agent.source) : palette.accent);
    slot.avatarMaterial.emissive.copy(selected ? palette.selected : palette.black);
    slot.avatarMaterial.emissiveIntensity = selected ? 0.35 : 0;
    if (agent) {
      slot.label.textContent = agent.name;
      slot.label.dataset.selected = selected ? "true" : "false";
    } else {
      slot.label.textContent = "";
      slot.label.dataset.selected = "false";
      slot.label.style.display = "none";
    }
  }

  function setHovered(index: number): void {
    if (hoveredIndex === index) return;
    const previous = hoveredIndex;
    hoveredIndex = index;
    if (previous >= 0) refreshDesk(slots[previous]);
    if (index >= 0) refreshDesk(slots[index]);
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
      refreshDesk(slot);
    }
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

  resize();
  update(initial);
  return { update, resize, dispose };
}
