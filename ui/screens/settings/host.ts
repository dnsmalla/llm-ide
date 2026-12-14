// What Settings needs from the desktop shell. S-A publishes ui/screens/shell/host.ts and
// core.ts; until they land this is the narrow interface Settings codes against, and the
// shell adapts to it with one small adapter (no duplicate of their code lives here).
// Every method that is not available yet is optional: the card then shows a "needs the
// desktop host" placeholder instead of pretending.

import type { CoreClient, CoreResponse } from "./core-api.ts";
import type { LoopDefaults, SshAuth } from "../shell/host-prefs.ts";
import type { UpdateStatusView } from "./updates-model.ts";
import type { SshServerIo } from "./ssh-server-model.ts";
import type { TrustApproval } from "./decoders.ts";

export type ThemeChoice = "dark" | "light" | "midnight";

/** How the shell came to talk to its core. */
export type CoreTrust = "spawned" | "adopted-unverified" | "remote-pinned" | "ssh-pinned";

/** Server & Backend's editable backend settings (source-checkout mode). */
export interface BackendConfig {
  source: boolean;
  node: string;
  dir: string;
  /** 0 = the app's default 3457-3459 range. */
  port: number;
  autoStart: boolean;
}

/** Settings → Server & Backend → Remote server. `ssh`: the core runs on a Linux server behind an ssh forward. */
export type ServerMode = "local" | "remote" | "ssh";

/** Non-secret remote connection settings. `keyPath` names the user's key file; its contents are never stored. */
export interface RemoteServerConfig {
  mode: ServerMode;
  host: string;
  port: number;
  user: string;
  keyPath: string;
  label: string;
  /** `https://<hub>` and its leaf SPKI pin; empty until probed and confirmed. */
  hubUrl: string;
  tlsPin: string;
}

/** The SSH server target the `remote_ssh_server_*` commands take. Never holds a password (passed per call). */
export interface SshServerTarget {
  host: string;
  port: number;
  user: string;
  keyPath: string;
  auth: SshAuth;
}

/** `remote_ssh_server_test` / `_confirm`: the host key to confirm, and (once trusted) the server's probe. */
export interface SshServerTest {
  hostKeyType: string;
  fingerprint: string;
  trusted: boolean;
  changed: boolean;
  os: string | null;
  arch: string | null;
  freeMb: number | null;
  installedVersion: string | null;
  /** `missing` or the Claude Code version text; null until the key is trusted. */
  claude: string | null;
  /** The server's glibc version (`x.y`), or null when unknown or when an older host does not send it. */
  glibc: string | null;
}

/** The ssh server link as Settings shows it. `off`: not ssh mode; `restart_required`: saved, applies at the next start. */
export type SshServerLink = "off" | "restart_required" | "connecting" | "connected" | "reconnecting" | "needs_password" | "failed" | "stopped";

/** `remote_ssh_server_*` status answer. */
export interface SshServerStatus {
  link: SshServerLink;
  host: string;
  port: number;
  user: string;
  localUrl: string;
  version: string;
  claude: string;
  error: string | null;
  /** False when this build holds no Linux server bundle, so SSH mode cannot connect. An older host omits it (read as true). */
  bundleAvailable: boolean;
  /** Connect only: set when the connect worked but a Keychain step did not (a sentence to show; the connect stands). */
  warning?: string | null;
}

/** What the host's `remote_ssh_test` reports after a successful connection. */
export interface RemoteSshResult {
  host: string;
  port: number;
  user: string;
  hostKeyType: string;
  fingerprint: string;
  uname: string;
  node: boolean;
  nodePath: string | null;
  nodeVersion: string | null;
}

export interface DiagnosticsInfo {
  appVersion: string;
  coreTrust: CoreTrust;
  coreLogPath: string | null;
  platform: string;
  /** The core URL this launch is using (desktop-managed; absent on older hosts). */
  coreUrl?: string | null;
  /** The host's core phase, for the Start/Stop/Restart controls. */
  coreState?: string | null;
}

/** One optional component the host can install on demand (the Mermaid diagram renderer today). */
export interface ComponentStatus {
  installed: boolean;
  version: string;
  sizeBytes: number;
  /** The download host named by the embedded pin (shown before an install). */
  host: string;
}

