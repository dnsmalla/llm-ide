// State machine of the Extensions screen (Installed / Browse / Install). Framework-free: components
// subscribe through `subscribe` / `getSnapshot` (useSyncExternalStore) and call the actions below.
//
// Rules this file keeps (each has a test):
//  - appearing reads only the core's cached lists (`installed`, `active`, cached `catalog`); every request
//    that reaches GitHub or the registry starts from a user action (install, check, preview, apply,
//    repair, refresh);
//  - one modal at a time (`sheet` is a single union); a consent wins over a preview (apply turns the latter
//    into the former);
//  - nothing is switched on or updated without the consent sheet when the item declares executable kinds:
//    Apply stays disabled until every kind is ticked, and exactly the ticked kinds are sent, bound to the
//    commit the sheet named (the pinned one for enable, the previewed one for update);
//  - an update is always applied by commit (the previewed one): UPDATE_CHANGED goes back to a fresh preview,
//    ALREADY_CURRENT reloads the list, an item that moved under the sheet is re-reviewed, never applied;
//  - one request per item at a time (a second tap says "Busy" instead of doing nothing);
//  - search results of a superseded request are dropped (sequence guard);
//  - the tab changes only when the action behind it succeeded.
import type { ExtensionsApi } from "./api.ts";
import { autoChecksOnOpen, healthKey, itemHasMcp, linkedSignal, withKey, withoutKey } from "./health-model.ts";
import type { ActiveSummary, CatalogEntry, CatalogPage, CatalogSource, HealthResult, InstalledItem, ItemResult, UpdatePreview } from "./decoders.ts";
import { ExtApiError, errorText, isRetryable } from "./errors.ts";
import { consentLines, catalogNeverFetched, hasUpdate, orderKinds, outcomeText, refreshSummary, repairText, repoName, validateInstallPath, validateInstallUrl, type ConsentLine } from "./presentation.ts";
import { plural } from "../../../kit/src/format.ts";

export type Tab = "installed" | "browse" | "install";

export type Retry =
  | { kind: "preview"; itemId: string }
  | { kind: "update"; itemId: string; commit: string; consents: string[] | null }
  | { kind: "install"; url: string; path: string | null }
  | { kind: "allow-install"; entry: string; url: string; path: string | null }
  | { kind: "check"; id: string | null }
  | { kind: "refresh" };

export interface Notice {
  text: string;
  error: boolean;
  retry: Retry | null;
}

export interface ConsentRequest {
  itemId: string;
  itemName: string;
  /** The commit whose code the consent covers. */
  commit: string;
  /** For an update: the commit it moves from (the item must still be there when the user confirms). */
  from: string | null;
  purpose: "enable" | "update";
  lines: ConsentLine[];
  kinds: string[];
}

export type ConfirmAction =
  | { kind: "rollback"; itemId: string; itemName: string; toCommit: string }
  | { kind: "uninstall"; itemId: string; itemName: string; commit: string }
  | { kind: "repair"; itemId: string; itemName: string; commit: string }
  | { kind: "install"; entry: CatalogEntry }
  | { kind: "installMany"; entries: CatalogEntry[] };

export type Sheet =
  | { kind: "consent"; request: ConsentRequest; ticked: string[] }
  | { kind: "preview"; item: InstalledItem; preview: UpdatePreview }
  | { kind: "confirm"; action: ConfirmAction };

export interface BrowseState {
  query: string;
  kind: string | null;
  results: CatalogEntry[];
  total: number;
  sources: CatalogSource[];
  loaded: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  refreshing: boolean;
}

export interface InstallState {
  url: string;
  path: string;
  installing: boolean;
  /** Set after a failed Install click; cleared on edit. */
  fieldError: string | null;
  last: ItemResult | null;
}

export interface ExtensionsState {
  tab: Tab;
  items: readonly InstalledItem[];
  corrupt: boolean;
  loaded: boolean;
  loading: boolean;
  loadError: string | null;
  selectedId: string | null;
  busy: readonly string[];
  checking: boolean;
  catalogOff: boolean;
  notice: Notice | null;
  sheet: Sheet | null;
  active: ActiveSummary | null;
  browse: BrowseState;
  install: InstallState;
  /** Installed tab: the name filter and the rows ticked for a bulk switch. */
  filter: string;
  /** Installed tab: show only rows whose known health result is a problem. */
  problemsOnly: boolean;
  /** Last health result per item this session (never stored), and the items being checked now. */
  health: Readonly<Record<string, HealthResult>>;
  healthChecking: readonly string[];
  checked: readonly string[];
  /** Browse tab: entries ticked for "Install selected". */
  browseChecked: readonly string[];
}

