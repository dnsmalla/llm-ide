import { memo, useRef, useState, type ReactNode } from "react";
import { Floating } from "./Floating";
import { ChatBubbleIcon, ChevronIcon, FolderIcon, Icon, THEMES, type ThemeId } from "@llmide/ui-kit";
import { ActivityBell } from "./ActivityBell";
import { BusInbox } from "./approvals/BusInbox";
import { MenuButton, type MenuItem } from "./MenuButton";
import { shellBus } from "./bus";
import { host, type ProjectInfo } from "./host";
import { fileManagerLabel } from "../settings/project-model.ts";
import { COPY_SERVER_PATH_LABEL } from "./server-path.ts";
import { DiagnosticsPanel } from "./DiagnosticsPanel";
import { useActiveProject, useCoreSession, useCoreStatusView, useFeatures } from "./use-shell";
import { HOME_CHOICES, readHome, selectHome, storeHome } from "./landing";
import { SECTIONS, type SectionId } from "./sections";
import { isSectionEnabled } from "./features";
import { safeText } from "./safe-text";
import { copyText } from "../../kit/src/clipboard.ts";

export interface ProjectMenuActions {
  openRecent(index: number): Promise<unknown>;
  openFolder(): Promise<unknown>;
  closeProject(): Promise<unknown>;
  reveal(): void;
}

/**
 * What the switcher offers for the server mode. In ssh mode the project is on the server: the local recent list, New
 * project and Reveal in Finder are not offered (their commands are refused there), and Open Folder becomes the server
 * folder picker, only when the shell has one.
 */
export interface ProjectSwitcherContext {
  ssh: boolean;
  openServerFolder?: (() => void) | null;
}

/**
 * The project switcher's rows (Mac `ProjectSwitcher`): recent projects, New, Open Folder, then "Reveal in Finder"
 * only while a project is open (the Mac shows it only for the active project), then Close. Pure, so tests need no DOM.
 */
export function projectSwitcherItems(project: ProjectInfo | null, recent: readonly ProjectInfo[], a: ProjectMenuActions, context: ProjectSwitcherContext = { ssh: false }): MenuItem[] {
  if (context.ssh) {
    const openServer = context.openServerFolder ?? null;
    return [
      ...(openServer ? [{ id: "open", label: "Open server folder…", onSelect: openServer }] : []),
      // The project is on the server: Reveal in Finder becomes Copy server path, which copies the server root.
      ...(project ? [{ id: "copy-path", label: COPY_SERVER_PATH_LABEL, title: "Copy the project folder's path on the server.", onSelect: () => void copyText(project.root) }] : []),
      { id: "close", label: "Close project", title: "Back to the Welcome page. Nothing is deleted.", disabled: !project, onSelect: () => void a.closeProject() },
    ];
  }
  return [
    ...recent.map((p, i) => ({
      id: `recent-${i}`,
      label: safeText(p.name, 60),
      title: safeText(p.root, 300),
      checked: project?.root === p.root,
      onSelect: () => void a.openRecent(i),
    })),
    { id: "new", label: "New project…", onSelect: () => shellBus.publish({ type: "goto-section", section: "welcome", anchor: "new" }) },
    { id: "open", label: "Open Folder…", onSelect: () => void a.openFolder() },
    ...(project ? [{ id: "reveal", label: fileManagerLabel(), title: "Show the project folder in the file manager.", onSelect: a.reveal }] : []),
    { id: "close", label: "Close project", title: "Back to the Welcome page. Nothing is deleted.", disabled: !project, onSelect: () => void a.closeProject() },
  ];
}

const ProjectSwitcher = memo(function ProjectSwitcher({ ssh, openServerFolder }: ProjectSwitcherContext) {
  const { project, recent, openFolder, openRecent, closeProject, error, refresh } = useActiveProject();
  const [revealError, setRevealError] = useState<string | null>(null);
  const items = projectSwitcherItems(project, recent, {
    openRecent,
    openFolder,
    closeProject,
    reveal: () => {
      setRevealError(null);
      host.projectReveal().catch((e: unknown) => setRevealError(safeText(e instanceof Error ? e.message : String(e), 200)));
    },
  }, { ssh, openServerFolder });
  return (
    <>
      <MenuButton
        ariaLabel={`Project: ${project?.name ?? "none"}. Switch project`}
        className="sh-statusbar-item sh-statusbar-project"
        items={items}
        up
        onOpen={() => void refresh()}
      >
        <FolderIcon />
        <span className="sh-ellipsis">{project ? safeText(project.name, 60) : "No project"}</span>
        <span className="sh-caret">
          <ChevronIcon />
        </span>
      </MenuButton>
      {error && (
        <span className="sh-statusbar-text sh-danger" role="status" title={error}>
          Project error
        </span>
      )}
      {revealError && (
        <span className="sh-statusbar-text sh-danger" role="status" title={revealError}>
          Could not reveal the folder
        </span>
      )}
    </>
  );
});

/** Which section a project lands on (stored per viewer; default Explorer). */
const HomePicker = memo(function HomePicker() {
  const features = useFeatures();
  const [home, setHome] = useState<SectionId>(() => readHome());
  const choices = HOME_CHOICES.filter((id) => isSectionEnabled(id, features.usable));
  // The status shows the section a project would really open on, not a stored choice whose feature is off.
  const effective = selectHome(home, features.usable);
  const label = SECTIONS.find((s) => s.id === effective)?.label ?? "Explorer";
  return (
    <MenuButton
      ariaLabel={`Home page: ${label}. Choose the section a project opens on`}
      className="sh-statusbar-item"
      up
      items={choices.map((id) => ({
        id,
        label: SECTIONS.find((s) => s.id === id)?.label ?? id,
        checked: id === effective,
        onSelect: () => {
          storeHome(id);
          setHome(id);
        },
      }))}
    >
      Home: {label}
      <span className="sh-caret">
        <ChevronIcon />
      </span>
    </MenuButton>
  );
});