/** One thing the desktop keeps on disk (Settings > Storage). Clear is by id; the page never supplies a path. */
export interface StorageItem {
  id: string;
  label: string;
  location: string;
  bytes: number;
  kind: "data" | "cache" | "log" | "work" | "build";
  clearable: boolean;
  note: string;
}
export interface StorageDiskReport {
  items: StorageItem[];
  totalBytes: number;
}

/** The core's log tail as the Server & Backend group shows it. Paths come from the host, never the page. */
export interface CoreLogText {
  path: string;
  text: string;
  exists: boolean;
}

/** One canonical project folder and whether it exists (read-only, from the active project root). */
export interface ProjectFolder {
  name: string;
  exists: boolean;
}

export interface ProjectPaths {
  root: string;
  /** The KB project id from system/project.json (not the DocGen hash). */
  id: string;
  folders: ProjectFolder[];
  /** True when system/project.json exists; an older host omits it. */
  isProject: boolean;
}

export interface ProjectMemoryFile {
  name: string;
  /** Project-relative, for `reveal_in_os`. */
  path: string;
  sizeBytes: number;
}

export interface ProjectGraph {
  path: string;
  sizeBytes: number;
}

export interface ProjectMemory {
  root: string;
  graph: ProjectGraph | null;
  files: ProjectMemoryFile[];
}

/** rtk detection for the Token Saving group (it shrinks shell output for the user's own Claude Code). */
export interface RtkStatus {
  installed: boolean;
  version: string | null;
  /** Homebrew is present, so Install can run. */
  canInstall: boolean;
}

/** A Self-Heal run's worktree (plan B; `self_heal_prepare`). */
export interface SelfHealPrepared {
  mainRepo: string;
  worktreePath: string;
  branch: string;
  baseCommit: string;
}

/** `self_heal_verify`: the answered batch, whether make regression passed and whether a diff is left. */
export interface SelfHealVerified {
  batch: string;
  passed: boolean;
  timedOut: boolean;
  hasChanges: boolean;
  reverted: string[];
  output: string;
}

/** `self_heal_diff`: the text shown, and the id of the exact patch Apply will apply. */
export interface SelfHealDiff {
  text: string;
  truncated: boolean;
  patchId: string;
  files: string[];
  /** Existing test files the patch modifies or deletes: warned about before Apply, never blocked. */
  existingTests: string[];
}

/** Plan B's fix run (debug desktop builds). Host commands take a run id only; `agentRun` is the core's Loop agent
 *  with a long client timeout; `flushIncidents` posts the reports the run produced before its outcome. */
export interface SelfHealHost {
  source(): Promise<string>;
  prepare(runId: string, batch: string): Promise<SelfHealPrepared>;
  agentRun(body: Record<string, unknown>): Promise<CoreResponse>;
  verify(runId: string): Promise<SelfHealVerified>;
  diff(runId: string): Promise<SelfHealDiff>;
  apply(runId: string, patchId: string): Promise<{ drifted: boolean }>;
  remove(runId: string): Promise<void>;
  flushIncidents(): Promise<void>;
}