const MAX_BROWSE_RESULTS = 5000;

const INITIAL: ExtensionsState = {
  tab: "installed",
  items: [],
  corrupt: false,
  loaded: false,
  loading: false,
  loadError: null,
  selectedId: null,
  busy: [],
  checking: false,
  catalogOff: false,
  notice: null,
  sheet: null,
  active: null,
  browse: { query: "", kind: null, results: [], total: 0, sources: [], loaded: false, loading: false, loadingMore: false, error: null, refreshing: false },
  install: { url: "", path: "", installing: false, fieldError: null, last: null },
  filter: "",
  problemsOnly: false,
  health: {},
  healthChecking: [],
  checked: [],
  browseChecked: [],
};

/** Installed items whose name, kind, publisher or source matches the filter (case-insensitive). Pure. */
export function filterItems(items: readonly InstalledItem[], filter: string, problems?: { only: boolean; health: Readonly<Record<string, HealthResult>> }): readonly InstalledItem[] {
  if (problems?.only) items = items.filter((i) => problems.health[healthKey("catalog", i.id)]?.status === "problem");
  const q = filter.trim().toLowerCase();
  if (!q) return items;
  return items.filter((i) => `${i.name} ${i.kind} ${i.publisherId} ${i.sourceUrl ?? ""} ${i.description ?? ""}`.toLowerCase().includes(q));
}

/** A browse entry's key for ticking (entries have no id of their own). */
export const entryKey = (e: Pick<CatalogEntry, "kind" | "publisher" | "name">): string => `${e.kind}:${e.publisher}/${e.name}`;

interface BulkFailure { name: string; reason: string | null }

/** "A (reason), B (reason)": each failed item keeps its own reason in the one summary that replaces the per-item notices. */
function describeFailures(failed: readonly BulkFailure[]): string {
  const shown = failed.slice(0, 5).map((f) => (f.reason ? `${f.name} (${f.reason.replace(/\.$/, "")})` : f.name));
  return `${shown.join(", ")}${failed.length > 5 ? ` and ${failed.length - 5} more` : ""}`;
}

export class ExtensionsModel {
  private state: ExtensionsState = INITIAL;
  private listeners = new Set<() => void>();
  private life = new AbortController();
  private installedSeq = 0;
  private searchSeq = 0;
  private busySet = new Set<string>();
  /** Health keys the user (or an open of a no-program item) checked this session: only these may be re-checked after a fix when a check could start a program. */
  private userChecked = new Set<string>();
  /** Keys whose automatic check failed: not retried on every open. */
  private autoFailed = new Set<string>();

