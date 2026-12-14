// ChatController: one runtime per chat, independent of which chat is on screen. Switching chats never
// touches a running turn (the "background sessions" rule: one live engine per session). The server holds
// the same rule (one turn per user+chat, 409 TURN_IN_PROGRESS). A turn's stream keeps being read and reduced
// here while another chat is displayed.
//
// Re-attach (core API 96): turns are sent `detach: true` when the transport can re-attach, so a dropped stream or a
// webview reload does not stop them. `reattachRunning` lists the running turns and follows each through the replay
// stream; a dropped primary stream follows the same way from the last seen sequence number. Replayed frames pass the
// same decoder and caps as live ones, and a frame whose sequence number is not above the last one is ignored.
import { decodePayload, decodeReplayMarker, decodeRunningTurns, parseReplaySeq, type AgentEvent } from "./events";
import { initialState, reduce, assistantText, lastAssistantIndex, MAX_NOTICES_PER_MESSAGE, type Action, type AssistantMessage, type ChatState } from "./state";
import { toMessages, type ChatStore } from "./store";
import { describeError, httpLike, type CoreTransport, type ReplayFrame } from "./transport";
import { cancelTurn } from "./route";
import { BYPASS_NEEDS_APPROVAL_NOTICE, type BypassGate } from "./bypass";
import { HISTORY_PAGE } from "./virtual";
import { reportUiIncident } from "../shell/self-heal";

export interface SendOptions {
  mode: string;
  model?: string | null;
  provider?: string | null;
  permissionMode?: "ask" | "accept-edits" | "bypass" | null;
  language?: string;
  /** Skills the composer selected (slash menu); passed through verbatim. */
  skills?: unknown;
  /** Files, notes and images the composer attached (`{ path, content }`; images are `[binary:<mime>]` + base64). */
  attachments?: ReadonlyArray<{ path: string; content: string }>;
  /** Set only when executing an approved saved plan (the core then injects the plan-execution skill). */
  planExecute?: boolean;
  /** Resend from a fresh SDK session (after SESSION_UNRESUMABLE). */
  fresh?: boolean;
  /** A reasoning-effort level the model offers (effort.ts turnEffort); absent = the core chooses. */
  effort?: string;
  /** "replay": the core sends this turn the chat's full history instead of an ended-chat summary (API 119). */
  continueMode?: "replay";
  /** The most this turn may spend in USD (API 179): the core lowers the turn's budget to it. Omitted = the user's budget. */
  maxTurnUsd?: number;
}

export interface ControllerDeps {
  core: CoreTransport;
  store: ChatStore;
  /** The project folder the turn runs in (the host's open project). Required by the server. */
  workspaceRoot: () => string;
  newId?: () => string;
  /** Test seam: wait `ms`. */
  sleep?: (ms: number) => Promise<void>;
  onPersistError?: (sessionId: string, err: unknown) => void;
  /**
   * Which chats this surface may follow when it re-attaches. Two surfaces (Chat section, dock) each have a controller;
   * a turn belongs to the surface that started its chat, so the other one must not run its afterTurn and save it again.
   */
  canFollow?: (sessionId: string) => boolean;
  /**
   * Bypass approval (bypass.ts). Without it a requested Bypass is sent as Ask: the approval token only exists in the
   * desktop app, and nothing else may turn a chat's tools loose.
   */
  bypass?: BypassGate;
  /** How long after Stop the UI waits for the stream to unwind before forcing idle. */
  abortGraceMs?: number;
  /** Fields this surface adds to every turn's body (the Controller's talk sends `planIntake`). */
  turnBody?: Readonly<Record<string, unknown>>;
}

export type DecisionResult = { ok: true } | { ok: false; code: string; message: string; permanent: boolean };

/** Per-chat UI state kept out of the reducer: it never affects a turn. */
export interface ChatView {
  draft: string; scrollTop: number | null; stickToBottom: boolean;
  /** Bumped when the controller puts text back into the composer (the composer re-reads `draft`). */
  draftRev: number;
}

/** A message waiting for the running turn to end: everything it needs is captured when it was queued. */
interface QueuedSend { text: string; opts: SendOptions; workspaceRoot: string }

export const PROJECT_CHANGED_NOTICE = "Project changed: message kept as a draft";
export const FULL_HISTORY_NEXT_NOTICE = "Your next message will carry the full history.";

