// Adapts the shell (core client, host commands, theme and project stores) to the narrow `SettingsEnv` the Settings
// screen codes against (ui/screens/settings/host.ts, core-api.ts). Everything is injected so it is tested with fakes.
//
// Host-backed items (only offered when a desktop host is present; in a plain browser Settings shows its
// "needs the desktop host" placeholder instead of pretending):
//  - archiving mode, router/cap, compress/learn, Terminal feature: host prefs (`get_prefs` / `set_prefs`, prefs.rs),
//    applied by the host at the NEXT app start.
//  - pickFolder: `pick_folder` (no side effect) then a single-use `pick_folder_redeem`; confirmTrust: `trust_confirm`.
// Still not provided: nothing blocks a macOS build; Windows/Linux hosts share the same commands.
import type { CoreClient as SettingsCoreClient, CoreResponse } from "../settings/core-api";
import { switchToSshMode } from "./host.ts";
import { decodeStorageDisk } from "../settings/storage-model";
import { nativeTrustAnswer } from "../chat/approvals/trust.ts";
import { decodeComponentStatus, decodeCoreLog, decodeRtkStatus } from "../settings/components-model";
import { decodeMemory, decodePaths } from "../settings/project-model";
import { decodeHubCheck, decodeHubLogin, decodeRemoteServerConfig, decodeRemoteSshResult } from "../settings/remote-model";
import { decodeBootstrap, decodeDeployPlan, decodeDeployReport } from "../settings/remote-deploy-model";
import { decodeTrayStatus } from "../settings/misc-model";
import { createSelfHealHost } from "./self-heal-host";
import type { CoreTrust, DiagnosticsInfo, RemoteServerConfig, SettingsEnv, SettingsHost, ThemeChoice } from "../settings/host";
import { decodeUpdateStatus, type UpdateStatusView } from "../settings/updates-model";
import { CoreError, type CoreClient } from "./core";

/**
 * True while a Loop run is live or queued in this window. The host refuses only while a step's command executes; an
 * update install or rebuild restarts the app, so it must also wait out the gap between steps. Loaded lazily (as Welcome
 * does) so Settings does not pull the run manager into its chunk.
 *
 * A module that cannot load has no runs of its own, so it answers false: treating it as busy would block core Stop and
 * Restart with a misleading "Loop run in progress" for as long as the chunk stays broken. A failed `liveRuns()` call is
 * different (the module is there but its state is unreadable), so that one still counts as busy.
 */
export async function loopWorkRunning(load: () => Promise<{ liveRuns: () => readonly unknown[] }> = () => import("#loop-core/run-manager")): Promise<boolean> {
  let runManager: { liveRuns: () => readonly unknown[] };
  try {
    runManager = await load();
  } catch (e) {
    console.warn("[settings] Loop run manager failed to load; treating as no Loop run in progress", e);
    return false;
  }
  try { return runManager.liveRuns().length > 0; } catch { return true; }
}
export const LOOP_BUSY_RESTART = "A Loop run is in progress; it would be stopped by the restart. Try again when it ends, or stop it on the Loop page.";
import { createSshServerIo } from "../settings/ssh-server-model";
import { decodePickedChoice, decodePickedFolder, decodePrefsView, type HostPrefsPatch, type HostPrefsView } from "./host-prefs";
import type { CoreStatus } from "./host";
import { noteExplicitSignOut } from "./local-session.ts";
import { clearSavedLoginRejected, setSavedLoginNote } from "./saved-login-state.ts";

export interface SettingsAdapterDeps {
  core: Pick<CoreClient, "requestRaw" | "login" | "logout">;
  coreStatus: () => CoreStatus | null;
  invoke: <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
  hostAvailable: () => boolean;
  activeProjectRoot: () => string | null;
  theme: { get(): ThemeChoice; set(t: ThemeChoice): void };
  appVersion: () => string;
  platform: () => string;
  clipboard: () => { writeText(text: string): Promise<void> } | null;
}

/** Settings' request shape over the shell client: a non-2xx answer is data, not an exception. */
/** Plain reasons for the core's install-skills refusals (never a raw code or path). */
const SKILLS_INSTALL_TEXT: Readonly<Record<string, string>> = {
  NOT_A_PROJECT: "This folder is not an LLM-IDE project yet. Use Rebuild missing folders first, then try again.",
  KIT_MISSING: "The agent skills kit is not available in this install, so there is nothing to link.",
  PYTHON_MISSING: "Python 3 is not installed where the core runs, and the agent skills installer needs it. Install Python 3 there, then try again.",
  INVALID_PATH: "The project folder could not be read.",
  INSTALL_FAILED: "The agent skills could not be installed. Check that the project folder is writable, then try again.",
};