  private readonly api: ExtensionsApi;
  constructor(api: ExtensionsApi) {
    this.api = api;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  getSnapshot = (): ExtensionsState => this.state;

  /** Cancels everything in flight; later answers are ignored. */
  dispose(): void {
    this.life.abort();
    this.listeners.clear();
  }

  private set(patch: Partial<ExtensionsState>): void {
    if (this.life.signal.aborted) return;
    this.state = { ...this.state, ...patch };
    for (const l of [...this.listeners]) l();
  }
  private setBrowse(patch: Partial<BrowseState>): void {
    this.set({ browse: { ...this.state.browse, ...patch } });
  }
  private setInstall(patch: Partial<InstallState>): void {
    this.set({ install: { ...this.state.install, ...patch } });
  }
  private get signal(): AbortSignal {
    return this.life.signal;
  }

  // ---- notices -------------------------------------------------------------------------------
  dismissNotice(): void {
    this.set({ notice: null });
  }
  private succeed(text: string): void {
    this.set({ notice: { text, error: false, retry: null } });
  }
  private info(text: string, error = true): void {
    this.set({ notice: { text, error, retry: null } });
  }
  /** The reason of the error notice the last step set, or null (a step that aborted sets none). */
  private lastErrorText(): string | null {
    const n = this.state.notice;
    return n?.error ? n.text : null;
  }
  private fail(e: unknown, retry: Retry | null = null): void {
    if (e instanceof ExtApiError && e.code === "ABORTED") return;
    const text = errorText(e);
    const code = e instanceof ExtApiError ? e.code : null;
    if (code === "CATALOG_DISABLED") this.set({ catalogOff: true });
    this.set({ notice: { text, error: true, retry: e instanceof ExtApiError && isRetryable(e) ? retry : null } });
  }

  /** Runs the retry the last failure offered (only offered for failures that changed nothing). */
  async retry(): Promise<void> {
    const r = this.state.notice?.retry;
    if (!r) return;
    this.set({ notice: null });
    switch (r.kind) {
      case "preview": {
        const item = this.item(r.itemId);
        if (item) await this.openPreview(item);
        return;
      }
      case "update": {
        const item = this.item(r.itemId);
        if (item) await this.applyUpdate(item, r.commit, r.consents);
        return;
      }
      case "install":
        await this.runInstall(r.url, r.path);
        return;
      case "allow-install":
        await this.allowSourceAndInstall(r.entry, r.url, r.path);
        return;
      case "check":
        await this.checkUpdates(r.id);
        return;
      case "refresh":
        await this.refreshCatalog();
        return;
    }
  }

  // ---- tabs, selection ----------------------------------------------------------------------
  /** Switching to Browse reads the cached catalog (no network) the first time. */
  async showTab(tab: Tab): Promise<void> {
    this.set({ tab });
    if (tab === "browse" && !this.state.browse.loaded && !this.state.browse.loading) await this.search();
  }
  select(id: string | null): void {
    this.set({ selectedId: id });
    // Opening an item checks it only when no program starts; an MCP-carrying item waits for the Check button.
    const item = id ? this.item(id) : undefined;
    const key = id ? healthKey("catalog", id) : "";
    if (item && !this.state.health[key] && !this.autoFailed.has(key) && autoChecksOnOpen("catalog", itemHasMcp(item))) void this.check(id!, false, undefined, true);
  }

  // ---- installed ----------------------------------------------------------------------------
  /** Reads the core's installed record and active summary: cached/local reads only. */
  async init(): Promise<void> {
    await Promise.all([this.loadInstalled(), this.loadActive()]);
  }

  async loadInstalled(): Promise<void> {
    const mine = ++this.installedSeq;
    this.set({ loading: true });
    try {
      const list = await this.api.installed(this.signal);
      if (mine !== this.installedSeq) return;
      const sel = this.state.selectedId;
      const ids = new Set(list.items.map((i) => i.id));
      const health = Object.fromEntries(Object.entries(this.state.health).filter(([k]) => ids.has(k.slice("catalog:".length))));
      for (const k of [...this.userChecked, ...this.autoFailed]) if (!ids.has(k.slice("catalog:".length))) { this.userChecked.delete(k); this.autoFailed.delete(k); }
      this.set({ health, items: list.items, corrupt: list.corrupt, loaded: true, loading: false, loadError: null, selectedId: sel && list.items.some((i) => i.id === sel) ? sel : null });
    } catch (e) {
      if (mine !== this.installedSeq) return;
      if (e instanceof ExtApiError && e.code === "ABORTED") return;
      this.set({ loading: false, loadError: errorText(e) });
    }
  }

  async loadActive(): Promise<void> {
    try {
      this.set({ active: await this.api.active(this.signal) });
    } catch {
      // the summary is a convenience; the Installed list is the source of truth
    }
  }

  item(id: string): InstalledItem | undefined {
    return this.state.items.find((i) => i.id === id);
  }
  get updateCount(): number {
    return this.state.items.filter(hasUpdate).length;
  }

  private replace(item: InstalledItem): void {
    const items = this.state.items.slice();
    const i = items.findIndex((x) => x.id === item.id);
    if (i >= 0) items[i] = item;
    else items.push(item);
    this.set({ items });
  }

  /** One request per item at a time; a rejected call says so instead of doing nothing. */
  private async withBusy(id: string, work: () => Promise<void>): Promise<boolean> {
    if (this.busySet.has(id)) {
      this.info("Busy, try again.");
      return false;
    }
    this.busySet.add(id);
    this.set({ busy: [...this.busySet] });
    try {
      await work();
    } finally {
      this.busySet.delete(id);
      this.set({ busy: [...this.busySet] });
    }
    return true;
  }

  // ---- enable / consent ---------------------------------------------------------------------
  /** The switch was turned on: ask for consent when the item can run code, otherwise switch it on. */
  async requestEnable(item: InstalledItem): Promise<void> {
    if (this.state.sheet) return;
    const kinds = orderKinds(item.executableKinds);
    if (kinds.length === 0) {
      await this.toggle(item, true, null);
      return;
    }
    this.set({
      sheet: {
        kind: "consent",
        ticked: [],
        request: { itemId: item.id, itemName: item.name, commit: item.pinnedCommit, from: null, purpose: "enable", lines: consentLines(kinds, item.members, item.permissions), kinds },
      },
    });
  }

  async disable(item: InstalledItem): Promise<void> {
    await this.toggle(item, false, null);
  }

  private async toggle(item: InstalledItem, enabled: boolean, consents: string[] | null, commit?: string, opts: { recheck: boolean } = { recheck: true }): Promise<void> {
    await this.withBusy(item.id, async () => {
      try {
        const r = await this.api.toggle({ id: item.id, enabled, consents: consents ?? undefined, commit: enabled ? (commit ?? item.pinnedCommit) : undefined }, this.signal);
        this.replace(r.item);
        this.succeed(enabled ? `${item.name} is on.` : `${item.name} is off.`);
        if (opts.recheck) await this.recheck(item.id);
      } catch (e) {
        if (enabled && e instanceof ExtApiError && e.code === "COMMIT_CHANGED") {
          await this.loadInstalled();
          this.info(`${item.name} changed while you were deciding. Switch it on again to review it.`);
          return;
        }
        if (enabled && e instanceof ExtApiError && e.code === "CONSENT_REQUIRED") {
          // The item's declared kinds changed since the list was read: reload and ask again with the real list.
          this.fail(e);
          await this.loadInstalled();
          const fresh = this.item(item.id);
          if (fresh && fresh.executableKinds.length > 0 && !this.state.sheet) {
            this.set({
              sheet: {
                kind: "consent",
                ticked: [],
                request: { itemId: fresh.id, itemName: fresh.name, commit: fresh.pinnedCommit, from: null, purpose: "enable", lines: consentLines(fresh.executableKinds, fresh.members, fresh.permissions), kinds: orderKinds(fresh.executableKinds) },
              },
            });
          }
          return;
        }
        this.fail(e);
      }
    });
  }

  tick(kind: string, on: boolean): void {
    const sh = this.state.sheet;
    if (!sh || sh.kind !== "consent" || !sh.request.kinds.includes(kind)) return;
    const set = new Set(sh.ticked);
    if (on) set.add(kind);
    else set.delete(kind);
    this.set({ sheet: { ...sh, ticked: orderKinds([...set]) } });
  }

  /** True when every kind the sheet names is ticked. */
  get canConfirmConsent(): boolean {
    const sh = this.state.sheet;
    return !!sh && sh.kind === "consent" && sh.request.kinds.length > 0 && sh.request.kinds.every((k) => sh.ticked.includes(k));
  }

  /** Apply in the consent sheet. Refused (no-op) while a kind is unticked; a second tap finds no sheet. */
  async confirmConsent(): Promise<void> {
    const sh = this.state.sheet;
    if (!sh || sh.kind !== "consent" || !this.canConfirmConsent) return;
    const { request } = sh;
    const consents = orderKinds(sh.ticked);
    this.set({ sheet: null });
    const item = this.item(request.itemId);
    if (!item) {
      this.info(`${request.itemName} is no longer installed, so nothing was changed.`);
      return;
    }
    if (request.purpose === "enable") {
      // The consent named the code at this commit; a different one needs its own consent.
      if (item.pinnedCommit !== request.commit) {
        this.info(`${item.name} changed while you were deciding. Switch it on again to review it.`);
        return;
      }
      // The core binds consents per commit, so consent given for commit A must not enable B: re-read the installed
      // list right before enabling (the local copy may be stale) and send the consented commit explicitly.
      let latest: InstalledItem | undefined;
      try {
        latest = (await this.api.installed(this.signal)).items.find((i) => i.id === request.itemId);
      } catch (e) {
        this.fail(e);
        return;
      }
      if (!latest) {
        await this.loadInstalled();
        this.info(`${request.itemName} is no longer installed, so nothing was changed.`);
        return;
      }
      if (latest.pinnedCommit !== request.commit) {
        await this.loadInstalled();
        this.info(`${item.name} changed while you were deciding. Switch it on again to review it.`);
        return;
      }
      await this.toggle(latest, true, consents, request.commit);
      return;
    }
    if (item.pinnedCommit !== request.from) {
      await this.rereview(item, "That item changed while you were deciding; review the update again.");
      return;
    }
    await this.applyUpdate(item, request.commit, consents);
  }

  async setMember(item: InstalledItem, memberId: string, checked: boolean): Promise<void> {
    await this.withBusy(item.id, async () => {
      try {
        const r = await this.api.toggleMember({ id: item.id, memberId, enabled: checked }, this.signal);
        this.replace(r.item);
      } catch (e) {
        this.fail(e);
      }
    });
  }

  // ---- install ------------------------------------------------------------------------------
  setInstallUrl(url: string): void {
    this.setInstall({ url: url.slice(0, 400), fieldError: null });
  }
  setInstallPath(path: string): void {
    this.setInstall({ path: path.slice(0, 400), fieldError: null });
  }

  /** Install from the typed GitHub address. The core pins the commit and installs it switched off; nothing runs. */
  async install(): Promise<boolean> {
    const { url, path } = this.state.install;
    const bad = validateInstallUrl(url) ?? validateInstallPath(path);
    if (bad) {
      this.setInstall({ fieldError: bad });
      return false;
    }
    const p = path.trim();
    return this.runInstall(url.trim(), p === "" ? null : p);
  }

  /** Browse -> Install asks first (it names the repository), then installs. */
  requestBrowseInstall(entry: CatalogEntry): void {
    if (this.state.sheet || !entry.installable || entry.installed || !entry.sourceUrl) return;
    this.set({ sheet: { kind: "confirm", action: { kind: "install", entry } } });
  }

  private async runInstall(url: string, path: string | null): Promise<boolean> {
    if (this.state.install.installing) return false;
    this.setInstall({ installing: true });
    try {
      const r = await this.api.install({ url, path }, this.signal);
      this.setInstall({ installing: false, last: r });
      this.replace(r.item);
      this.succeed(r.alreadyInstalled ? `${r.item.name} was already installed at this commit.` : `Installed ${r.item.name}. It is off until you switch it on.`);
      if (this.state.browse.loaded) void this.search();
      return true;
    } catch (e) {
      this.setInstall({ installing: false, last: null });
      if (e instanceof ExtApiError && e.code === "SOURCE_NOT_ALLOWED") {
        const entry = repoName(url);
        if (/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(entry)) {
          // One explicit click in the Install form adds exactly this repository. Never silent: the allowlist is a gate.
          this.set({ notice: { text: errorText(e), error: true, retry: { kind: "allow-install", entry, url, path } } });
          return false;
        }
      }
      this.fail(e, { kind: "install", url, path });
      return false;
    }
  }

  /** Add the source the user is already trying to install from, then retry that same install once. */
  private async allowSourceAndInstall(entry: string, url: string, path: string | null): Promise<void> {
    try {
      await this.api.allowSource(entry, this.signal);
    } catch (e) {
      this.fail(e);
      return;
    }
    await this.runInstall(url, path);
  }
  dismissLastInstall(): void {
    this.setInstall({ last: null });
  }

  // ---- destructive actions (always confirmed, naming the item and the commit) ---------------
  requestRollback(item: InstalledItem): void {
    if (this.state.sheet || !item.previous) return;
    this.set({ sheet: { kind: "confirm", action: { kind: "rollback", itemId: item.id, itemName: item.name, toCommit: item.previous.pinnedCommit } } });
  }
  requestUninstall(item: InstalledItem): void {
    if (this.state.sheet) return;
    this.set({ sheet: { kind: "confirm", action: { kind: "uninstall", itemId: item.id, itemName: item.name, commit: item.pinnedCommit } } });
  }
  requestRepair(item: InstalledItem): void {
    if (this.state.sheet) return;
    this.set({ sheet: { kind: "confirm", action: { kind: "repair", itemId: item.id, itemName: item.name, commit: item.pinnedCommit } } });
  }

  /** The confirm button. The sheet closes first, so a second tap does nothing. */
  async confirmAction(): Promise<void> {
    const sh = this.state.sheet;
    if (!sh || sh.kind !== "confirm") return;
    const a = sh.action;
    this.set({ sheet: null });
    if (a.kind === "install") {
      const url = a.entry.sourceUrl;
      if (!url) return;
      // Stays on Browse, so the next item is one click away.
      await this.runInstall(url, a.entry.sourcePath ?? null);
      return;
    }
    if (a.kind === "installMany") {
      let done = 0;
      const failed: BulkFailure[] = [];
      for (const e of a.entries) {
        if (this.signal.aborted) return;
        this.set({ notice: null });
        if (e.sourceUrl && (await this.runInstall(e.sourceUrl, e.sourcePath ?? null))) done++;
        else failed.push({ name: e.name, reason: this.lastErrorText() });
      }
      this.set({ browseChecked: [] });
      if (failed.length) this.info(`Installed ${done} of ${a.entries.length}. Not installed: ${describeFailures(failed)}.`);
      else this.succeed(`Installed ${done} item${plural(done)}. They are off until you switch them on.`);
      return;
    }
    const item = this.item(a.itemId);
    if (!item) {
      this.info(`${a.itemName} is no longer installed, so nothing was changed.`);
      return;
    }
    const commit = a.kind === "rollback" ? item.pinnedCommit : a.commit;
    if (a.kind !== "rollback" && item.pinnedCommit !== commit) {
      this.info(`${item.name} changed while you were deciding. Nothing was changed.`);
      return;
    }
    if (a.kind === "rollback" && item.previous?.pinnedCommit !== a.toCommit) {
      this.info(`${item.name} changed while you were deciding. Nothing was changed.`);
      return;
    }
    if (a.kind === "uninstall") await this.uninstall(item);
    else if (a.kind === "rollback") await this.rollback(item);
    else await this.repair(item);
  }

  private async uninstall(item: InstalledItem): Promise<void> {
    await this.withBusy(item.id, async () => {
      try {
        await this.api.uninstall(item.id, this.signal);
      } catch (e) {
        this.fail(e);
        return;
      }
      const last = this.state.install.last;
      this.set({ items: this.state.items.filter((i) => i.id !== item.id), selectedId: this.state.selectedId === item.id ? null : this.state.selectedId });
      if (last?.item.id === item.id) this.setInstall({ last: null });
      this.succeed(`Removed ${item.name} and its stored files.`);
      // The Browse "installed" badge came from the core before the removal.
      if (this.state.browse.loaded) await this.search();
    });
  }

  private async rollback(item: InstalledItem): Promise<void> {
    await this.withBusy(item.id, async () => {
      try {
        const r = await this.api.rollback(item.id, this.signal);
        this.replace(r.item);
        this.succeed(outcomeText(r.summary, "Rolled back"));
      } catch (e) {
        this.fail(e);
      }
    });
  }

  private async repair(item: InstalledItem): Promise<void> {
    await this.withBusy(item.id, async () => {
      try {
        const r = await this.api.repair(item.id, this.signal);
        this.replace(r.item);
        this.succeed(repairText(r));
        await this.recheck(item.id);
      } catch (e) {
        this.fail(e);
      }
    });
  }

  // ---- health ---------------------------------------------------------------------------------
  /** Runs the health check of one item and keeps the answer. `force` skips the core's short cache. */
  async check(id: string, force = true, signal?: AbortSignal, auto = false): Promise<void> {
    const key = healthKey("catalog", id);
    if (this.state.healthChecking.includes(key)) return;
    if (!auto) this.userChecked.add(key); // an open-time check was allowed only because no program starts
    this.set({ healthChecking: withKey(this.state.healthChecking, key) });
    try {
      const r = await this.api.check("catalog", id, force, linkedSignal(this.signal, signal));
      this.set({ health: { ...this.state.health, [key]: r } });
    } catch (e) {
      // An automatic check never raises a notice (an older core may not have the route); only the button reports.
      if (auto) this.autoFailed.add(key);
      else this.fail(e);
    } finally {
      this.set({ healthChecking: withoutKey(this.state.healthChecking, key) });
    }
  }
  /** After a fix: a result already shown is re-checked, so the line never keeps a stale "Problem". */
  private async recheck(id: string): Promise<void> {
    const key = healthKey("catalog", id);
    if (!this.state.health[key]) return;
    const cur = this.item(id);
    if (!cur) return;
    // A fix may have given the item an MCP server; a check would start it, so only a user-pressed Check earns a re-check.
    if (itemHasMcp(cur) && !this.userChecked.has(key)) {
      this.dropHealth([id]);
      return;
    }
    await this.check(id, true);
  }
  private dropHealth(ids: readonly string[]): void {
    const keys = new Set(ids.map((i) => healthKey("catalog", i)));
    const health = { ...this.state.health };
    for (const k of keys) { delete health[k]; this.userChecked.delete(k); }
    this.set({ health });
  }
  setProblemsOnly(on: boolean): void {
    this.set({ problemsOnly: on });
  }

  // ---- updates ------------------------------------------------------------------------------
  /** Asks GitHub for the newest commit of each installed item (or one). User-initiated: one GitHub call per item. */
  async checkUpdates(id: string | null = null): Promise<void> {
    if (this.state.checking) return;
    this.set({ checking: true });
    try {
      const r = await this.api.checkUpdates(id, this.signal);
      this.set({ checking: false });
      await this.loadInstalled();
      const n = r.results.filter((x) => x.updateAvailable).length;
      const errors = r.results.filter((x) => x.error).length;
      let text = n === 0 ? "Everything checked is up to date." : `${n} update${plural(n)} available.`;
      if (errors > 0) text += ` ${errors} could not be checked.`;
      this.succeed(text);
    } catch (e) {
      this.set({ checking: false });
      this.fail(e, { kind: "check", id });
    }
  }

  /** Downloads the candidate in memory and shows what would change. Writes nothing. */
  async openPreview(item: InstalledItem, reviewNotice?: string): Promise<void> {
    if (this.state.sheet) return;
    await this.withBusy(item.id, async () => {
      try {
        const p = await this.api.previewUpdate({ id: item.id, commit: item.update?.latest ?? null }, this.signal);
        if (this.state.sheet) return;
        this.set({ sheet: { kind: "preview", item, preview: p } });
        if (reviewNotice) this.succeed(reviewNotice);
      } catch (e) {
        if (e instanceof ExtApiError && e.code === "ALREADY_CURRENT") await this.loadInstalled();
        this.fail(e, { kind: "preview", itemId: item.id });
      }
    });
  }

  /** Apply in the preview sheet. A candidate that needs consent goes through the consent sheet first. */
  async applyPreview(): Promise<void> {
    const sh = this.state.sheet;
    if (!sh || sh.kind !== "preview") return;
    const { item, preview: p } = sh;
    this.set({ sheet: null });
    const current = this.item(item.id);
    if (!current) {
      this.info(`${item.name} is no longer installed, so nothing was changed.`);
      return;
    }
    if (current.pinnedCommit !== p.from) {
      await this.rereview(current, "That item changed while you were reviewing; review the update again.");
      return;
    }
    if (p.consent.required && p.consent.kinds.length > 0) {
      const kinds = orderKinds(p.consent.kinds);
      this.set({
        sheet: {
          kind: "consent",
          ticked: [],
          request: {
            itemId: item.id,
            itemName: item.name,
            commit: p.to,
            from: p.from,
            purpose: "update",
            kinds,
            lines: consentLines(kinds, p.newMembers.map((m) => ({ type: m.type, name: m.name })), item.permissions),
          },
        },
      });
      return;
    }
    await this.applyUpdate(item, p.to, null);
  }

  private async rereview(item: InstalledItem, notice: string): Promise<void> {
    await this.loadInstalled();
    await this.openPreview(this.item(item.id) ?? item, notice);
  }

  /** Always sends the commit the user previewed (and consented to). UPDATE_CHANGED re-previews; ALREADY_CURRENT reloads. */
  private async applyUpdate(item: InstalledItem, commit: string, consents: string[] | null): Promise<void> {
    let follow: "repreview" | "reload" | null = null;
    await this.withBusy(item.id, async () => {
      try {
        const r = await this.api.applyUpdate({ id: item.id, commit, consents }, this.signal);
        this.replace(r.item);
        this.succeed(outcomeText(r.summary, "Updated"));
        await this.recheck(item.id);
      } catch (e) {
        const code = e instanceof ExtApiError ? e.code : null;
        if (code === "UPDATE_CHANGED") follow = "repreview";
        else if (code === "ALREADY_CURRENT") follow = "reload";
        else this.fail(e, { kind: "update", itemId: item.id, commit, consents });
      }
    });
    if (follow === "repreview") await this.rereview(item, "That update changed; review it again.");
    else if (follow === "reload") {
      await this.loadInstalled();
      this.succeed("Already up to date.");
    }
  }

  // ---- sheets -------------------------------------------------------------------------------
  // ---- filter and multi-select ----------------------------------------------------------------
  setFilter(filter: string): void {
    this.set({ filter });
  }
  toggleChecked(id: string): void {
    const c = new Set(this.state.checked);
    if (c.has(id)) c.delete(id); else c.add(id);
    this.set({ checked: this.state.items.filter((i) => c.has(i.id)).map((i) => i.id) });
  }
  /** Ticks every row the filter shows, or clears them when all are already ticked. */
  toggleAllShown(): void {
    const shown = filterItems(this.state.items, this.state.filter).map((i) => i.id);
    const all = shown.length > 0 && shown.every((id) => this.state.checked.includes(id));
    this.set({ checked: all ? this.state.checked.filter((id) => !shown.includes(id)) : [...new Set([...this.state.checked, ...shown])] });
  }
  clearChecked(): void {
    this.set({ checked: [] });
  }
  /**
   * Switches every ticked item on or off, one after another (the per-item busy rule still applies). Switching on never
   * skips consent: an item that can run code is left for its own consent sheet and named in the summary.
   */
  async bulkSwitch(on: boolean): Promise<void> {
    if (this.state.sheet) return;
    const targets = this.state.items.filter((i) => this.state.checked.includes(i.id) && i.enabled !== on);
    const needConsent = on ? targets.filter((i) => i.executableKinds.length > 0) : [];
    const plain = targets.filter((i) => !needConsent.includes(i));
    const failed: BulkFailure[] = [];
    for (const item of plain) {
      if (this.signal.aborted) return;
      this.set({ notice: null });
      // Bulk switching never re-checks (that would start servers one by one); the old results are cleared instead.
      await this.toggle(item, on, null, undefined, { recheck: false });
      this.dropHealth([item.id]);
      if (this.item(item.id)?.enabled !== on) failed.push({ name: item.name, reason: this.lastErrorText() });
    }
    this.set({ checked: [] });
    const changed = plain.filter((i) => this.item(i.id)?.enabled === on).length;
    const failedNote = failed.length ? ` Not switched: ${describeFailures(failed)}.` : "";
    const verb = on ? "on" : "off";
    if (needConsent.length) this.info(`Switched ${changed} ${verb}. These can run code, so switch each on to review its consent: ${needConsent.map((i) => i.name).slice(0, 5).join(", ")}${needConsent.length > 5 ? ` and ${needConsent.length - 5} more` : ""}.${failedNote}`);
    else if (failed.length) this.info(`Switched ${changed} of ${targets.length} ${verb}.${failedNote}`);
    else this.succeed(targets.length === 0 ? `Everything selected was already ${verb}.` : `Switched ${changed} of ${targets.length} ${verb}.`);
  }
  toggleBrowseChecked(e: CatalogEntry): void {
    const k = entryKey(e);
    const c = this.state.browseChecked;
    this.set({ browseChecked: c.includes(k) ? c.filter((x) => x !== k) : [...c, k] });
  }
  clearBrowseChecked(): void {
    this.set({ browseChecked: [] });
  }
  /** Asks once for every ticked, installable entry, naming each repository; then installs them one after another. */
  requestInstallSelected(): void {
    if (this.state.sheet) return;
    const entries = this.state.browse.results.filter((e) => this.state.browseChecked.includes(entryKey(e)) && e.installable && !e.installed && !!e.sourceUrl);
    if (entries.length === 0) return;
    this.set({ sheet: { kind: "confirm", action: entries.length === 1 ? { kind: "install", entry: entries[0]! } : { kind: "installMany", entries } } });
  }

  dismissSheet(): void {
    this.set({ sheet: null });
  }

  // ---- browse -------------------------------------------------------------------------------
  setQuery(query: string): void {
    this.setBrowse({ query: query.slice(0, 200) });
  }
  setKind(kind: string | null): void {
    this.setBrowse({ kind });
  }

  /** Reads the cached catalog (no network). A newer search supersedes an older one. */
  async search(): Promise<void> {
    const mine = ++this.searchSeq;
    const { query, kind } = this.state.browse;
    this.setBrowse({ loading: true, loadingMore: false });
    try {
      const page = await this.api.catalog({ query: query.trim(), kind, limit: 50, offset: 0 }, this.signal);
      if (mine !== this.searchSeq) return;
      this.setBrowse({ results: page.results, total: page.total, sources: page.sources, loaded: true, loading: false, error: null });
    } catch (e) {
      if (mine !== this.searchSeq) return;
      if (e instanceof ExtApiError && e.code === "ABORTED") return;
      this.setBrowse({ loading: false, error: errorText(e) });
      if (e instanceof ExtApiError && e.code === "CATALOG_DISABLED") this.set({ catalogOff: true });
    }
  }

  /** The next page of the same search (cached). Dropped if another search started meanwhile. */
  async loadMore(): Promise<void> {
    const b = this.state.browse;
    if (b.loading || b.loadingMore || b.results.length >= b.total || b.results.length >= MAX_BROWSE_RESULTS) return;
    const mine = this.searchSeq;
    const offset = b.results.length;
    this.setBrowse({ loadingMore: true });
    try {
      const page: CatalogPage = await this.api.catalog({ query: b.query.trim(), kind: b.kind, limit: 50, offset }, this.signal);
      if (mine !== this.searchSeq) return;
      const seen = new Set(this.state.browse.results.map((r) => `${r.indexId}|${r.sourcePath ?? ""}|${r.name}`));
      const fresh = page.results.filter((r) => !seen.has(`${r.indexId}|${r.sourcePath ?? ""}|${r.name}`));
      this.setBrowse({ results: this.state.browse.results.concat(fresh), total: page.total, sources: page.sources, loadingMore: false });
    } catch (e) {
      if (mine !== this.searchSeq) return;
      this.setBrowse({ loadingMore: false, error: errorText(e) });
    }
  }

  /** Fetches the indexes from GitHub and the MCP registry. The only Browse action that reaches the network. */
  async refreshCatalog(): Promise<void> {
    if (this.state.browse.refreshing) return;
    this.setBrowse({ refreshing: true });
    try {
      const r = await this.api.refreshCatalog(this.signal);
      this.setBrowse({ refreshing: false });
      await this.search();
      this.succeed(refreshSummary(r));
    } catch (e) {
      this.setBrowse({ refreshing: false });
      this.fail(e, { kind: "refresh" });
    }
  }

  get neverFetched(): boolean {
    return catalogNeverFetched(this.state.browse.sources);
  }
}