interface Runtime {
  state: ChatState;
  view: ChatView;
  ac: AbortController | null;
  lastSend: { text: string; opts: SendOptions; workspaceRoot: string } | null;
  /** Options and project of each entry of `state.queue` (same order). */
  queued: QueuedSend[];
  loaded: boolean;
  userAborted: boolean;
  /** Events of the current turn this client has taken in (the replay `after` cursor; in memory only). */
  seq: number;
  /** The replay dropped events (ring overflow or an oversized event): the reply is incomplete, so it is not saved. */
  gap: boolean;
  /** The running turn was picked up by re-attaching (history may not be loaded yet). */
  reattached: boolean;
  /** `startedAt` of the core turn last followed: the same turn resumes at `seq`, a different one starts at 0. */
  attachedTurn: string | null;
  /** The user asked for the full history on the next message (one message, then cleared). */
  fullHistoryNext: boolean;
  /** The dead turn's partial reply was already written once, so a later path cannot duplicate it. */
  partialPersisted: boolean;
  /** dispose() stopped reading this running turn; the next re-attach replays it from its first event. */
  detached: boolean;
  /** Skills and attachments of the newest sent messages, by user-message id, so Resend sends them again (memory only). */
  extras: Map<string, Pick<SendOptions, "skills" | "attachments">>;
}

const EXTRAS_KEPT = 20;

/** Micro-batching of stream events. */
export const BATCH_MS = 12;
export const BATCH_MAX = 64;
/** Opened chats kept in memory; older idle ones reload from the store when reopened. */
export const MAX_IDLE_RUNTIMES = 10;
const RETRY_409_DELAYS = [400, 700, 1000, 1500];
/** Consecutive failed re-attach attempts (no new event in between) before giving up. */
const FOLLOW_DELAYS = [500, 1000, 2000, 4000];
const macrotask = () => new Promise<void>((r) => setTimeout(r, 0));
const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const defaultId = () => (globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `t${Date.now()}${Math.random().toString(16).slice(2)}`);

export class ChatController {
  private readonly runtimes = new Map<string, Runtime>();
  private readonly listeners = new Set<() => void>();
  private remoteBusy: ReadonlySet<string> = new Set();
  private version = 0;
  private disposed = false;
  /** A persist (append or drop) failed: the message is on screen but not in the saved history. Shown until dismissed. */
  private persistFailure: string | null = null;
  /** Set by the screen: the core refused a Bypass turn of this chat (the picker drops back to Ask). */
  onBypassRejected: ((id: string) => void) | null = null;

  constructor(private readonly deps: ControllerDeps) {}

