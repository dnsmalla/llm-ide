import { useEffect, useMemo, useState } from "react";
import { ServerHome } from "./ServerHome.tsx";
import { closeServerConnection } from "../shell/close-server.ts";
import { goHomeAfterOpen, serverOpenDeps, serverWorkspaceIo } from "../remote-folder/wiring.ts";
import "@llmide/ui-kit/styles.css";
import "./welcome.css";
import type { SectionProps } from "../shell/sections";
import { shellBus } from "../shell/bus";
import { core } from "../shell/runtime";
import { projectStore } from "../shell/project-store";
import { readHome } from "../shell/landing";
import { useActiveProject } from "../shell/use-shell";
import { registerNewProject, rememberClonedRepo, repoProjectName } from "./model";
import { readRepoConfig, writeRepoConfig } from "../settings/repo-config";
import { repoKeyOf } from "../../kit/src/repo.ts";
import { safeText } from "../shell/safe-text";
import { WelcomeScreen, type WelcomeActions } from "./WelcomeScreen";
import type { WelcomeSsh } from "./SshWelcome.tsx";
import { invokeHost, switchToSshMode } from "../shell/host";
import { createSshServerIo } from "../settings/ssh-server-model";

/** The Home section: shown while no project is open (and reachable any time from the nav). */
export default function WelcomeSection({ mode, onOpenServerFolder }: SectionProps) {
  const p = useActiveProject();
  const [focusNew, setFocusNew] = useState(0);
  const [guideSignal, setGuideSignal] = useState(0);
  // The Loop run manager is loaded lazily, as self-heal does, so Welcome does not pull it into its chunk. Until it has
  // loaded the answer is unknown, which the dialog treats as "work may be running" and so asks before restarting.
  const [liveRuns, setLiveRuns] = useState<(() => readonly unknown[]) | null>(null);
  useEffect(() => {
    void import("../loop/native/run-manager").then((m) => setLiveRuns(() => m.liveRuns), () => undefined);
  }, []);
  // The SSH connect card talks to the host through the same commands as Settings' SSH card.
  const ssh = useMemo<WelcomeSsh>(
    () => ({
      io: createSshServerIo(invokeHost),
      // The confirmed Switch: save the SSH mode, then restart. Connect alone saves no mode.
      switchToServer: async () => {
        await switchToSshMode();
        await invokeHost<unknown>("app_restart");
      },
      // Loop runs (running or queued) live in this window and end with the restart; the same signal self-heal uses.
      hasLiveWork: () => (liveRuns === null ? true : liveRuns().length > 0),
    }),
    [liveRuns],
  );
  // "New project" buttons elsewhere (the no-project cards) ask for the form via the shell bus.
  useEffect(() => {
    const take = (ev: { section: string; anchor?: string } | null) => {
      if (ev && ev.section === "welcome" && ev.anchor === "new") setFocusNew((n) => n + 1);
      if (ev && ev.section === "welcome" && ev.anchor === "guide") setGuideSignal((n) => n + 1);
    };
    take(shellBus.takePending("goto-section"));
    return shellBus.subscribe("goto-section", (ev) => {
      shellBus.takePending("goto-section");
      take(ev);
    });
  }, []);
  const actions = useMemo<WelcomeActions>(
    () => ({
      createProject: (name) => projectStore.createProject(name, (project) => registerNewProject(project, { core })),
      createFromRepo: async ({ provider, url, token }) => {
        const named = repoProjectName(url, provider);
        if (!named.ok) throw new Error(named.error);
        // The project is made first (folder dialog); a failed clone leaves it open with the reason in the project notice.
        return projectStore.createProject(named.name, async (project) => {
          const warnings = await registerNewProject(project, { core });
          try {
            const raw = await invokeHost<{ path?: unknown }>("repo_clone", { provider, url, token: token || undefined });
            if (typeof raw?.path !== "string") throw new Error("the host returned no cloned path");
            writeRepoConfig(rememberClonedRepo(readRepoConfig(), provider, url, raw.path));
            // As Settings → Repositories does: register the clone with the core, then import its open issues (best effort).
            await core.request("/auth/me/repos", { method: "POST", body: { path: raw.path } }).catch(() => undefined);
            const slug = repoKeyOf(provider, url);
            if (slug) await core.request("/kb/connect-github-issues", { method: "POST", body: { provider, repo: slug, state: "open" } }).catch(() => undefined);
          } catch (e) {
            warnings.push(`The repository was not cloned (${safeText(e instanceof Error ? e.message : String(e), 200)}). Clone it from Settings → Repositories.`);
          }
          return warnings;
        });
      },
      openFolder: () => projectStore.openFolder(),
      openRecent: (i) => projectStore.openRecent(i),
      forgetRecent: (e) => projectStore.forgetRecent(e),
      closeProject: () => projectStore.closeProject(),
      // Only navigates when a project is actually open (a cancelled dialog leaves the Welcome page in place).
      goHome: () => {
        if (projectStore.getSnapshot().project) shellBus.publish({ type: "goto-section", section: readHome() });
      },
    }),
    [],
  );
  // ssh mode: the Home page is the server's home (its own connection, recent folders and Open folder…). The local
  // actions here (New project, Open folder, the local recents) act on this computer and are refused over ssh.
  const workspace = useMemo(() => serverWorkspaceIo(), []);
  const serverDeps = useMemo(() => serverOpenDeps(), []);
  const serverHome = mode === "ssh" ? (
    <ServerHome
      io={ssh.io}
      workspace={workspace}
      deps={serverDeps}
      folder={p.project}
      onOpenPicker={() => onOpenServerFolder?.()}
      onOpened={goHomeAfterOpen}
      onContinue={goHomeAfterOpen}
      onCloseServer={() => closeServerConnection(projectStore.guardLeave, () => invokeHost<unknown>("app_restart"))}
    />
  ) : undefined;
  return <WelcomeScreen project={p.project} recent={p.recentAll} error={p.error} actions={actions} focusNew={focusNew} guideSignal={guideSignal} ssh={ssh} serverHome={serverHome} />;
}