export function settingsClientFrom(core: Pick<CoreClient, "requestRaw">): SettingsCoreClient {
  return {
    async request(method, path, body, signal, headers, timeoutMs): Promise<CoreResponse> {
      try {
        // Only set when a caller needs longer than the shell's default 30 s (a Homebrew install).
        const r = await core.requestRaw(path, { method, body, signal, headers, ...(timeoutMs ? { timeoutMs } : {}) });
        return { status: r.status, body: r.body ?? null };
      } catch (e) {
        // The shell client clears the session itself on a 401 and throws; Settings wants the status.
        if (e instanceof CoreError && e.status === 401) return { status: 401, body: { error: { code: "SESSION_EXPIRED", message: e.message } } };
        throw e;
      }
    },
  };
}

const mustDecode = (v: UpdateStatusView | null): UpdateStatusView => { if (!v) throw new Error("bad update status from host"); return v; };

export function trustOf(status: CoreStatus | null): CoreTrust {
  // An ssh forward is a core on another machine that the host reached and verified by its host key: its own label.
  if (status?.trust === "ssh_forward") return "ssh-pinned";
  if (status?.trust === "remote_pinned") return "remote-pinned";
  return status?.trust === "spawned" ? "spawned" : "adopted-unverified";
}

/** The host's git credential answer; a malformed one throws so Save shows a warning instead of a false "stored". */
function decodeGitCredential(raw: unknown): { stored: boolean; reason?: string } {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
  if (!o || typeof o.stored !== "boolean") throw new Error("the host returned an unreadable git credential answer");
  return typeof o.reason === "string" ? { stored: o.stored, reason: o.reason } : { stored: o.stored };
}

/** The host's answer for the saved local login: the email is shown, the password never comes back. */
function decodeLocalLoginStatus(raw: unknown): { saved: boolean; email: string | null } {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return { saved: o.saved === true, email: typeof o.email === "string" && o.email.length > 0 ? o.email : null };
}