  // --- subscription (useSyncExternalStore shape) ---------------------------------------------
  subscribe = (fn: () => void): (() => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  /** Changes on every state change anywhere; per-chat selectors compare their own state identity. */
  getVersion = (): number => this.version;
  private emit(): void { this.version++; for (const l of [...this.listeners]) l(); }

  // --- accessors -----------------------------------------------------------------------------
  private rt(id: string): Runtime {
    let r = this.runtimes.get(id);
    if (r) { if (this.runtimes.size > 1) { this.runtimes.delete(id); this.runtimes.set(id, r); } } // most recently used last
    else {
      r = { state: initialState(id), view: { draft: "", scrollTop: null, stickToBottom: true, draftRev: 0 }, ac: null, lastSend: null, queued: [], loaded: false, userAborted: false, seq: 0, gap: false, reattached: false, attachedTurn: null, fullHistoryNext: false, partialPersisted: false, detached: false, extras: new Map() };
      this.runtimes.set(id, r);
      this.evictIdle(id);
    }
    return r;
  }
  /** Keeps at most MAX_IDLE_RUNTIMES runtimes: drops the least recently used one that holds nothing but saved history. */
  private evictIdle(keep: string): void {
    for (const [id, r] of this.runtimes) {
      if (this.runtimes.size <= MAX_IDLE_RUNTIMES) return;
      const safe = id !== keep && r.loaded && (r.state.phase === "idle" || r.state.phase === "error") && r.queued.length === 0 && r.state.queue.length === 0 && r.state.pendingApprovals.length === 0 && r.view.draft.trim() === "" && r.ac === null && !r.detached;
      if (safe) this.runtimes.delete(id); // no emit (forget() would): rt() can run during a render, and an idle runtime shows nothing new
    }
  }
  getState(id: string): ChatState { return this.rt(id).state; }
  getView(id: string): ChatView { return this.rt(id).view; }
  setView(id: string, patch: Partial<ChatView>): void { Object.assign(this.rt(id).view, patch); }
  /** Chats with a turn running here (not removed by switching). */
  busyIds(): string[] { return [...this.runtimes].filter(([, r]) => r.state.phase === "streaming" || r.state.phase === "aborting").map(([id]) => id); }
  /** Chats (of any open state here) waiting for an approval or question answer: a background chat needs attention too. */
  approvalChatIds(): string[] { return [...this.runtimes].filter(([, r]) => r.state.pendingApprovals.length > 0).map(([id]) => id); }
  /** How many approvals or questions each chat is waiting on (the app-wide badge sums these over every surface). */
  pendingApprovalCounts(): { chatId: string; count: number }[] {
    return [...this.runtimes].filter(([, r]) => r.state.pendingApprovals.length > 0).map(([chatId, r]) => ({ chatId, count: r.state.pendingApprovals.length }));
  }
  getPersistFailure(): string | null { return this.persistFailure; }
  dismissPersistFailure(): void { if (this.persistFailure !== null) { this.persistFailure = null; this.emit(); } }
  isRemoteBusy(id: string): boolean { return this.remoteBusy.has(id) && !this.busyIds().includes(id); }

  private dispatch(id: string, action: Action): void {
    const r = this.rt(id);
    const next = reduce(r.state, action);
    if (next !== r.state) {
      // Self-Heal (debug builds): a turn that just failed is one incident (the Mac's ChatEngine.error didSet).
      if (next.phase === "error" && r.state.phase !== "error" && next.error) reportUiIncident("chat", next.error.message);
      r.state = next;
      if (next.queue.length === 0) r.queued.length = 0; // aborted: the reducer dropped the whole queue
      this.emit();
    }
  }

  /** Puts a message that was not sent back into the composer (kept after any text already typed). */
  private restoreDraft(id: string, text: string): void {
    const v = this.rt(id).view;
    v.draft = v.draft.trim() === "" ? text : `${v.draft}\n\n${text}`;
    v.draftRev++;
    this.emit();
  }

  // --- history -------------------------------------------------------------------------------
  /** Loads the newest page once; a running or already loaded chat is left alone. */
  async open(id: string, signal?: AbortSignal): Promise<void> {
    const r = this.rt(id);
    if (r.loaded || (r.state.phase === "streaming" && !r.reattached)) return;
    try {
      const page = await this.deps.store.loadMessages(id, { limit: HISTORY_PAGE }, signal);
      if (signal?.aborted) return;
      // A turn may have started while the page was loading: keep its messages after the history. A live user message
      // this session already saved is in the page, so it is not shown twice (it has no seq until the history is
      // reloaded). Only the page's trailing user rows (after its last assistant reply) can be such a copy, and each
      // saved row claims at most one live message, so a question asked again after an answered one is kept.
      const unclaimed = new Map<string, number>();
      for (let i = page.messages.length - 1; i >= 0 && page.messages[i].role === "user"; i--) {
        const content = page.messages[i].content;
        unclaimed.set(content, (unclaimed.get(content) ?? 0) + 1);
      }
      const live = r.state.messages.filter((m) => {
        if (m.seq !== undefined) return false;
        if (m.role !== "user") return true;
        const left = unclaimed.get(m.text) ?? 0;
        if (left === 0) return true;
        unclaimed.set(m.text, left - 1);
        return false;
      });
      this.dispatch(id, { type: "load", messages: [...toMessages(page.messages), ...live], hasMoreOlder: page.hasMore });
      r.loaded = true;
    } catch (e) {
      if (signal?.aborted) return;
      // Not a turn error: nothing is being sent. A separate load error with its own Retry (the screen calls open()).
      const d = describeError(e);
      this.dispatch(id, { type: "load_failed", code: d.code, message: d.message });
    }
  }

  /** Pages older messages in (call near the top of the list). Returns how many were added. */
  async loadOlder(id: string, signal?: AbortSignal): Promise<number> {
    const r = this.rt(id);
    const s = r.state;
    if (!s.hasMoreOlder || s.oldestSeq === null) return 0;
    const page = await this.deps.store.loadMessages(id, { limit: HISTORY_PAGE, beforeSeq: s.oldestSeq }, signal);
    if (signal?.aborted) return 0;
    const msgs = toMessages(page.messages);
    this.dispatch(id, { type: "prepend", messages: msgs, hasMoreOlder: page.hasMore });
    return msgs.length;
  }

  /** Asks the core which chats have a turn running (cheap enough on chat open; see the file header). */
  async refreshRemoteBusy(signal?: AbortSignal): Promise<void> {
    try {
      const st = await this.deps.core.json<{ running?: { chatTurns?: Array<{ chatSessionId?: string }> } }>("GET", "/kb/os/state?activity=1", undefined, signal);
      this.remoteBusy = new Set((st.running?.chatTurns ?? []).map((t) => t.chatSessionId).filter((x): x is string => typeof x === "string"));
      this.emit();
    } catch { /* optional hint only */ }
  }

  /**
   * Finds the turns running on the core (a webview reload or a section remount lost their streams) and follows each
   * from where this client left off. Chats already live here are skipped. Returns the chat ids attached.
   */
  async reattachRunning(signal?: AbortSignal): Promise<string[]> {
    if (!this.deps.core.attach || this.disposed) return [];
    let listed: Array<{ sessionId: string; startedAt: string }>;
    try {
      listed = decodeRunningTurns(await this.deps.core.json<unknown>("GET", "/agent/v2/turns", undefined, signal));
    } catch { return []; } // optional: an older core has no route, an offline core has no turns to show
    if (signal?.aborted || this.disposed) return [];
    // A turn this client stopped reading may have ended since: it is still followed (the replay ends with its result,
    // or 404 NO_TURN when the buffer expired and the saved history is the truth).
    const turns = [...listed];
    for (const [id, r] of this.runtimes) if (r.detached && !turns.some((t) => t.sessionId === id)) turns.push({ sessionId: id, startedAt: "" });
    const started: string[] = [];
    for (const t of turns) {
      if (this.deps.canFollow && !this.deps.canFollow(t.sessionId)) continue;
      const r = this.rt(t.sessionId);
      if (r.ac || r.state.phase === "streaming" || r.state.phase === "aborting") continue;
      // A detached runtime dropped its bubble, so its replay starts at 0 even for the same turn (attachedTurn matches).
      const restart = r.detached || r.attachedTurn !== t.startedAt || t.startedAt === "";
      if (restart) { r.seq = 0; r.gap = false; }
      r.attachedTurn = t.startedAt;
      started.push(t.sessionId);
      void this.runAttached(t.sessionId, !restart);
    }
    return started;
  }

  private mounts = 0;
  /**
   * Marks the controller as shown; returns the unmount function. A mount re-arms a controller that was disposed.
   *
   * An unmount does NOT stop the streams. The controller is one per surface for the whole app, not per view, and the
   * reply of a desktop chat is saved only by this client when its turn ends (`afterTurn`). A dock that was collapsed
   * mid-turn used to stop reading; if it stayed closed for longer than the core keeps a finished turn's replay
   * (60 s), the reply and any approval it was waiting on were lost for good. So a hidden surface keeps reading: the
   * reply is saved, the queue moves on, and a parked approval is still there when the surface comes back.
   */
  mount(): () => void {
    this.mounts++;
    this.disposed = false;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.mounts--;
    };
  }