/** Core state chip: re-renders only when the derived status view changes. */
const CoreChip = memo(function CoreChip() {
  const view = useCoreStatusView();
  const [diag, setDiag] = useState(false);
  const coreButton = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button ref={coreButton} type="button" className="sh-statusbar-core sh-statusbar-item" aria-live="polite" aria-haspopup="dialog" aria-expanded={diag} data-level={view.level} title={view.detail ?? "Show core diagnostics"} onClick={() => setDiag((v) => !v)}>
        <span className="sh-dot" aria-hidden="true" />
        {view.label}
      </button>
      {diag && (
        <Floating anchor={coreButton.current} placement="above-start" onDismiss={() => setDiag(false)}>
          <DiagnosticsPanel onClose={() => setDiag(false)} />
        </Floating>
      )}
      {view.hints.map((h) => (
        <button
          key={h.id}
          type="button"
          className="sh-statusbar-item"
          data-hint={h.id}
          data-level={h.level}
          aria-label={h.command ? `${h.text} Press to copy the command.` : h.text}
          title={h.text}
          onClick={() => {
            if (h.command) void copyText(h.command);
          }}
        >
          {h.id === "foreign_core" ? "Other server on :3456" : "Ports busy"}
        </button>
      ))}
      {view.claudeNotice && (
        <button type="button" className="sh-statusbar-item sh-warning" title={`${view.claudeNotice} Open Settings.`} onClick={() => shellBus.publish({ type: "goto-section", section: "settings", anchor: "providers" })}>
          Claude Code not found
        </button>
      )}
    </>
  );
});

/** The /health mismatch chip; exported separately so its text/ARIA can be tested without the bar's hooks. */
export function ServerOutdatedChip({ warning }: { warning: string }) {
  return (
    <button type="button" className="sh-statusbar-item sh-warning" title={warning} aria-label={`Server out of date. ${warning} Open Server settings.`} onClick={() => shellBus.publish({ type: "goto-section", section: "settings", anchor: "server" })}>
      Server out of date
    </button>
  );
}

/** The Mac's "llm-chat" badge: Chat is reachable from every screen. Signed-in only, like the Mac's whole bar. */
const ChatItem = memo(function ChatItem({ active, onToggle }: { active: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      className="sh-statusbar-item"
      aria-label="Chat popup"
      aria-pressed={active}
      title="Chat (read-only popup)"
      onClick={onToggle}
    >
      <ChatBubbleIcon size={12} />
      Chat
    </button>
  );
});

interface Props {
  /** `/health` says the core is older than this app; the chip opens the Server settings card. */
  apiWarning?: string | null;
  /** Status-bar terminal toggle (non-Explorer sections). */
  terminalItem?: ReactNode | null;
  theme: ThemeId;
  /** The chat popup is open (the item is marked pressed). */
  chatActive?: boolean;
  /** Opens or closes the chat popup. */
  onChat?: () => void;
  onTheme: (id: ThemeId) => void;
  /** Opens Help & Support (bottom bar, always visible). */
  onHelp?: () => void;
  /** Ssh server mode: the project switcher offers the server folder picker instead of local project actions. */
  ssh?: boolean;
  /** The SSH server folder picker; absent until it ships, and then no server folder action is offered. */
  openServerFolder?: (() => void) | null;
  /** A controller run is going: the project switcher is inert until it ends. */
  controllerLocked?: boolean;
}

export const StatusBar = memo(function StatusBar({ apiWarning = null, theme, onTheme, chatActive = false, onChat, terminalItem = null, onHelp, ssh = false, openServerFolder = null, controllerLocked = false }: Props) {
  const { signedIn } = useCoreSession();
  const themeLabel = THEMES.find((t) => t.id === theme)?.label ?? theme;
  return (
    <footer className="sh-statusbar" aria-label="Status">
      <span data-controller-lock="project-switch" inert={controllerLocked} style={{ display: "contents" }}>
        <ProjectSwitcher ssh={ssh} openServerFolder={openServerFolder} />
      </span>
      <CoreChip />
      {apiWarning && <ServerOutdatedChip warning={apiWarning} />}
      <span className="sh-spacer" />
      <HomePicker />
      <MenuButton
        ariaLabel={`Theme: ${themeLabel}`}
        up
        items={THEMES.map((t) => ({ id: t.id, label: t.label, checked: t.id === theme, onSelect: () => onTheme(t.id) }))}
      >
        {themeLabel}
        <span className="sh-caret">
          <ChevronIcon />
        </span>
      </MenuButton>
      {onHelp ? <button type="button" className="sh-statusbar-item sh-statusbar-help" onClick={onHelp} title="Help & Support (Ctrl+/)" aria-label="Help & Support"><Icon name="info" size={13} /><span>Help</span></button> : null}
      {terminalItem}
      <BusInbox />
      <ActivityBell />
      {signedIn && onChat ? <ChatItem active={chatActive} onToggle={onChat} /> : null}
    </footer>
  );
});
