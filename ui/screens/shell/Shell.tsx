import { Suspense, memo, useCallback, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";
import { HomeIcon, Icon, StatusBanner, type ThemeId } from "@llmide/ui-kit";
import { AccountMenu, type AccountActions } from "./AccountMenu";
import { forgetLocalSettings } from "./forget-device";
import { disconnectAll, readDisconnectPlan } from "./disconnect-all";
import { GuideDialog } from "../welcome/WelcomeScreen";
import { TourOverlay, useTour } from "./TourOverlay";
import { SectionToolbar } from "./Toolbar";
import { guessPlatform, decodePlatform, hasOverlayTitlebar, type Platform } from "./platform";
import { host as shellHost, invokeHost, localSessionKey as hostLocalSessionKey, subscribeNoProject, subscribeRootMissing } from "./host";
import { projectStore } from "./project-store";
import { backgroundRoot } from "./background-scope.ts";
import { serverFolderHandlerFor, setServerFolderHandler } from "./server-folder";
import { FolderPicker } from "../remote-folder/FolderPicker.tsx";
import { ServerFolderChooser } from "../remote-folder/ServerFolderChooser.tsx";
import { cancelServerFolderChooser } from "../remote-folder/chooser.ts";
import { announceNewProjectWarning, goHomeAfterOpen, returnHomeFromMissingFolder, serverPickerDeps, serverWorkspaceIo } from "../remote-folder/wiring.ts";
import { SectionErrorBoundary } from "./ErrorBoundary";
import { CoreDownPanel, LoginPanel } from "./Panels";
import { CrashReportBanner } from "./CrashReportBanner";
import { LiveBanner } from "./LiveBanner";
import { SkillsProblemDialog } from "./SkillsProblemDialog";
import { checkRequiredSkills, type SkillsProblem } from "./skills-check";
import { syncLiveRecordingFromHost } from "./live-status";
import { dismissCrashNotice, loadCrashNotice, type CrashNotice } from "./crash-report";
import { StatusBar } from "./StatusBar";
import { SshBadge } from "./SshBadge";
import { ShellTerminalDock, ShellTerminalItem } from "./ShellTerminalDock";
import { chatApprovalStore, revealSection } from "./chat-approvals";
import { forgetLegacyLiveCard } from "#loop-core/live-card.ts";
import { ChatDockSlot } from "./chat-dock";
import { menuAction } from "./menu-model";
import { useSyncExternalStore } from "react";
import { TERMINAL_BUILT } from "../explorer/terminal/shared";
import { setTerminalDockOpen, toggleTerminalDock, useTerminalDockOpen } from "../explorer/terminal/dock-state.ts";
import { computeGate, keptScreensText, sectionInert, serverHomeReachable, settingsReachableOverCoreDown, shouldMountSections } from "./gate";
import { MissingScreen, screenFor } from "./screens";
import { deepLinkSection } from "./deep-link.ts";
import { SECTIONS, initialNav, isSelectable, isSelectableFor, localOnlyNotice, navReducer, sectionForShortcut, visibleSectionsFor, type NavAction, type NavMode, type SectionDef, type SectionId } from "./sections";
import { RemoteProjectBar } from "./RemoteProjectBar";
import { getHubError, remoteBanner, subscribeHubError } from "./remote-status";
import { bindRemoteSession } from "./remote-session";
import { bindLocalSession, signOutExplicitly } from "./local-session";
import { landingFor, readHome, selectHome } from "./landing";
import { markGuideSeen, shouldOpenGuideOnFirstRun } from "./first-run";
import { activityStore, core, coreStatusStore, trustGate } from "./runtime";
import { reconcilePushOff } from "../settings/repo-config.ts";
import { shellBus } from "./bus";
import { inboxStore } from "./approvals/inbox-store";
import { decodeSyncStatus } from "../settings/sync-model.ts";
import { installNotifyBridge } from "./notify/bridge";
import { reportSection, setPushSender } from "./notify/notify";
import { getTheme, setTheme as applyThemeChoice, subscribeTheme, showTheme } from "./theme";
import { safeText } from "./safe-text";
import { useActiveProject, useCoreSession, useCoreStatusView, useFeatures } from "./use-shell";
import { featureStore } from "./feature-store";
import { disabledSectionText, isSectionEnabled, keepSectionNotice, type SectionNotice } from "./features";
import { quickSwitchRows } from "./menu-model";
import { coreApiWarning } from "./core-api-floor";
import { installGlobalErrorCapture, startSelfHealPump } from "./self-heal";
import { startSelfHealAuto } from "./self-heal-auto-host";
import { startLlmUpdatesAuto, sleepMs, unrefAfter } from "./llm-updates-auto";
import { plural } from "../../kit/src/format.ts";
import { controllerBusy, subscribeControllerBusy } from "./controller-busy.ts";
declare const __FEATURE_AUTO_TASKS__: boolean | undefined;

export interface ShellProps {
  /** Section to open (launch override); otherwise the shell lands on Welcome, or the home section once a project is open. */
  initialSection?: SectionId | null;
  /** Theme for this launch only (screenshot tooling); not persisted. */
  themeOverride?: ThemeId | null;
}

/** One mounted section: lazy screen inside its own error boundary and Suspense. */
export const SectionSlot = memo(function SectionSlot({ def, active, projectRoot, mode, onOpenServerFolder, inert }: { def: SectionDef; active: boolean; projectRoot: string | null; mode: NavMode; onOpenServerFolder?: () => void; inert: boolean }) {
  const Screen = screenFor(def.id, def.label);
  return (
    <div className="sh-section" hidden={!active} inert={inert || !active} data-section={def.id}>
      <SectionErrorBoundary name={def.label}>
        <Suspense fallback={<div className="sh-panel" role="status" aria-busy="true"><span className="sh-spinner" aria-hidden="true" /><p className="sh-panel-text sh-muted">Loading {def.label}…</p></div>}>
          {Screen ? <Screen active={active} projectRoot={projectRoot} mode={mode} onOpenServerFolder={onOpenServerFolder} /> : <MissingScreen name={def.label} />}
        </Suspense>
      </SectionErrorBoundary>
    </div>
  );
});

export function Shell({ initialSection, themeOverride }: ShellProps) {
  const [nav, rawDispatch] = useReducer(navReducer, undefined, () => initialNav(initialSection ?? null));
  useEffect(() => { if (shellHost.isAvailable()) void syncLiveRecordingFromHost(); }, []);
  useEffect(() => {
    const onState = (e: Event) => { const d = (e as CustomEvent<{ open?: unknown; fits?: unknown }>).detail; setAssistant({ open: d?.open === true, fits: d?.fits !== false }); };
    globalThis.addEventListener?.("llmide:code-assistant-state", onState);
    return () => globalThis.removeEventListener?.("llmide:code-assistant-state", onState);
  }, []);
  const [assistant, setAssistant] = useState({ open: false, fits: true });
  const [sideChat, setSideChat] = useState(false);
  const [popupSize, setPopupSize] = useState({ w: 420, h: 560 });
  // Drag the top-left corner: the popup is pinned bottom-right, so dragging up/left grows it.
  const startPopupResize = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const x0 = e.clientX, y0 = e.clientY, { w, h } = popupSize;
    const move = (ev: PointerEvent) => setPopupSize({
      w: Math.min(Math.max(w + x0 - ev.clientX, 320), window.innerWidth - 32),
      h: Math.min(Math.max(h + y0 - ev.clientY, 300), window.innerHeight - 80),
    });
    const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
  };
  const [theme, setTheme] = useState<ThemeId>(() => themeOverride ?? getTheme());
  const terminalOpen = useTerminalDockOpen();
  const [platform, setPlatform] = useState<Platform>(() => guessPlatform(typeof navigator === "undefined" ? null : navigator));
  const hostAvailable = shellHost.isAvailable();
  const view = useCoreStatusView();
  const serverMode = coreStatusStore.getSnapshot().status?.mode;
  const modeKnown = serverMode === "local" || serverMode === "remote" || serverMode === "ssh";
  // The hub-only pieces (hub session, hub banner, project bar) key off `remoteMode`; the section list and toolbar follow
  // `navMode`, where ssh lists the same screens as a hub because the project lives on the server.
  const remoteMode = serverMode === "remote";
  const navMode: NavMode = serverMode === "remote" || serverMode === "ssh" ? serverMode : "local";
  // The SSH server folder picker: opened from the Explorer, the status bar, the no-project card and the server home.
  // Only ssh mode has a server to browse, so the opener exists only there (the registry is read by screens far away).
  const sshServer = navMode === "ssh";
  const [pickerOpen, setPickerOpen] = useState(false);
  const openPicker = useCallback(() => setPickerOpen(true), []);
  const serverOpener = sshServer ? openPicker : undefined;
  useEffect(() => {
    setServerFolderHandler(serverFolderHandlerFor(sshServer, openPicker));
    // A picker open when the mode leaves ssh would otherwise stay on screen with no server behind it.
    if (!sshServer) { setPickerOpen(false); cancelServerFolderChooser(); }
    return () => setServerFolderHandler(null);
  }, [sshServer, openPicker]);
  // The open server folder vanished (any later host call said so): back to the server home with the reason.
  useEffect(() => subscribeRootMissing((message) => { void returnHomeFromMissingFolder(message); }), []);
  // The active project is read again when the server link changes (disconnect, stop, uninstall, a connect or a reconnect
  // all change it, and the host resets the open folder with it) and when a server call answers no_project.
  const sshLink = coreStatusStore.getSnapshot().status?.link ?? null;
  useEffect(() => {
    if (serverMode === "ssh") void projectStore.refresh();
  }, [serverMode, sshLink]);
  useEffect(() => subscribeNoProject(() => { void projectStore.refresh(); }), []);
  const pickerIo = useMemo(() => serverWorkspaceIo(), []);
  const pickerDeps = useMemo(() => serverPickerDeps(), []);
  // Until the first status poll the mode is unknown: render no section rather than briefly mounting local ones.
  const visibleSections = modeKnown ? visibleSectionsFor(navMode) : [];
  // Next-launch crash notice (Mac CrashReportBanner): read once; Dismiss deletes the host's records.
  const [crash, setCrash] = useState<CrashNotice | null>(null);
  useEffect(() => {
    let live = true;
    void loadCrashNotice().then((n) => { if (live) setCrash(n); });
    return () => { live = false; };
  }, []);
  const dismissCrash = useCallback(() => {
    setCrash(null);
    void dismissCrashNotice().catch(() => undefined);
  }, []);
  // R-034 #10: once the remote core is reachable, restore the keychain-held hub session and keep it
  // in step. Waiting for the ready/remote state avoids a first attempt against a null base URL.
  const remoteSessionReady = remoteMode && !view.down;
  useEffect(() => {
    if (!remoteSessionReady) return undefined;
    return bindRemoteSession();
  }, [remoteSessionReady]);
  // Local and ssh modes: restore the remembered login once the spawned core is ready (or the ssh forward is connected),
  // and again after each core restart or ssh reconnect (a restarted core has no session in memory; the keychain login is
  // the way back in). The key moves only with the mode, URL and restart count, and is empty while the link is down,
  // so ordinary status polls do not rebind. `remoteMode` is hub only, so bindRemoteSession never runs in ssh mode.
  const localSessionKey = hostLocalSessionKey(coreStatusStore.getSnapshot().status, view.down);
  useEffect(() => {
    if (!localSessionKey) return undefined;
    return bindLocalSession();
  }, [localSessionKey]);
  const session = useCoreSession();
  const hubError = useSyncExternalStore(subscribeHubError, getHubError, getHubError);
  // A controller run locks every section but Task (view-only) until it ends.
  const controllerLocked = useSyncExternalStore(subscribeControllerBusy, controllerBusy, controllerBusy);
  const hubBanner = remoteBanner(view.down ? "offline" : "online", session.signedIn, hubError);
  const features = useFeatures();
  const { project, loaded: projectLoaded, notice, dismissNotice, recentAll, openRecent, leave, confirmLeave, cancelLeave } = useActiveProject();
  // Notifications and the tray (desktop only): counts and sync state to the host, tray actions back to the shell.
  useEffect(() => {
    if (!shellHost.isAvailable()) return undefined;
    // Admitted kinds also go to the paired phone / web app (the core pushes the kind and count, never text).
    setPushSender((kind, count, key) => core.request("/host-api/push/send", { method: "POST", body: { kind, count, ...(key ? { key } : {}) } }));
    const off = installNotifyBridge({
      invoke: (cmd, args) => invokeHost<unknown>(cmd, args),
      listen: (event, cb) => import("@tauri-apps/api/event").then(({ listen }) => listen<unknown>(event, (ev) => cb(ev.payload))),
      chatApprovals: { getSnapshot: chatApprovalStore.get, subscribe: chatApprovalStore.subscribe },
      inbox: inboxStore, activity: activityStore, session: core,
      syncStatus: async () => decodeSyncStatus(await core.request("/kb/sync/status")),
      setSyncEnabled: async (on) => decodeSyncStatus(await core.request("/kb/sync/enabled", { method: "POST", body: { enabled: on } })),
      publish: (ev) => shellBus.publish(ev),
      openInbox: () => globalThis.dispatchEvent?.(new Event("llmide:open-inbox")),
      locked: controllerBusy,
      isSsh: () => coreStatusStore.getSnapshot().status?.mode === "ssh",
    });
    return () => { setPushSender(null); off(); };
  }, []);
  useEffect(() => {
    if (!shellHost.isAvailable()) return undefined;
    // Self-Heal (debug builds only): the host answers enabled: false in a release build and the pump stops.
    const stopPump = startSelfHealPump({
      take: () => invokeHost<unknown>("self_heal_take"),
      post: (incidents) => core.request("/kb/self-heal/incidents", { method: "POST", body: { incidents } }),
      canPost: () => coreStatusStore.getSnapshot().status?.trust === "spawned",
    });
    // Errors no screen caught; reporting is a no-op until the host says this build records.
    const stopCapture = installGlobalErrorCapture(globalThis);
    // The daily automatic fix run, when the user turned it on in Settings → Self-Heal.
    const stopAuto = startSelfHealAuto({
      core,
      invoke: invokeHost,
      ready: () => core.getSnapshot().signedIn && coreStatusStore.getSnapshot().status?.state === "ready" && trustGate.allowed(),
    });
    // LLM updates (P5): a daily scan and evaluation of new models. Only with the local core this app spawned.
    const stopLlmUpdates = startLlmUpdatesAuto({
      request: (method, path, body) => core.request<unknown>(path, body === undefined ? { method } : { method, body }),
      ready: () => core.getSnapshot().signedIn && coreStatusStore.getSnapshot().status?.state === "ready" && coreStatusStore.getSnapshot().status?.trust === "spawned" && trustGate.allowed(),
      now: () => Date.now(),
      sleep: sleepMs,
      after: unrefAfter,
    });
    return () => {
      stopPump();
      stopCapture();
      stopAuto();
      stopLlmUpdates();
    };
  }, []);
  useEffect(() => { if (shellHost.isAvailable()) void reportSection(nav.active); }, [nav.active]);

  // First launch of an install opens the guide by itself. Pure initializer (StrictMode runs it twice); the screenshot
  // launch override must land on its section untouched.
  const [guideFirstRun, setGuideFirstRun] = useState(() => initialSection == null && shouldOpenGuideOnFirstRun());
  const [guideOpen, setGuideOpen] = useState(guideFirstRun);
  // Marked when shown, not on Close, so quitting without pressing Close still counts as seen.
  useEffect(() => { if (guideFirstRun) markGuideSeen(); }, [guideFirstRun]);
  const { tour, start: startTour, next: nextTour, back: backTour, skip: skipTour } = useTour();
  const [quickOpen, setQuickOpen] = useState(false);
  // Read by the app-menu listener, which is registered once and must see the current lock.
  const lockRef = useRef(controllerLocked);
  useEffect(() => { lockRef.current = controllerLocked; }, [controllerLocked]);
  // A run can start while Quick Switch, a leave-project prompt or an ssh folder dialog is open: close them, so no project
  // switch or server folder can be chosen under the run.
  useEffect(() => {
    if (!controllerLocked) return;
    setQuickOpen(false);
    if (leave) cancelLeave();
    setPickerOpen(false);
    cancelServerFolderChooser();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controllerLocked]);
  const [permissionsOpen, setPermissionsOpen] = useState(false);
  const everUsable = useRef(false);
  const main = useRef<HTMLElement>(null);

  const [sectionNotice, setSectionNotice] = useState<SectionNotice | null>(null);
  // Shown only on the section it was left on: navigating anywhere else clears it (declared before the effect that sets it).
  useEffect(() => setSectionNotice((n) => keepSectionNotice(n, nav.active)), [nav.active]);
  // The reducer refuses a local-only section while connected to a hub; say why instead of leaving the click dead.
  const navRef = useRef({ active: nav.active, mode: navMode });
  navRef.current = { active: nav.active, mode: navMode };
  useEffect(() => { if (modeKnown) rawDispatch({ type: "mode", mode: navMode }); }, [modeKnown, navMode]);
  const dispatch = useCallback((action: NavAction) => {
    const { active, mode } = navRef.current;
    if (action.type === "select" && isSelectable(action.id) && !isSelectableFor(action.id, mode)) setSectionNotice({ text: localOnlyNotice(mode), at: active });
    rawDispatch(action);
  }, []);
  const [apiWarning, setApiWarning] = useState<string | null>(null);
  // Checked each time the core comes up (the public /health route; no token needed).
  useEffect(() => {
    if (view.down) return;
    let live = true;
    core.request<{ apiVersion?: unknown }>("/health", { auth: false }).then(
      (h) => { if (live) setApiWarning(coreApiWarning(h?.apiVersion)); },
      () => { if (live) setApiWarning(null); },
    );
    return () => { live = false; };
  }, [view.down]);
  const gate = computeGate({ view, signedIn: session.signedIn, everUsable: everUsable.current });
  if (gate === "open") everUsable.current = true;
  // ssh mode, link down: the server home (Welcome) and Settings stay mounted and interactive, because that is where the
  // user connects again, switches, or fixes the server or password. Under the core gate they sit under a slim notice.
  // `overlayHidden` lets the user bring the core-down panel back.
  const [overlayHidden, setOverlayHidden] = useState(false);
  useEffect(() => { setOverlayHidden(false); }, [nav.active]);
  const homeReachable = (serverHomeReachable(serverMode, sshLink, nav.active) || settingsReachableOverCoreDown(serverMode, gate, nav.active)) && !overlayHidden;
  const mount = (shouldMountSections(gate, everUsable.current) || homeReachable) && projectLoaded;

  useEffect(() => {
    coreStatusStore.start();
    return () => coreStatusStore.stop();
  }, []);
  // The feature profile decides which sections exist in this run; read it once (the host prefs are cheap).
  useEffect(() => {
    void featureStore.load();
  }, []);
  useEffect(() => showTheme(theme), [theme]);
  // The host says which OS it is (the traffic-light inset is macOS-only); the navigator guess above covers the first paint.
  useEffect(() => {
    if (!shellHost.isAvailable()) return undefined;
    let live = true;
    invokeHost<unknown>("host_platform").then((p) => live && setPlatform(decodePlatform(p)), () => undefined);
    return () => {
      live = false;
    };
  }, []);

  // Landing: Welcome without a project, the home section with one. First load, then project open/close.
  const prevRoot = useRef<string | null | undefined>(undefined);
  const projectRoot = project?.root ?? null;
  // The one desktop scheduler for the open project (built-in and custom tasks), so a schedule fires while any section is
  // open. Loaded lazily and only for a usable Auto Tasks feature so an auto_tasks-off build does not ship or run it.
  // In ssh mode the scheduler runs against the server folder: its tasks run on the server core and their revert guard is
  // the server's loop_changed_paths / loop_revert_paths, so the env it builds says "ssh" (see scheduler-host.ts).
  const autoTasksRoot = backgroundRoot(serverMode, projectRoot);
  const loopRoot = backgroundRoot(serverMode, projectRoot);
  const factoryRoot = backgroundRoot(serverMode, projectRoot);
  const sshScheduler = serverMode === "ssh";
  useEffect(() => {
    if (!autoTasksRoot || !session.signedIn || gate !== "open" || !features.usable || !isSectionEnabled("task", features.usable)) return undefined;
    if (typeof __FEATURE_AUTO_TASKS__ === "boolean" && !__FEATURE_AUTO_TASKS__) return undefined;
    let live = true;
    let stop: (() => void) | undefined;
    void import("../tasks/scheduler-host.ts").then((m) => {
      if (live) stop = m.startDesktopScheduler(autoTasksRoot, sshScheduler);
    }).catch(() => undefined);
    return () => { live = false; stop?.(); };
  }, [autoTasksRoot, sshScheduler, session.signedIn, gate, features.usable]);
  // Factory runs and the phone-command poller start with the app, not only when the Factory/Issues screen is opened.
  // Runs in ssh mode too (the same Loop backend on the server). installRunManagerHost is idempotent, so a Local <-> SSH
  // switch that re-runs this effect installs nothing twice.
  useEffect(() => {
    if (!factoryRoot || !session.signedIn || gate !== "open" || !features.usable || !isSectionEnabled("conflicts", features.usable)) return undefined;
    if (typeof __FEATURE_AUTO_TASKS__ === "boolean" && !__FEATURE_AUTO_TASKS__) return undefined;
    void import("#loop-core/run-manager-host.ts").then((m) => m.installRunManagerHost()).catch(() => undefined);
    return undefined;
  }, [factoryRoot, session.signedIn, gate, features.usable]);
  // The Master Controller's host wiring (Start, Stop, the open project's runs). Installed once; it starts nothing by itself.
  useEffect(() => {
    if (!loopRoot || !session.signedIn || gate !== "open" || !features.usable || !isSectionEnabled("loop", features.usable)) return undefined;
    if (typeof __FEATURE_AUTO_TASKS__ === "boolean" && !__FEATURE_AUTO_TASKS__) return undefined;
    void import("@feature/controller-host").then((m) => m.installControllerHost()).catch(() => undefined);
    return undefined;
  }, [loopRoot, session.signedIn, gate, features.usable]);
  // The command-bus scheduler (docs/spec/command-bus.md section 9): not tied to a project or a feature, idle on a core
  // that does not see this UI as the desktop class.
  useEffect(() => {
    if (!session.signedIn || gate !== "open") return undefined;
    let live = true;
    let stop: (() => void) | undefined;
    void import("./approvals/scheduler").then((m) => {
      if (live) stop = m.startBusScheduler();
    }).catch(() => undefined);
    return () => { live = false; stop?.(); };
  }, [session.signedIn, gate]);
  // Settings → Repositories "Push" is enforced by the core: on each sign-in (a restarted, ssh or remote core) merge this
  // UI's push-off list with the core's, add-only (see reconcilePushOff). Best effort: Settings reconciles again on open.
  useEffect(() => {
    if (!session.signedIn || gate !== "open") return;
    void reconcilePushOff(
      () => core.request("/auth/me/prefs", { method: "GET" }),
      (body) => core.request("/auth/me/prefs", { method: "PUT", body }),
    ).catch(() => undefined);
  }, [session.signedIn, gate]);
  // The skills the app needs, checked on open and after each core restart; a popup only when the repair failed. Not on a
  // hub: its skills are the operator's.
  const [skillsProblem, setSkillsProblem] = useState<SkillsProblem | null>(null);
  const [skillsBusy, setSkillsBusy] = useState(false);
  const skillsCheck = useRef(0);
  const checkSkills = useCallback(async () => {
    // The repair can take minutes: an answer for a session that ended, or an older check, is dropped.
    const mine = ++skillsCheck.current;
    const current = () => skillsCheck.current === mine;
    setSkillsBusy(true);
    try {
      const problem = await checkRequiredSkills((path, opts) => core.request<unknown>(path, opts), (text) => { if (current()) setSectionNotice({ text, at: navRef.current.active }); });
      if (current()) setSkillsProblem(problem);
    } catch { /* the core is unreachable: the core status says so, and the next open checks again */ }
    if (current()) setSkillsBusy(false);
  }, []);
  const checkSkillsHere = session.signedIn && gate === "open" && modeKnown && !remoteMode;
  useEffect(() => {
    if (!checkSkillsHere) return undefined;
    void checkSkills();
    return () => { skillsCheck.current += 1; setSkillsProblem(null); setSkillsBusy(false); };
  }, [checkSkillsHere, checkSkills]);
  const closeSkillsProblem = useCallback(() => setSkillsProblem(null), []);
  const overridden = useRef(initialSection != null);
  // A home section whose feature is off (or was not compiled in) falls back to Library, as the Mac's resolveHome does.
  const usableHome = (): SectionId => selectHome(readHome(), features.usable);
  useEffect(() => {
    if (!projectLoaded) return;
    const home = usableHome();
    const to = landingFor({ prev: prevRoot.current, now: projectRoot, home, overridden: overridden.current });
    prevRoot.current = projectRoot;
    if (to) dispatch({ type: "select", id: to });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectLoaded, projectRoot, features.ready, features.usable]);

  // Features can only change at the next start, but a stored/compiled section can disappear after it loads (e.g. a
  // direct deep link into a feature that is off): land somewhere that exists instead of showing an empty shell.
  useEffect(() => {
    if (!features.ready) return;
    if (nav.active !== "welcome" && !isSectionEnabled(nav.active, features.usable)) {
      const label = SECTIONS.find((s) => s.id === nav.active)?.label ?? "This section";
      const home = usableHome();
      setSectionNotice({ text: disabledSectionText(nav.active, label, features.compiled), at: home });
      dispatch({ type: "select", id: home });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [features.ready, features.usable, nav.active]);

  // A restarted core invalidates nothing server-side; but a fatal one cannot refresh tokens: drop them.
  useEffect(() => {
    if (view.fatal) core.clearSession();
  }, [view.fatal]);

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      // The Mac's account-menu shortcuts: Cmd+, Settings, Cmd+/ Help & Guide.
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === "," || e.key === "/")) {
        e.preventDefault();
        if (e.key === ",") dispatch({ type: "select", id: "settings" });
        else setGuideOpen(true);
        return;
      }
      const id = sectionForShortcut(e, navRef.current.mode);
      if (id) {
        e.preventDefault();
        dispatch({ type: "select", id });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // OS deep links: Chrome's /launch-app redirects to llmide://<tab>; the Rust host forwards the URL here.
  useEffect(() => {
    let off: (() => void) | null = null;
    let disposed = false;
    void import("@tauri-apps/api/event")
      .then(({ listen }) => listen<string>("deep-link", (ev) => {
        const id = deepLinkSection(ev.payload);
        if (id) dispatch({ type: "select", id });
      }))
      .then((unlisten) => { if (disposed) unlisten(); else off = unlisten; })
      .catch(() => undefined);
    return () => { disposed = true; off?.(); };
  }, []);

  // Cross-screen requests: "open this file" lands in Explorer, "go to <section>" switches (the target screen
  // reads the sticky event itself once it is mounted, see bus.ts).
  useEffect(() => {
    const offOpen = shellBus.subscribe("open-file", () => dispatch({ type: "select", id: "explorer" }));
    const offGoto = shellBus.subscribe("goto-section", (ev) => dispatch({ type: "select", id: ev.section }));
    return () => {
      offOpen();
      offGoto();
    };
  }, []);

  // A loop board's ▶ Run request is answered here, through the run manager: the Loop page need not be open.
  useEffect(() => {
    let off: (() => void) | null = null;
    let gone = false;
    void import("#loop-core/board-run-wiring.ts").then((m) => { if (gone) return; off = m.installBoardRunHandler(); }).catch(() => undefined);
    return () => { gone = true; off?.(); };
  }, []);

  const onSelect = useCallback((id: SectionId) => dispatch({ type: "select", id }), []);
  const account = useMemo<AccountActions>(
    () => ({
      openSettings: () => dispatch({ type: "select", id: "settings" }),
      openHelp: () => setGuideOpen(true),
      openPermissions: () => setPermissionsOpen(true),
      signOut: () => signOutExplicitly(),
      signOutAndForget: async () => { forgetLocalSettings(); await signOutExplicitly(); },
      disconnectPlan: () => readDisconnectPlan(core),
      disconnectAll: (plan, onStep) => disconnectAll(core, plan, signOutExplicitly, { onStep }),
    }),
    [],
  );
  const onTheme = useCallback((id: ThemeId) => applyThemeChoice(id), []);
  // Settings > Appearance changes the theme through the same store (a launch override stays unpersisted until the user picks).
  useEffect(() => subscribeTheme(() => setTheme(getTheme())), []);
  // Native app-menu commands (Settings, Quick Switch, LLM Chat, Help) arrive as host events.
  useEffect(() => {
    if (!shellHost.isAvailable()) return undefined;
    let off: (() => void) | undefined;
    let gone = false;
    void import("@tauri-apps/api/event").then(({ listen }) => listen<string>("app-menu", (ev) => {
      if (ev.payload === "menu_help") { setGuideOpen(true); return; }
      if (ev.payload === "menu_quick_switch") { if (!lockRef.current) setQuickOpen(true); return; }
      const action = menuAction(ev.payload);
      if (action) shellBus.publish(action);
    })).then((un) => { if (gone) un(); else off = un; }).catch(() => undefined);
    return () => { gone = true; off?.(); };
  }, []);

  // Older builds kept the live loop card in localStorage; the run manager is the only source now.
  useEffect(() => { forgetLegacyLiveCard(); }, []);

  const overlay = hasOverlayTitlebar(platform, hostAvailable);
  return (
    <div className="sh-app" data-platform={platform} data-overlay-titlebar={overlay ? "" : undefined}>
      <a className="sh-skip" href="#shell-main" onClick={(e) => { e.preventDefault(); main.current?.focus(); }}>
        Skip to content
      </a>
      <header className="sh-titlebar" aria-label="LLM-IDE" data-tauri-drag-region>
        <button
          type="button"
          className="sh-tool sh-tool-home"
          aria-label="Home"
          aria-current={nav.active === "welcome" || nav.active === (projectRoot ? usableHome() : "welcome") ? "page" : undefined}
          title={projectRoot ? "Home (your home section)" : "Home (Welcome)"}
          onClick={() => dispatch({ type: "select", id: projectRoot ? usableHome() : "welcome" })}
          data-controller-lock="project-switch"
          inert={controllerLocked}
        >
          <HomeIcon />
        </button>
        {/* The first look (Welcome, no project open) shows no section menu: nothing there works before a project is open.
            Remote (hub) mode keeps it: its sections work from the hub without a local project. */}
        {nav.active === "welcome" && !projectRoot && !remoteMode ? null : <SectionToolbar active={nav.active === "conflicts" ? "loop" : nav.active} onSelect={onSelect} mode={navMode} />}
        <SshBadge />
        {nav.active === "explorer" && (
          <button
            type="button"
            className="sh-icon-button sh-code-assistant"
            aria-label="Toggle Code Assistant"
            aria-controls="ex-chat-dock"
            aria-expanded={assistant.open}
            disabled={!assistant.fits}
            title={assistant.fits ? (assistant.open ? "Hide the Code Assistant" : "Show the Code Assistant") : "The window is too narrow for the Code Assistant"}
            onClick={() => globalThis.dispatchEvent?.(new Event("llmide:toggle-code-assistant"))}
          >
            <Icon name="panel-right" size={16} />
          </button>
        )}
        <ApprovalBadge onReveal={() => {
          // Go to the chat that is waiting, on the surface that owns it (it may be a dock or the popup, not Chat).
          const waiting = chatApprovalStore.first();
          if (waiting) chatApprovalStore.requestReveal(waiting);
          const section = revealSection(waiting?.surface ?? "chat", controllerBusy());
          const target = section;
          if (target === null) setSideChat(true);
          else dispatch({ type: "select", id: target as SectionId });
        }} />
        <span data-controller-lock="account" inert={controllerLocked} style={{ display: "contents" }}>
          <AccountMenu user={session.user} actions={account} mac={platform === "macos"} />
        </span>
      </header>
      <div className="sh-body">
        <div className="sh-section-column">
        <main id="shell-main" ref={main} tabIndex={-1} className="sh-main" aria-label={visibleSections.find((s) => s.id === nav.active)?.label}>
          {nav.active === "loop" || nav.active === "conflicts" ? (
            <div className="sh-loop-tabs" role="tablist" aria-label="Loop views">
              <button type="button" role="tab" aria-selected={nav.active === "loop"} className="sh-loop-tab" data-on={nav.active === "loop" || undefined} onClick={() => dispatch({ type: "select", id: "loop" })}>Editor</button>
              <button type="button" role="tab" aria-selected={nav.active === "conflicts"} className="sh-loop-tab" data-on={nav.active === "conflicts" || undefined} onClick={() => dispatch({ type: "select", id: "conflicts" })}>Board</button>
            </div>
          ) : null}
          {remoteMode ? <div className="sh-row"><RemoteProjectBar /></div> : null}
          {remoteMode && hubBanner ? <StatusBanner severity="warning" message={hubError ? `${hubBanner.title}. ${hubBanner.body}` : hubBanner.title} /> : null}
          <LiveBanner activeSection={nav.active} onOpen={() => dispatch({ type: "select", id: "live" })} />
          {crash && <CrashReportBanner notice={crash} onDismiss={dismissCrash} />}
          {gate === "restarting" && <StatusBanner severity="warning" message={keptScreensText(view.label, serverMode, sshLink)} />}
          {keepSectionNotice(sectionNotice, nav.active) && (
            <div className="sh-notice" role="status" data-testid="section-notice">
              <p>{safeText(sectionNotice!.text, 300)}</p>
              <button type="button" className="sh-button" onClick={() => setSectionNotice(null)}>Dismiss</button>
            </div>
          )}
          {notice && gate === "open" && (
            <div className="sh-notice" role="status" data-testid="project-notice">
              <p>{safeText(notice, 400)}</p>
              <button type="button" className="sh-button" onClick={dismissNotice}>Dismiss</button>
            </div>
          )}
          {mount &&
            visibleSections.filter((s) => nav.visited.includes(s.id)).map((def) => (
              <SectionSlot key={`${def.id}:${project?.root ?? ""}`} def={def} active={nav.active === def.id} projectRoot={project?.root ?? null} mode={navMode} onOpenServerFolder={serverOpener} inert={sectionInert(gate, def.id, homeReachable, controllerLocked)} />
            ))}
          {gate === "core" && homeReachable && (
            <div className="sh-notice" role="status" data-testid="core-down-notice">
              <p>{safeText(`${view.label}. ${view.detail ?? (nav.active === "settings" ? "The server settings stay open so you can fix the connection." : "Connect to the server again from this page.")}`, 300)}</p>
              <button type="button" className="sh-button" onClick={() => setOverlayHidden(true)}>Show core status</button>
            </div>
          )}
          {gate === "core" && !homeReachable && (
            <div className="sh-overlay">
              <CoreDownPanel
                view={view}
                onRetry={() => void coreStatusStore.refreshNow()}
                onStart={shellHost.isAvailable() ? () => { void invokeHost<unknown>("core_start").then(() => coreStatusStore.refreshNow()).catch(() => undefined); } : undefined}
                onOpenSettings={serverMode === "ssh" ? () => { setOverlayHidden(false); shellBus.publish({ type: "goto-section", section: "settings", anchor: "server" }); } : undefined}
              />
            </div>
          )}
          {gate === "login" && (
            <div className="sh-overlay">
              <LoginPanel client={core} gate={trustGate} getStatus={() => coreStatusStore.getSnapshot().status} />
            </div>
          )}
        </main>
        <span data-controller-lock="terminal" inert={controllerLocked} style={{ display: "contents" }}>
        <ShellTerminalDock
          activeSection={nav.active}
          projectRoot={project?.root ?? null}
          projectName={project?.name ?? ""}
          open={terminalOpen}
          onToggle={(open) => { if (!controllerLocked) setTerminalDockOpen(open); }}
        />
        </span>
        </div>
        {sideChat ? (
          <aside id="sh-side-chat" className="sh-side-chat" aria-label="Chat popup" data-controller-lock="side-chat" inert={controllerLocked} style={{ width: popupSize.w, height: popupSize.h }}>
            <div className="sh-side-chat-resize" onPointerDown={startPopupResize} title="Drag to resize" aria-hidden="true" />
            <ChatDockSlot active={gate === "open"} projectRoot={project?.root ?? null} surface="side" readOnly onCollapse={() => setSideChat(false)} />
          </aside>
        ) : null}
      </div>
      {gate === "open" ? <StatusBar
        apiWarning={apiWarning}
        theme={theme}
        onTheme={onTheme}
        chatActive={sideChat}
        onChat={() => { if (!controllerLocked) setSideChat((v) => !v); }}
        controllerLocked={controllerLocked}
        onHelp={() => setGuideOpen(true)}
        terminalItem={<span data-controller-lock="terminal" inert={controllerLocked} style={{ display: "contents" }}><ShellTerminalItem built={TERMINAL_BUILT} open={terminalOpen} onToggle={toggleTerminalDock} /></span>}
        ssh={navMode === "ssh"}
        openServerFolder={serverOpener ?? null}
      /> : null}
      {sshServer ? <ServerFolderChooser io={pickerIo} deps={pickerDeps} /> : null}
      {pickerOpen && sshServer ? (
        <FolderPicker io={pickerIo} deps={pickerDeps} onOpened={(project) => { setPickerOpen(false); announceNewProjectWarning(project); goHomeAfterOpen(); }} onClose={() => setPickerOpen(false)} />
      ) : null}
      {guideOpen ? <GuideDialog closeLabel={guideFirstRun ? "Get started" : undefined} onClose={() => { setGuideOpen(false); setGuideFirstRun(false); }} onNavigate={(section, anchor) => { setGuideOpen(false); setGuideFirstRun(false); if (anchor) shellBus.publish({ type: "goto-section", section, anchor }); else onSelect(section); }} onStartTour={(flow) => { setGuideOpen(false); setGuideFirstRun(false); startTour(flow); }} /> : null}
      {tour ? <TourOverlay tour={tour} activeSection={nav.active} onSelectSection={onSelect} onNext={nextTour} onBack={backTour} onSkip={skipTour} /> : null}
      {permissionsOpen ? <div className="sh-modal" role="dialog" aria-modal="true" aria-labelledby="sh-permissions-title"><div className="sh-modal-card"><h2 id="sh-permissions-title" className="sh-panel-title">Permissions</h2><p className="sh-panel-text">Accessibility, Screen Recording and Microphone permissions belong to the Mac app’s live-capture engine. The desktop has no capture engine, so there is nothing to grant here.</p><div className="sh-form-actions"><button type="button" className="sh-button" onClick={() => setPermissionsOpen(false)}>Close</button></div></div></div> : null}
      {skillsProblem && !guideOpen && !leave ? <SkillsProblemDialog problem={skillsProblem} busy={skillsBusy} onRetry={() => void checkSkills()} onOpenLibrary={() => { closeSkillsProblem(); onSelect("library"); }} onClose={closeSkillsProblem} /> : null}
      {leave ? <LeaveProjectDialog labels={leave.labels} onStay={cancelLeave} onLeave={confirmLeave} /> : null}
      {quickOpen ? <QuickSwitchDialog recent={recentAll.entries} activeRoot={project?.root ?? null} onOpen={(i) => { setQuickOpen(false); void openRecent(i); }} onClose={() => setQuickOpen(false)} /> : null}
    </div>
  );
}


function ApprovalBadge({ onReveal }: { onReveal: () => void }) {
  const count = useSyncExternalStore(chatApprovalStore.subscribe, chatApprovalStore.get, chatApprovalStore.get);
  if (count <= 0) return null;
  return (
    <button type="button" className="sh-approval-badge" aria-label={`${count} pending approval${plural(count)}. Open chat`} title="A chat is waiting for your approval" onClick={onReveal}>
      {count} approval{plural(count)}
    </button>
  );
}


/** Asked before a project change that would drop unsaved work (the sections remount and lose it). Stay is the default. */
export function LeaveProjectDialog({ labels, onStay, onLeave }: { labels: readonly string[]; onStay: () => void; onLeave: () => void }): ReactNode {
  const stay = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    stay.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); onStay(); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onStay]);
  return (
    <div className="sh-modal" role="alertdialog" aria-modal="true" aria-labelledby="sh-leave-title" aria-describedby="sh-leave-body">
      <div className="sh-modal-card">
        <h2 id="sh-leave-title" className="sh-panel-title">Leave this project with unsaved work?</h2>
        <div id="sh-leave-body">
          <p>Changing the project closes everything open in this one. These are not saved and would be lost:</p>
          <ul>{labels.map((l) => <li key={l}>{safeText(l, 200)}</li>)}</ul>
        </div>
        <div className="sh-form-actions">
          <button ref={stay} type="button" className="sh-button sh-button-primary" onClick={onStay}>Stay and save</button>
          <button type="button" className="sh-button sh-button-danger" onClick={onLeave}>Discard and leave</button>
        </div>
      </div>
    </div>
  );
}