  /**
   * Stops reading every stream: an explicit teardown, never called for a view unmount (see `mount`). Turns sent
   * detached keep running on the core; nothing is cancelled there.
   * The half reply shown here is dropped and the runtime goes idle (not "streaming" with a dead reader, which would
   * block re-attach): the next mount re-attaches and replays the turn from its first event into a fresh bubble.
   */
  dispose(): void {
    this.disposed = true;
    for (const [id, r] of this.runtimes) {
      const ac = r.ac;
      if (!ac) continue;
      r.ac = null;
      r.detached = true;
      ac.abort();
      this.dispatch(id, { type: "detach" });
    }
  }

  /** Drops a chat's runtime (after delete or when closing an idle chat). A running chat is kept. */
  forget(id: string): boolean {
    const r = this.runtimes.get(id);
    if (!r || r.state.phase === "streaming" || r.state.phase === "aborting") return false;
    this.runtimes.delete(id);
    this.emit();
    return true;
  }

  // --- turns ---------------------------------------------------------------------------------
  /** Sends a message. While a turn runs it is queued and sent when the turn ends. */
  send(id: string, text: string, opts: SendOptions, isRetry = false): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    const r = this.rt(id);
    const wasBusy = r.state.phase === "streaming" || r.state.phase === "aborting";
    const workspaceRoot = this.deps.workspaceRoot();
    const before = r.state.queue.length;
    const sendId = (this.deps.newId ?? defaultId)();
    this.dispatch(id, { type: "send", id: sendId, text: trimmed, replaceFailed: isRetry, workspaceRoot });
    if (opts.skills !== undefined || opts.attachments?.length) {
      r.extras.set(`${sendId}-u`, { skills: opts.skills, attachments: opts.attachments });
      while (r.extras.size > EXTRAS_KEPT) r.extras.delete(r.extras.keys().next().value as string);
    }
    if (wasBusy) {
      // Snapshot everything now: the entry is sent later with ITS OWN options and project, never the next message's.
      if (r.state.queue.length > before) r.queued.push({ text: trimmed, opts: { ...opts }, workspaceRoot });
      else this.restoreDraft(id, trimmed); // queue full: the reducer refused it, so the text goes back to the composer
      return;
    }
    void this.runTurn(id, trimmed, opts, workspaceRoot, !isRetry);
  }

  /** The skills and attachments a message was sent with, when this window sent it recently; else null. */
  sentExtras(id: string, messageId: string): Pick<SendOptions, "skills" | "attachments"> | null {
    return this.rt(id).extras.get(messageId) ?? null;
  }

  /** Retries the last message of a failed turn (fresh SDK session when the error asks for it). */
  retry(id: string): void {
    const r = this.rt(id);
    if (!r.lastSend || r.state.phase !== "error") return;
    const { text, opts, workspaceRoot } = r.lastSend;
    const unresumable = r.state.error?.code === "SESSION_UNRESUMABLE";
    // U#F5/R-023 #6: drop only this turn's interrupted partial at the end of the failed turn, keep the
    // conversation — resuming the session is what gives the retry its history (forcing `fresh` would send the
    // last message alone). `send(..., isRetry)` replaces the failed user+assistant pair in the view, so the
    // retried message appears once.
    const last = r.state.messages[r.state.messages.length - 1];
    const partial = last?.role === "assistant" && last.interrupted === true;
    this.dispatch(id, { type: "clear_error" });
    if (workspaceRoot !== this.deps.workspaceRoot()) { this.projectChanged(id, text); return; }
    // The partial was already written to the chat store when the stream died. Remove exactly that stored row
    // before the retry's turn can finish, so a reload cannot show the half reply beside the full answer. The
    // store only ever drops the newest row and only when it is an interrupted assistant reply, so an older
    // interrupted partial (and every other turn) is untouched; a failure here is reported and never blocks the
    // retry (the old behaviour: the partial stays).
    if (partial) void this.deps.store.dropInterruptedMessage(id).catch((e) => this.persistFailed(id, e));
    this.send(id, text, { ...opts, fresh: unresumable || opts.fresh }, true);
  }

  clearError(id: string): void { this.dispatch(id, { type: "clear_error" }); }

  /** The next message of this chat asks the core for its full history instead of a summary (the chat_continued action). */
  fullHistoryNext(id: string): void {
    const r = this.rt(id);
    if (r.fullHistoryNext) return;
    const at = lastAssistantIndex(r.state.messages);
    if (at < 0) return;
    const m = r.state.messages[at] as AssistantMessage;
    if (m.notices.length >= MAX_NOTICES_PER_MESSAGE) return;
    r.fullHistoryNext = true;
    this.dispatch(id, { type: "marker", kind: "full_history_next", level: "info", text: FULL_HISTORY_NEXT_NOTICE });
  }

  /** S-G: records that the folder was trusted (clears the banner if the notice still names `path`). */
  trustGranted(id: string, path: string): void { this.dispatch(id, { type: "trust_granted", path }); }

  /**
   * S-G: answers a parked approval or question through `POST /agent/v2/decision`. Fails closed: with no running turn,
   * no SDK session id, or an unreachable core nothing is sent as allowed and the result says why. `permanent` means
   * the request can never be answered (expired, unknown, another session): the card must not offer a retry.
   */
  async decide(id: string, req: { requestId: string; action: "allow" | "deny" | "always-allow" | "answer"; answers?: Record<string, string>; feedback?: string }): Promise<DecisionResult> {
    const s = this.rt(id).state;
    if (s.phase !== "streaming") return { ok: false, code: "TURN_ENDED", message: "The turn has ended, so this request can no longer be answered.", permanent: true };
    if (!s.pendingApprovals.some((a) => a.requestId === req.requestId)) return { ok: false, code: "NOT_PENDING", message: "This request is no longer waiting.", permanent: true };
    if (!s.sdkSessionId) return { ok: false, code: "NO_SESSION", message: "Cannot confirm: no session id for this turn. Nothing was allowed.", permanent: false };
    try {
      await this.deps.core.json("POST", "/agent/v2/decision", {
        requestId: req.requestId, sdkSessionId: s.sdkSessionId, action: req.action,
        ...(req.action === "answer" ? { answers: req.answers ?? {} } : {}),
        ...(req.action === "deny" && req.feedback?.trim() ? { feedback: req.feedback.trim().slice(0, 2000) } : {}),
      });
    } catch (e) {
      const h = httpLike(e);
      if (h && (h.code === "DECISION_EXPIRED" || h.code === "DECISION_UNKNOWN" || h.code === "DECISION_FORBIDDEN")) {
        return { ok: false, code: h.code, message: h.code === "DECISION_FORBIDDEN" ? "The core no longer accepts an answer for this request (session mismatch)." : "This request timed out on the core and can no longer be answered.", permanent: true };
      }
      const d = describeError(e);
      return { ok: false, code: d.code, message: `Cannot confirm: ${d.message}. Nothing was allowed.`, permanent: false };
    }
    this.dispatch(id, { type: "approval_answered", requestId: req.requestId });
    return { ok: true };
  }
  dropQueued(id: string, index: number): void {
    const r = this.rt(id);
    if (index >= 0 && index < r.queued.length) r.queued.splice(index, 1);
    this.dispatch(id, { type: "drop_queued", index });
  }

  /** The project changed since the message was typed: nothing is sent, the text goes back to the composer. */
  private projectChanged(id: string, text: string): void {
    this.dispatch(id, { type: "marker", kind: "queue_project_changed", level: "warning", text: PROJECT_CHANGED_NOTICE });
    this.restoreDraft(id, text);
  }

  abort(id: string): void {
    const r = this.rt(id);
    if (r.state.phase !== "streaming" || !r.ac) return;
    r.userAborted = true;
    this.dispatch(id, { type: "abort_requested" });
    const ac = r.ac;
    ac.abort();
    void cancelTurn(this.deps.core, id).catch(() => undefined); // frees the server lock; best effort
    // The stream normally rejects at once; this guarantees idle even if a transport swallows the abort.
    const grace = this.deps.abortGraceMs ?? 1500;
    void (this.deps.sleep ?? defaultSleep)(grace).then(() => {
      if (r.ac === ac && r.state.phase === "aborting") { r.ac = null; this.dispatch(id, { type: "aborted" }); this.afterTurn(id); }
    });
  }

  private async runAttached(id: string, resume: boolean): Promise<void> {
    const r = this.rt(id);
    const ac = new AbortController();
    r.ac = ac; r.userAborted = false; r.reattached = true; r.partialPersisted = false; r.detached = false;
    this.dispatch(id, { type: "reattach", id: (this.deps.newId ?? defaultId)(), resume });
    try {
      await this.follow(id, ac, true);
    } catch (e) {
      if (this.disposed || r.ac !== ac) return;
      if (ac.signal.aborted || r.userAborted) this.dispatch(id, { type: "aborted" });
      else { this.persistPartial(id); const d = describeError(e); this.dispatch(id, { type: "transport_error", code: d.code, message: d.message, retryable: d.retryable, keepApprovals: true }); }
    }
    if (this.disposed || r.ac !== ac) return;
    r.ac = null;
    this.afterTurn(id);
  }

  /**
   * Follows a turn through the replay stream from `r.seq` until it ends. Failures that leave no new event (network,
   * 429) retry with backoff; 404 NO_TURN means the turn is gone. Throws only on abort or an unexpected error.
   */
  private async follow(id: string, ac: AbortController, initial: boolean): Promise<void> {
    const r = this.rt(id);
    const attach = this.deps.core.attach!;
    let failures = 0;
    for (;;) {
      if (ac.signal.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      const before = r.seq;
      try {
        const frames = attach(`/agent/v2/turns/stream?sessionId=${encodeURIComponent(id)}&after=${r.seq}`, ac.signal);
        if (await this.readFrames(id, frames, ac, true) === "terminal") return;
        this.dispatch(id, r.gap ? { type: "replay_ended" } : { type: "stream_end", keepApprovals: true });
        return;
      } catch (e) {
        if (ac.signal.aborted) throw e;
        const h = httpLike(e);
        if (h?.status === 404 && h.code === "NO_TURN") {
          // The turn ended and its buffer expired: the saved history is the truth now.
          if (initial) { this.persistPartial(id); this.dispatch(id, { type: "reattach_cancel" }); r.reattached = false; r.loaded = false; void this.open(id); }
          else this.dispatch(id, { type: "stream_end" });
          return;
        }
        const transient = h !== null && ((h.status === 429) || (h.status === 0 && (h.code === "NETWORK" || h.code === "TIMEOUT")));
        if (r.seq > before) failures = 0;
        if (!transient || failures >= FOLLOW_DELAYS.length) throw e;
        await (this.deps.sleep ?? defaultSleep)(FOLLOW_DELAYS[failures++]);
      }
    }
  }

  private async runTurn(id: string, text: string, opts: SendOptions, workspaceRoot: string, persistUser = true, fromQueue = false): Promise<void> {
    const r = this.rt(id);
    // Taken into the options (so a retry of this message keeps it) and cleared: one message only.
    if (r.fullHistoryNext) { opts = { ...opts, continueMode: "replay" }; r.fullHistoryNext = false; }
    const ac = new AbortController();
    r.ac = ac; r.userAborted = false; r.lastSend = { text, opts, workspaceRoot }; r.seq = 0; r.gap = false; r.reattached = false; r.attachedTurn = null; r.partialPersisted = false;
    if (persistUser) this.persist(id, { role: "user", content: text, meta: { mode: opts.mode } });
    // Built per attempt: the single-use Bypass token goes out with the first attempt only (a later attempt rides the
    // grant the core opened, or is sent as Ask), and a queued message never takes a waiting token.
    const attemptBody = (): { body: Record<string, unknown>; headers?: Record<string, string> } => {
      const requested = opts.permissionMode ?? null;
      const gate = this.deps.bypass;
      const p = gate ? gate.prepare(id, requested, { allowToken: !fromQueue }) : { permissionMode: requested === "bypass" ? "ask" : requested };
      return {
        headers: "headers" in p ? p.headers : undefined,
        body: {
          message: text, mode: opts.mode, ...(this.deps.core.attach ? { detach: true } : {}), language: opts.language, skills: opts.skills, fresh: opts.fresh === true ? true : undefined,
          ...(opts.model ? { model: opts.model } : {}), ...(opts.provider ? { provider: opts.provider } : {}),
          ...(opts.effort ? { effort: opts.effort } : {}),
          ...(p.permissionMode ? { permissionMode: p.permissionMode } : {}),
          ...(opts.attachments?.length ? { attachments: opts.attachments } : {}), ...(opts.planExecute ? { planExecute: true } : {}),
          ...(opts.continueMode ? { continueMode: opts.continueMode } : {}),
          ...(opts.maxTurnUsd !== undefined ? { maxTurnUsd: opts.maxTurnUsd } : {}),
          ...this.deps.turnBody,
          agentContext: { chatSessionId: id, workspaceRoot, surface: "desktop" },
        },
      };
    };
    let dropped = false;
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          dropped = await this.readStream(id, attemptBody(), ac) === "dropped";
          break;
        } catch (e) {
          // The previous turn of this chat may still be unwinding on the server (it answers 409 until it has).
          const h = httpLike(e);
          if (h?.status === 403 && h.code === "HOST_APPROVAL_REQUIRED") {
            // The core does not hold an approval for this chat: back to Ask, no retry here. The user re-enables Bypass.
            this.deps.bypass?.rejected(id);
            this.onBypassRejected?.(id);
            throw Object.assign(new Error(BYPASS_NEEDS_APPROVAL_NOTICE), { status: 403, code: "HOST_APPROVAL_REQUIRED" });
          }
          const busy = h?.status === 409 && h.code === "TURN_IN_PROGRESS";
          if (busy && attempt < RETRY_409_DELAYS.length && !ac.signal.aborted && r.state.applied === 0) {
            await (this.deps.sleep ?? defaultSleep)(RETRY_409_DELAYS[attempt]);
            continue;
          }
          // A dropped connection mid-turn: the core keeps a detached turn running, so follow it from the last event.
          if (this.deps.core.attach && h?.status === 0 && (h.code === "NETWORK" || h.code === "TIMEOUT") && r.seq > 0 && !ac.signal.aborted) {
            dropped = true;
            break;
          }
          throw e;
        }
      }
      if (dropped) await this.follow(id, ac, false);
    } catch (e) {
      if (this.disposed) return;
      if (r.ac !== ac) return; // already forced idle
      if (ac.signal.aborted || r.userAborted) this.dispatch(id, { type: "aborted" });
      else { const d = describeError(e); this.dispatch(id, { type: "transport_error", code: d.code, message: d.message, retryable: d.retryable }); }
    }
    if (this.disposed || r.ac !== ac) return;
    r.ac = null;
    this.afterTurn(id);
  }

  /**
   * Reads the stream. Events are micro-batched (one reducer pass per BATCH_MS or BATCH_MAX events, at once on a
   * terminal event) so a 10k-delta reply costs a few hundred passes, not 10k, and the UI renders per frame anyway.
   */
  private async readStream(id: string, req: { body: unknown; headers?: Record<string, string> }, ac: AbortController): Promise<"done" | "dropped"> {
    const outcome = await this.readFrames(id, this.deps.core.stream("/agent/v2/stream", req.body, ac.signal, req.headers), ac, false);
    if (outcome === "terminal") return "done";
    if (ac.signal.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
    // Closed without a result/error: a detached turn is still running on the core, so follow it instead of failing.
    if (this.deps.core.attach && this.rt(id).seq > 0) return "dropped";
    this.dispatch(id, { type: "stream_end" });
    return "done";
  }

  /**
   * One reducer pass per BATCH_MS or BATCH_MAX frames (at once on a terminal event); a replay also yields to the UI
   * thread after each full batch so re-attaching to 2,000 buffered events never freezes the window. Live frames are
   * counted into `seq`; replay frames carry their own number and are ignored unless it is above the last one.
   * Resolves "terminal" when a result/error event was applied, else "ended" (the source closed).
   */
  private async readFrames(id: string, frames: AsyncIterable<string | ReplayFrame>, ac: AbortController, replay: boolean): Promise<"terminal" | "ended"> {
    const r = this.rt(id);
    let pending: AgentEvent[] = [];
    let malformed = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      // A stream this controller no longer owns (disposed, or superseded by a re-attach) must not write into the
      // current bubble: its abort lands asynchronously, so its last batch can reach here after the remount.
      if (r.ac !== ac) { pending = []; malformed = 0; return; }
      if (pending.length === 0 && malformed === 0) return;
      const events = pending, bad = malformed;
      pending = []; malformed = 0;
      this.dispatch(id, { type: "events", events, malformed: bad });
    };
    const terminal = () => { const ph = r.state.phase; return ph === "idle" || ph === "error"; };
    try {
      for await (const f of frames) {
        if (ac.signal.aborted) break;
        let payload: string;
        if (replay) {
          const fr = f as ReplayFrame;
          const marker = decodeReplayMarker(fr.data);
          if (marker?.kind === "info") {
            flush();
            if (marker.gap > 0) {
              r.gap = true;
              this.dispatch(id, { type: "marker", kind: "replay_gap", level: "warning", text: "Earlier output of this turn was dropped; the reply may be incomplete." });
            }
            continue;
          }
          const n = parseReplaySeq(fr.id);
          if (n === null || n <= r.seq) continue; // stale, repeated, out of order or unnumbered: never applied
          r.seq = n;
          if (marker?.kind === "truncated") {
            flush(); r.gap = true;
            this.dispatch(id, { type: "marker", kind: "replay_truncated", level: "warning", text: "A very large event was left out of the replay." });
            continue;
          }
          payload = fr.data;
        } else {
          r.seq++;
          payload = f as string;
        }
        const d = decodePayload(payload);
        if (d.ok) pending.push(d.event);
        else if (d.reason === "malformed") malformed++; // unknown types are ignored silently
        if (d.ok && (d.event.type === "result" || d.event.type === "error")) flush();
        else if (pending.length >= BATCH_MAX) { flush(); if (replay) await macrotask(); }
        else if (!timer) timer = setTimeout(flush, BATCH_MS);
        if (terminal()) return "terminal";
      }
    } finally {
      flush();
    }
    if (ac.signal.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
    return terminal() ? "terminal" : "ended";
  }

  /** After a turn ends: persist the reply, then send the next queued message. */
  private afterTurn(id: string): void {
    const r = this.rt(id);
    const last = [...r.state.messages].reverse().find((m): m is AssistantMessage => m.role === "assistant");
    if (last && last.seq === undefined && r.gap) {
      // NOTE: a re-attached reply with a replay gap is incomplete (the ring dropped its head), but the tail is
      // all there is: save it marked interrupted, as a dead turn's partial is, instead of losing it on reload.
      this.persistPartial(id);
    } else if (last && last.seq === undefined) {
      // A dead turn keeps what had arrived: "Interrupted", not a vanished reply (core restart or engine death).
      if (last.status === "error") this.persistPartial(id);
      else if (last.status === "done" || last.status === "aborted") {
        const content = assistantText(last);
        if (content) this.persist(id, { role: "assistant", content, meta: { mode: r.state.resolvedMode, model: r.state.model, status: last.status, tokenUsage: last.usage ?? null } });
      }
    }
    while (r.state.queue.length > 0 && r.state.phase === "idle") {
      const [text] = r.state.queue;
      const entry = r.queued.shift();
      this.dispatch(id, { type: "dequeue" });
      // Out of step with the reducer (never expected): do not guess options for it, give the text back.
      if (!entry || entry.text !== text) { this.restoreDraft(id, text); continue; }
      if (entry.workspaceRoot !== this.deps.workspaceRoot()) { this.projectChanged(id, text); continue; }
      this.dispatch(id, { type: "send", id: (this.deps.newId ?? defaultId)(), text, workspaceRoot: entry.workspaceRoot });
      void this.runTurn(id, text, entry.opts, entry.workspaceRoot, true, true);
      return;
    }
  }

  /** Write the text a dead turn streamed so far as one interrupted reply (once per turn). */
  private persistPartial(id: string): void {
    const r = this.rt(id);
    if (r.partialPersisted) return;
    const last = [...r.state.messages].reverse().find((m): m is AssistantMessage => m.role === "assistant" && m.seq === undefined);
    const content = last ? assistantText(last) : "";
    if (!last || !content.trim()) return;
    r.partialPersisted = true;
    this.dispatch(id, { type: "interrupted" });
    this.persist(id, { role: "assistant", content, meta: { mode: r.state.resolvedMode, model: r.state.model, status: "interrupted", interrupted: true, tokenUsage: last.usage ?? null } });
  }

  private persist(id: string, msg: { role: "user" | "assistant"; content: string; meta?: Record<string, unknown> | null }): void {
    this.deps.store.appendMessage(id, msg).catch((e) => this.persistFailed(id, e));
  }

  private persistFailed(id: string, e: unknown): void {
    this.deps.onPersistError?.(id, e);
    this.persistFailure = `A message in this chat could not be saved (${describeError(e).message}). It is on screen but not in the saved history.`;
    this.emit();
  }
}