export function createSettingsEnv(d: SettingsAdapterDeps): SettingsEnv {
  let launch: HostPrefsView["launch"] | null = null;
  const readPrefs = async (): Promise<HostPrefsView> => {
    const v = decodePrefsView(await d.invoke<unknown>("get_prefs"));
    if (!v) throw new Error("the desktop host returned preferences this app cannot read");
    launch = v.launch;
    return v;
  };
  const writePrefs = async (patch: HostPrefsPatch): Promise<HostPrefsView> => {
    const v = decodePrefsView(await d.invoke<unknown>("set_prefs", { patch }));
    if (!v) throw new Error("the desktop host returned preferences this app cannot read");
    launch = v.launch;
    return v;
  };
  const hostPart: Partial<SettingsHost> = d.hostAvailable()
    ? {
        getLtaMode: async () => (await readPrefs()).stored.ltaMode,
        setLtaMode: async (mode) => { await writePrefs({ ltaMode: mode }); },
        launchLtaMode: () => launch?.ltaMode ?? "off",
        getRoutePrefs: async () => { const p = (await readPrefs()).stored; return { router: p.router, cap: p.cap }; },
        setRoutePrefs: async (p) => { await writePrefs({ router: p.router, cap: p.router ? p.cap : false }); },
        getExtraPrefs: async () => { const p = (await readPrefs()).stored; return { compress: p.compress, learn: p.learn, terminal: p.terminal, continueSummary: p.continueSummary,
          hostApiTls: p.hostApiTls, hostApiRead: p.hostApiRead, hostApiCompose: p.hostApiCompose, hostApiPush: p.hostApiPush, hostApiToolApprovals: p.hostApiToolApprovals, hostApiWorkspaceWrite: p.hostApiWorkspaceWrite, hostApiShell: p.hostApiShell, sshPhoneTalk: p.sshPhoneTalk, hostApiWebOrigins: p.hostApiWebOrigins }; },
        setExtraPrefs: async (p) => { await writePrefs(p); },
        getLoopDefaults: async () => (await readPrefs()).stored.loopDefaults,
        setLoopDefaults: async (loopDefaults) => { const p = (await writePrefs({ loopDefaults })).stored; return p.loopDefaults; },
        getGraphAutoUpdate: async () => (await readPrefs()).stored.graphAutoUpdateMinutes,
        setGraphAutoUpdate: async (graphAutoUpdateMinutes) => (await writePrefs({ graphAutoUpdateMinutes })).stored.graphAutoUpdateMinutes,
        getBuildCleanGb: async () => (await readPrefs()).stored.buildCleanGb,
        setBuildCleanGb: async (buildCleanGb) => (await writePrefs({ buildCleanGb })).stored.buildCleanGb,
        getGraphMaxMb: async () => (await readPrefs()).stored.graphMaxMb,
        setGraphMaxMb: async (graphMaxMb) => (await writePrefs({ graphMaxMb })).stored.graphMaxMb,
        getUpdateChecks: async () => (await readPrefs()).stored.updateChecks,
        setUpdateChecks: async (updateChecks) => (await writePrefs({ updateChecks })).stored.updateChecks,
        getBypassSkipConfirm: async () => (await readPrefs()).stored.bypassSkipConfirm,
        // The host shows the dialog itself; only a boolean `true` back counts as "now on".
        setBypassSkipConfirm: async (on) => (await d.invoke<unknown>("bypass_skip_confirm_set", { enabled: on })) === true,
        updateStatus: async () => mustDecode(decodeUpdateStatus(await d.invoke<unknown>("update_status"))),
        checkForUpdate: async () => mustDecode(decodeUpdateStatus(await d.invoke<unknown>("update_check"))),
        installUpdate: async () => {
          if (await loopWorkRunning()) throw new Error(LOOP_BUSY_RESTART);
          return (await d.invoke<unknown>("update_install")) === true;
        },
        async pickFolder(title) {
          const choice = decodePickedChoice(await d.invoke<unknown>("pick_folder", { title }));
          if (!choice) return null;
          const path = decodePickedFolder(await d.invoke<unknown>("pick_folder_redeem", { token: choice.token }));
          if (!path) throw new Error("the desktop host returned a folder this app cannot use");
          return path;
        },
        confirmTrust: (path) => nativeTrustAnswer(path, (p) => d.invoke<unknown>("trust_confirm", { path: p })),
        async getFeatureProfile() {
          const v = await readPrefs();
          return { stored: v.stored.features, launch: v.launch.features };
        },
        async setFeatureProfile(features) {
          const v = await writePrefs({ features });
          return { stored: v.stored.features, launch: v.launch.features };
        },
        async getBackendConfig() {
          const p = (await readPrefs()).stored;
          return { source: p.backendSource, node: p.backendNode, dir: p.backendDir, port: p.backendPort, autoStart: p.backendAutoStart };
        },
        async setBackendConfig(patch) {
          // Node and folder are host-only (set by the native pickers); the webview sends the source toggle, port and launch toggle.
          const cur = (await readPrefs()).stored;
          const next = {
            backendSource: patch.source ?? cur.backendSource,
            backendPort: patch.port ?? cur.backendPort,
            backendAutoStart: patch.autoStart ?? cur.backendAutoStart,
          };
          const v = await writePrefs(next);
          const p = v.stored;
          return { source: p.backendSource, node: p.backendNode, dir: p.backendDir, port: p.backendPort, autoStart: p.backendAutoStart };
        },
        async getRemoteServer() {
          const stored = (await readPrefs()).stored.remoteServer;
          const config = decodeRemoteServerConfig(stored);
          if (!config) throw new Error("the desktop host returned remote settings this app cannot read");
          return config;
        },
        async setRemoteServer(config: RemoteServerConfig) {
          // Only the non-secret fields are sent: mode, host, port, user, key PATH and label. Key contents never leave disk.
          // The host resets ssh_auth to key when the block omits it, so the stored SSH login and host pin ride along.
          const stored = (await readPrefs()).stored.remoteServer;
          const block = { mode: config.mode, host: config.host, port: config.port, user: config.user, keyPath: config.keyPath, label: config.label, hubUrl: config.hubUrl, tlsPin: config.tlsPin, sshAuth: stored.sshAuth, sshHostPin: stored.sshHostPin };
          const v = await writePrefs({ remoteServer: block });
          const saved = decodeRemoteServerConfig(v.stored.remoteServer);
          if (!saved) throw new Error("the desktop host returned remote settings this app cannot read");
          return saved;
        },
        async testRemoteSsh(config: RemoteServerConfig) {
          const target = { host: config.host.trim(), port: config.port, user: config.user.trim(), keyPath: config.keyPath.trim() };
          const result = decodeRemoteSshResult(await d.invoke<unknown>("remote_ssh_test", { target }));
          if (!result) throw new Error("the desktop host returned an SSH result this app cannot read");
          return result;
        },
        async remoteDeployPlan(target, domain, reviewAck) {
          const plan = decodeDeployPlan(await d.invoke<unknown>("remote_deploy_plan", { target, domain, reviewAck }));
          if (!plan) throw new Error("the desktop host returned a deploy plan this app cannot read");
          return plan;
        },
        async remoteDeployBootstrap(target) {
          const b = decodeBootstrap(await d.invoke<unknown>("remote_deploy_bootstrap", { target }));
          if (!b) throw new Error("the desktop host returned a bootstrap result this app cannot read");
          return b;
        },
        async confirmRemoteSshHostKey(config, hostKeyType, fingerprint) {
          const target = { host: config.host.trim(), port: config.port, user: config.user.trim(), keyPath: config.keyPath.trim() };
          await d.invoke("remote_ssh_confirm", { target, hostKeyType, fingerprint });
        },
        async remoteDeployRun(target, planId, confirmation) {
          const r = decodeDeployReport(await d.invoke<unknown>("remote_deploy_run", { target, planId, confirmation }));
          if (!r) throw new Error("the desktop host returned a deploy report this app cannot read");
          return r;
        },
        async remoteDeployLock(target) { await d.invoke("remote_deploy_lock", { target }); },
        async remoteDeployRollback(target, force = false) { await d.invoke("remote_deploy_rollback", { target, force }); },
        async remoteTlsProbe(hubUrl) {
          const r = await d.invoke<{ fingerprint?: unknown; webPki?: unknown }>("remote_tls_probe", { hubUrl });
          if (!r || typeof r.fingerprint !== "string" || !/^sha256:[A-Za-z0-9_-]{43}$/.test(r.fingerprint)) throw new Error("the desktop host returned an invalid TLS fingerprint");
          return { fingerprint: r.fingerprint, webPki: r.webPki === true };
        },
        async remoteTlsPin(hubUrl, fingerprint) { await d.invoke("remote_tls_pin", { hubUrl, fingerprint }); },
        async remoteTlsUnpin(hubUrl) { await d.invoke("remote_tls_unpin", { hubUrl }); },
        async remoteHubCheck(hubUrl) {
          const c = decodeHubCheck(await d.invoke<unknown>("remote_hub_check", { hubUrl }));
          if (!c) throw new Error("the desktop host returned a hub check this app cannot read");
          return c;
        },
        async remoteHubLogin(hubUrl, email, password) {
          const l = decodeHubLogin(await d.invoke<unknown>("remote_hub_login", { hubUrl, email, password }));
          if (!l) throw new Error("the desktop host returned a hub session this app cannot read");
          return l;
        },
        sshServer: createSshServerIo(d.invoke),
        async restartApp() { await d.invoke("app_restart"); },
        async switchSshServer() {
          // The confirmed switch: save the SSH mode, then restart so the app works on the server.
          await switchToSshMode(d.invoke);
          await d.invoke("app_restart");
        },
        async remoteSessionClear() { await d.invoke("remote_session_clear"); },
        async remoteUpdate(target, version, confirmation, hubUrl, force = false) { await d.invoke("remote_update", { target, version, confirmation, hubUrl, force }); },
        async remoteBackupNow(target) { await d.invoke("remote_backup_now", { target }); },
        async remoteLogs(target, lines) { const r = await d.invoke<unknown>("remote_logs", { target, lines }); return typeof r === "string" ? r : ""; },
        async remoteDiagnostics(target) { return await d.invoke("remote_diagnostics", { target }); },
        async remoteUninstall(target, confirmation, purge) { await d.invoke("remote_uninstall", { target, confirmation, purge }); },
        async pickNode() {
          const r = await d.invoke<unknown>("backend_pick_node");
          return typeof r === "string" && r.length > 0 ? r : null;
        },
        async pickBackendDir() {
          const r = await d.invoke<unknown>("backend_pick_dir");
          return typeof r === "string" && r.length > 0 ? r : null;
        },
        async detectBackend() {
          const raw = await d.invoke<unknown>("backend_detect");
          const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
          return { node: typeof o.node === "string" ? o.node : "", dir: typeof o.dir === "string" ? o.dir : "" };
        },
        async coreStop() {
          // A Loop step's agent runs in the core: stopping it mid-run would lose the step's edits.
          if (await loopWorkRunning()) throw new Error(LOOP_BUSY_RESTART);
          await d.invoke<unknown>("core_stop");
        },
        async coreStart() {
          await d.invoke<unknown>("core_start");
        },
        async coreRestart() {
          // A Loop step's agent runs in the core: stopping it mid-run would lose the step's edits.
          if (await loopWorkRunning()) throw new Error(LOOP_BUSY_RESTART);
          await d.invoke<unknown>("core_restart");
        },
        async cloneRepository(args) {
          // grant is read by the host only in SSH mode; local mode ignores it.
          const raw = await d.invoke<unknown>("repo_clone", { provider: args.provider, url: args.url, token: args.token, grant: args.grant });
          const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
          if (typeof o.path !== "string" || typeof o.name !== "string") throw new Error("the host returned no cloned path");
          return { path: o.path, name: o.name };
        },
        async saveGitCredential(args) {
          return decodeGitCredential(await d.invoke<unknown>("git_credential_save", { provider: args.provider, baseUrl: args.baseUrl, token: args.token }));
        },
        async eraseGitCredential(args) {
          return decodeGitCredential(await d.invoke<unknown>("git_credential_erase", { provider: args.provider, baseUrl: args.baseUrl }));
        },
        async rememberRepoToken(args) {
          await d.invoke<unknown>("repo_token_remember", { provider: args.provider, baseUrl: args.baseUrl, token: args.token });
        },
        async forgetRepoToken(args) {
          await d.invoke<unknown>("repo_token_forget", { provider: args.provider });
        },
        async rebuildFeatures(features) {
          if (await loopWorkRunning()) return { started: false, message: LOOP_BUSY_RESTART };
          const raw = await d.invoke<unknown>("feature_rebuild", { features });
          const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
          return {
            started: o.started === true,
            message: typeof o.message === "string" ? o.message.slice(0, 300) : "The rebuild did not start.",
          };
        },
        async mermaidStatus() {
          const s = decodeComponentStatus(await d.invoke<unknown>("mermaid_runtime_status"));
          if (!s) throw new Error("the desktop host returned a component status this app cannot read");
          return s;
        },
        async installMermaid() {
          const s = decodeComponentStatus(await d.invoke<unknown>("mermaid_runtime_install"));
          if (!s) throw new Error("the desktop host returned a component status this app cannot read");
          return s;
        },
        async removeMermaid() {
          const s = decodeComponentStatus(await d.invoke<unknown>("mermaid_runtime_remove"));
          if (!s) throw new Error("the desktop host returned a component status this app cannot read");
          return s;
        },
        selfHeal: createSelfHealHost(d),
        async coreLog() {
          const l = decodeCoreLog(await d.invoke<unknown>("core_log_read"));
          if (!l) throw new Error("the desktop host returned a log this app cannot read");
          return l;
        },
        async clearCoreLog() {
          await d.invoke<unknown>("core_log_clear");
        },
        async storageReport() {
          const r = decodeStorageDisk(await d.invoke<unknown>("storage_report"));
          if (!r) throw new Error("the desktop host returned a storage report this app cannot read");
          return r;
        },
        async clearStorage(id: string) {
          const n = await d.invoke<unknown>("storage_clear", { id });
          return typeof n === "number" && Number.isFinite(n) ? n : 0;
        },
        async projectPaths() {
          const p = decodePaths(await d.invoke<unknown>("project_paths"));
          if (!p) throw new Error("the desktop host returned a project layout this app cannot read");
          return p;
        },
        async rebuildProjectFolders() {
          await d.invoke<unknown>("project_rebuild_folders");
        },
        async installProjectSkills(root) {
          const r = await d.core.requestRaw("/kb/project/install-skills", { method: "POST", body: { path: root, language: "en" } });
          const body = (typeof r.body === "object" && r.body !== null ? r.body : {}) as { ok?: unknown; error?: { code?: unknown } };
          if (r.status >= 200 && r.status < 300 && body.ok !== false) return { ok: true as const };
          const code = typeof body.error?.code === "string" ? body.error.code : "";
          return { ok: false as const, reason: SKILLS_INSTALL_TEXT[code] ?? "The agent skills could not be installed. Try again." };
        },
        async projectMemory() {
          const m = decodeMemory(await d.invoke<unknown>("project_memory"));
          if (!m) throw new Error("the desktop host returned project memory this app cannot read");
          return m;
        },
        async revealPath(relPath) {
          await d.invoke<unknown>("reveal_in_os", { relPath });
        },
        async rtkStatus() {
          const s = decodeRtkStatus(await d.invoke<unknown>("rtk_status"));
          if (!s) throw new Error("the desktop host returned an rtk status this app cannot read");
          return s;
        },
        async installRtk() {
          const s = decodeRtkStatus(await d.invoke<unknown>("rtk_install"));
          if (!s) throw new Error("the desktop host returned an rtk status this app cannot read");
          return s;
        },
        async getTrayIcon() {
          const s = decodeTrayStatus(await d.invoke<unknown>("tray_status"));
          if (!s) throw new Error("the desktop host returned a tray status this app cannot read");
          return s.iconVisible;
        },
        async setTrayIcon(on) {
          const s = decodeTrayStatus(await d.invoke<unknown>("tray_set_icon_visible", { visible: on }));
          if (!s) throw new Error("the desktop host returned a tray status this app cannot read");
          return s.iconVisible;
        },
        async getKeepRunning() {
          const s = decodeTrayStatus(await d.invoke<unknown>("tray_status"));
          if (!s) throw new Error("the desktop host returned a tray status this app cannot read");
          return s.closeToTray;
        },
        async setKeepRunning(on) {
          const s = decodeTrayStatus(await d.invoke<unknown>("tray_set_close_to_tray", { enabled: on }));
          if (!s) throw new Error("the desktop host returned a tray status this app cannot read");
          return s.closeToTray;
        },
      }
    : {};
  const host: SettingsHost = {
    async diagnostics(): Promise<DiagnosticsInfo> {
      return { appVersion: d.appVersion(), coreTrust: trustOf(d.coreStatus()), coreLogPath: d.coreStatus()?.core_log_path ?? null, platform: d.platform(), coreUrl: d.coreStatus()?.url ?? null, coreState: d.coreStatus()?.state ?? null };
    },
    getTheme: () => d.theme.get(),
    setTheme: (t) => {
      d.theme.set(t);
      // Mirrored into the host's prefs.json so the choice survives a cleared webview store. Best effort.
      if (d.hostAvailable()) void writePrefs({ theme: t }).catch(() => undefined);
    },
    ...hostPart,
    activeProjectPath: () => d.activeProjectRoot(),
    async notesFolderPath() {
      if (!d.hostAvailable()) return null;
      const r = await d.invoke<{ root?: unknown } | null>("notes_root_get");
      return r && typeof r.root === "string" ? r.root : null;
    },
    async copyText(text) {
      const c = d.clipboard();
      if (!c) throw new Error("clipboard unavailable");
      await c.writeText(text);
    },
    async signIn(email, password) {
      await d.core.login(email, password);
    },
    async signOut() {
      noteExplicitSignOut();
      await d.core.logout();
      // A new sign-in starts with a clean slate: a refused-password notice from an earlier attempt must not outlive it.
      clearSavedLoginRejected();
      setSavedLoginNote(null);
      // An explicit sign-out in local or ssh mode also forgets the saved login (ssh: the one kept for this server;
      // never hub). A failure is not swallowed here: the Saved login row then still shows the login, and the user
      // can forget it there.
      const mode = d.coreStatus()?.mode;
      if (mode === "local" || mode === "ssh") await d.invoke("local_login_forget");
    },
    async localLoginStatus() {
      return decodeLocalLoginStatus(await d.invoke<unknown>("local_login_status"));
    },
    async localLoginChange(email, password) {
      // The host verifies the password with the local core before it stores anything, so a wrong password cannot
      // replace a working one. The current webview session is left as it is.
      await d.invoke("local_login_save", { email, password });
    },
    async localLoginForget() {
      await d.invoke("local_login_forget");
    },
  };
  return { client: settingsClientFrom(d.core), host };
}