function QuickSwitchDialog({ recent, activeRoot, onOpen, onClose }: { recent: readonly import("./host").RecentEntry[]; activeRoot: string | null; onOpen: (index: number) => void; onClose: () => void }): ReactNode {
  const [q, setQ] = useState("");
  const input = useRef<HTMLInputElement>(null);
  // The parent passes an inline onClose, so it changes on every render: keep the latest one in a ref and focus once.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    input.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); closeRef.current(); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const shown = quickSwitchRows(recent, activeRoot, q).map(({ entry, index }) => ({ r: entry, index }));
  return (
    <div className="sh-modal" role="dialog" aria-modal="true" aria-labelledby="sh-quick-title">
      <div className="sh-modal-card">
        <h2 id="sh-quick-title" className="sh-panel-title">Quick Switch Project</h2>
        <input ref={input} className="sh-input" value={q} placeholder="Search projects…" onChange={(e) => setQ(e.target.value)} />
        <ul className="sh-quick-list">
          {shown.map(({ r }) => <li key={r.root}><button type="button" className="sh-button sh-quick-row" disabled={r.status !== "ok" || r.openIndex === null} onClick={() => { if (r.openIndex !== null) onOpen(r.openIndex); }}><span>{safeText(r.name, 80)}</span><span className="sh-muted">{safeText(r.root, 240)}</span></button></li>)}
          {shown.length === 0 ? <li className="sh-muted">No matching projects.</li> : null}
        </ul>
        <div className="sh-form-actions"><button type="button" className="sh-button" onClick={onClose}>Cancel</button></div>
      </div>
    </div>
  );
}