export interface SettingsHost {
  /** Versions and core trust state (nonce verified = "spawned"). */
  diagnostics(): Promise<DiagnosticsInfo>;
  /** Persisted theme (S-A prefs). */
  getTheme?(): ThemeChoice;
  setTheme?(theme: ThemeChoice): void;
  /** Native folder dialog (S-A/S-E host command). Resolves null when cancelled. */
  pickFolder?(title: string): Promise<string | null>;
  /** The feature profile: what is stored for the next start and what this launch actually runs. */
  getFeatureProfile?(): Promise<{ stored: string[]; launch: string[] }>;
  /** Writes the profile (empty = every feature). The core picks it up at the next start. */
  setFeatureProfile?(features: string[]): Promise<{ stored: string[]; launch: string[] }>;
  /** Starts a reduced build from the source checkout with `features` compiled in; the app restarts when it is ready. */
  rebuildFeatures?(features: string[]): Promise<{ started: boolean; message: string }>;
  getBackendConfig?(): Promise<BackendConfig>;
  setBackendConfig?(patch: Partial<BackendConfig>): Promise<BackendConfig>;
  pickNode?(): Promise<string | null>;
  pickBackendDir?(): Promise<string | null>;
  detectBackend?(): Promise<{ node: string; dir: string }>;
  /** Remote server choice and non-secret SSH fields (host prefs; the key PATH only, never key contents). */
  getRemoteServer?(): Promise<RemoteServerConfig>;
  setRemoteServer?(config: RemoteServerConfig): Promise<RemoteServerConfig>;
  /** Host command `remote_ssh_test`: starts system ssh with a fixed argv and returns the fingerprint/uname/node. */
  testRemoteSsh?(config: RemoteServerConfig): Promise<RemoteSshResult>;
  /** R-034 #7: confirm the host-key fingerprint for this app session; deploy/update/uninstall refuse until then. */
  confirmRemoteSshHostKey?(config: RemoteServerConfig, hostKeyType: string, fingerprint: string): Promise<void>;
  /** Phase 2: read-only SSH preflight; the host returns a plan with blockers, warnings and a typed confirmation. */
  remoteDeployPlan?(target: { host: string; port: number; user: string; keyPath: string }, domain: string, reviewAck: boolean): Promise<unknown>;
  /** Phase 2: upload the fixed helper and install its exact sudoers line. */
  remoteDeployBootstrap?(target: { host: string; port: number; user: string; keyPath: string }): Promise<unknown>;
  /** Phase 2: the confirmed deploy (stops before registration is locked). */
  remoteDeployRun?(target: { host: string; port: number; user: string; keyPath: string }, planId: string, confirmation: string): Promise<unknown>;
  /** Phase 2: close registration after the owner exists. */
  remoteDeployLock?(target: { host: string; port: number; user: string; keyPath: string }): Promise<void>;
  /** Phase 2: restore the previous release. */
  remoteDeployRollback?(target: { host: string; port: number; user: string; keyPath: string }, force?: boolean): Promise<void>;
  /** URL-first: reachability + TLS/health for a public hub URL, without credentials. */
  remoteHubCheck?(hubUrl: string): Promise<import("./remote-model.ts").HubCheck>;
  /** URL-first: log in at `/auth/login`; the host stores the refresh token in the OS keychain. */
  remoteHubLogin?(hubUrl: string, email: string, password: string): Promise<import("./remote-model.ts").HubLogin>;
  /** Probe the hub's leaf SPKI (normal chain validation) and return the fingerprint to show. */
  remoteTlsProbe?(hubUrl: string): Promise<{ fingerprint: string; webPki?: boolean }>;
  /** Store hub URL + confirmed leaf SPKI pin (only after the user trusts it). */
  remoteTlsPin?(hubUrl: string, fingerprint: string): Promise<void>;
  /** Remove the optional pin and return to public-CA trust. */
  remoteTlsUnpin?(hubUrl: string): Promise<void>;
  /** Restart the app so a saved mode change takes effect. */
  restartApp?(): Promise<void>;
  /** The confirmed "Switch to this server now": saves the SSH mode, then restarts. Never called by Cancel. */
  switchSshServer?(): Promise<void>;
  /** Settings → Server & Backend → SSH server: the `remote_ssh_server_*` commands. Absent in a plain browser. */
  sshServer?: SshServerIo;
  remoteUpdate?(target: { host: string; port: number; user: string; keyPath: string }, version: string, confirmation: string, hubUrl: string, force?: boolean): Promise<void>;
  remoteBackupNow?(target: { host: string; port: number; user: string; keyPath: string }): Promise<void>;
  remoteLogs?(target: { host: string; port: number; user: string; keyPath: string }, lines: number): Promise<string>;
  remoteDiagnostics?(target: { host: string; port: number; user: string; keyPath: string }): Promise<{ service: string; diskFreeMb: number; version: string | null; lastBackup: string | null; lastBackupAgeSec?: number | null; health: string | null }>;
  remoteUninstall?(target: { host: string; port: number; user: string; keyPath: string }, confirmation: string, purge: boolean): Promise<void>;
  /** Stop/start the app-managed core from Settings (and the core-down panel for Start). */
  coreStop?(): Promise<void>;
  coreStart?(): Promise<void>;
  coreRestart?(): Promise<void>;
  /**
   * Clones a saved repository into the active project's code/ folder (token optional for public repos). `grant` is the
   * SSH server's single-use clone grant; the server redeems it for the saved token, so the token never reaches here.
   */
  cloneRepository?(args: { provider: "github" | "gitlab"; url: string; token?: string; grant?: string }): Promise<{ path: string; name: string }>;
  /**
   * Local mode: stores / erases the provider token in the machine's git credential helper, so clone, pull and push
   * work after a restart. `stored: false` carries a `reason` (`ssh`, `remote`, `not_stored`, `not_removed`, `git_missing`); a failure throws.
   */
  saveGitCredential?(args: { provider: "github" | "gitlab"; baseUrl?: string; token: string }): Promise<{ stored: boolean; reason?: string }>;
  eraseGitCredential?(args: { provider: "github" | "gitlab"; baseUrl?: string }): Promise<{ stored: boolean; reason?: string }>;
  /** Keeps the saved token in this Mac's keychain, so the host can restore it into the next core it connects to. */
  rememberRepoToken?(args: { provider: "github" | "gitlab"; baseUrl?: string; token: string }): Promise<void>;
  forgetRepoToken?(args: { provider: "github" | "gitlab" }): Promise<void>;
  /** Active project folder, if the shell has one. */
  activeProjectPath?(): string | null;
  notesFolderPath?(): Promise<string | null>;
  /** Native clipboard (a webview clipboard call can be blocked). */
  copyText(text: string): Promise<void>;
  /** The live-then-archive switch lives in host prefs, applied at next start. */
  getLtaMode?(): Promise<"off" | "shadow" | "on">;
  setLtaMode?(mode: "off" | "shadow" | "on"): Promise<void>;
  /** The mode this launch runs with, to show "applies at next start". */
  launchLtaMode?(): "off" | "shadow" | "on";
  /** Per-chat router and token-cap switches: host prefs read when the backend next starts. */
  getRoutePrefs?(): Promise<{ router: boolean; cap: boolean }>;
  setRoutePrefs?(prefs: { router: boolean; cap: boolean }): Promise<void>;
  /** Further host prefs read when the app/backend next starts: prompt compression, learned limits, the Terminal
   *  feature, ended-chat continuation, and the five Host API v1 capabilities. */
  getExtraPrefs?(): Promise<{ compress: boolean; learn: boolean; terminal: boolean; continueSummary: boolean; hostApiTls: boolean; hostApiRead: boolean; hostApiCompose: boolean; hostApiPush: boolean; hostApiToolApprovals: boolean; hostApiWorkspaceWrite: boolean; hostApiShell: boolean; sshPhoneTalk: boolean; hostApiWebOrigins: string[] }>;
  setExtraPrefs?(prefs: Partial<{ compress: boolean; learn: boolean; terminal: boolean; continueSummary: boolean; hostApiTls: boolean; hostApiRead: boolean; hostApiCompose: boolean; hostApiPush: boolean; hostApiToolApprovals: boolean; hostApiWorkspaceWrite: boolean; hostApiShell: boolean; sshPhoneTalk: boolean; hostApiWebOrigins: string[] }>): Promise<void>;
  /** App-wide defaults for loops added to a newly detected project. */
  getLoopDefaults?(): Promise<LoopDefaults>;
  setLoopDefaults?(defaults: LoopDefaults): Promise<LoopDefaults>;
  /** Minutes between automatic Code Graph refreshes (0 = off; 5-1440 otherwise). */
  getGraphAutoUpdate?(): Promise<number>;
  setGraphAutoUpdate?(minutes: number): Promise<number>;
  /** GB the Rust debug build output may reach before the app clears it at start (0 = never; 0-500). */
  getBuildCleanGb?(): Promise<number>;
  setBuildCleanGb?(gb: number): Promise<number>;
  /** Largest graph file the host reads, in MB (16-400; applies at once). */
  getGraphMaxMb?(): Promise<number>;
  setGraphMaxMb?(mb: number): Promise<number>;
  /** Daily signed-update check (host pref, applies at once). */
  getUpdateChecks?(): Promise<boolean>;
  setUpdateChecks?(on: boolean): Promise<boolean>;
  /** The host updater: cached status, a network check, and install (native confirm, then restart). */
  updateStatus?(): Promise<UpdateStatusView>;
  checkForUpdate?(): Promise<UpdateStatusView>;
  /** false = the user cancelled the native dialog. */
  installUpdate?(): Promise<boolean>;
  /** "Don't ask before Bypass" (host pref, applies at once). Turning it ON shows the host's own native dialog; the
   *  answer is the value now stored, so a declined dialog resolves false. Turning it off asks nothing. */
  getBypassSkipConfirm?(): Promise<boolean>;
  setBypassSkipConfirm?(on: boolean): Promise<boolean>;
  /** Native, default-Cancel confirmation for trusting a folder (fixed text naming the path). Resolves null when the user
   *  declines; on accept, the path the dialog showed and the host's token for it (sent with the PUT); undefined when this
   *  mode has no native dialog (hub). A failure rejects. */
  confirmTrust?(path: string): Promise<TrustApproval | null | undefined>;
  /** The optional-component store (Mermaid): status, and install/remove behind the host's native dialogs. */
  mermaidStatus?(): Promise<ComponentStatus>;
  installMermaid?(): Promise<ComponentStatus>;
  removeMermaid?(): Promise<ComponentStatus>;
  /** Self-Heal's fix run (plan B): present only with a desktop host; its commands refuse in a release build. */
  selfHeal?: SelfHealHost;
  /** Old Mac app data: read-only status, then the explicit one-time import (native confirmation). */
  /** The core's log tail for the Server & Backend group (fixed paths under the app data dir, bounded). */
  coreLog?(): Promise<CoreLogText>;
  clearCoreLog?(): Promise<void>;
  /** Real disk use of everything the desktop keeps, and a clear (by item id) for the safe-to-delete parts; returns bytes freed. */
  storageReport?(): Promise<StorageDiskReport>;
  clearStorage?(id: string): Promise<number>;
  /** The open project's layout and memory files (read-only, host-resolved; the page never supplies a path). */
  projectPaths?(): Promise<ProjectPaths>;
  /** Re-create the active project's missing canonical folders (never overwrites existing files). */
  rebuildProjectFolders?(): Promise<void>;
  /** Install (or repair) the agent skills kit in the project at `root`. Resolves a plain reason when the core declines. */
  installProjectSkills?(root: string): Promise<{ ok: true } | { ok: false; reason: string }>;
  projectMemory?(): Promise<ProjectMemory>;
  /** Reveals a project-relative path in the OS file manager (the host re-checks it against the root). */
  revealPath?(relPath: string): Promise<void>;
  /** rtk (Token Saving): detect, and install through Homebrew behind the host's native confirmation. */
  rtkStatus?(): Promise<RtkStatus>;
  installRtk?(): Promise<RtkStatus>;
  /** The menu-bar icon switch (host tray). Hidden also disables close-to-tray in the host. */
  getTrayIcon?(): Promise<boolean>;
  setTrayIcon?(on: boolean): Promise<boolean>;
  /** Close-to-tray: closing the window hides it and keeps the core running. Needs a visible menu-bar icon. */
  getKeepRunning?(): Promise<boolean>;
  setKeepRunning?(on: boolean): Promise<boolean>;
  /** Sign-in/out through the shell's core client, which owns the tokens. */
  signIn?(email: string, password: string): Promise<void>;
  signOut?(): Promise<void>;
  /** Clear the hub refresh token held in the OS keychain (remote mode). */
  remoteSessionClear?(): Promise<void>;
  /** Local mode: whether a login is saved in the keychain, and its email. The password is never read back. */
  localLoginStatus?(): Promise<{ saved: boolean; email: string | null }>;
  /** Local mode: verifies the email and password by signing in to the local core, then saves them. */
  localLoginChange?(email: string, password: string): Promise<void>;
  /** Local mode: removes the saved login from the keychain (the session itself is not signed out). */
  localLoginForget?(): Promise<void>;
}

export interface SettingsEnv {
  client: CoreClient;
  host: SettingsHost;
  /** The host's server mode; remote and ssh hide the local-only groups. */
  serverMode?: ServerMode;
}
