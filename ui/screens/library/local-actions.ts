// Library actions that open this computer's file manager. In ssh mode the Library's project files are on the server, so
// "Reveal in Finder" becomes "Copy server path" (see shell/server-path.ts); the actions that need this computer are left out.
import { projectRelativeOf, type LocationReveal } from "./extensions/legacy-labels.ts";
import { COPY_SERVER_PATH_LABEL, fileManagerActionFor } from "../shell/server-path.ts";
import { copyText } from "../../kit/src/clipboard.ts";
import type { NotesRoot } from "./host.ts";
import { chooseServerFolder } from "../remote-folder/chooser.ts";

/**
 * "Change notes folder" is offered only when no project is open: with a project open its llm-doc is the notes folder, in SSH
 * mode as on this computer.
 */
export function changeFolderFor(projectOpen: boolean, choose: (() => void) | null): (() => void) | null {
  return projectOpen || choose === null ? null : choose;
}

/**
 * ssh mode: "Clear folder" forgets the folder chosen on the server. The project's own llm-doc is not a chosen folder, so it
 * has nothing to clear; local mode clears through its own chooser.
 */
export function clearFolderFor(ssh: boolean, root: NotesRoot | null, clear: () => void): (() => void) | null {
  return ssh && root !== null && root.project !== true ? clear : null;
}

/**
 * ssh mode: "Choose folder…" asks the server folder picker for a folder on the server and stores it. The notes folder is
 * a folder on the server here, so the picker (not the save panel on this computer) is the chooser.
 */
export async function chooseServerNotesFolder(store: { setServerRoot(path: string): Promise<void> }): Promise<void> {
  const path = await chooseServerFolder({ title: "Choose the notes folder on this server" });
  if (path !== null) await store.setServerRoot(path);
}

/** Export a note through the save panel, or undefined in ssh mode: the save panel and its file are this computer's. */
export function exportFileFor<T extends (name: string, text: string) => Promise<string | null>>(ssh: boolean, exportNote: T): T | undefined {
  return ssh ? undefined : exportNote;
}

/**
 * Reveal for the extension panes: only a location inside the open project. Outside ssh mode it reveals; in ssh mode it
 * copies the absolute server path.
 */
export function projectLocationReveal(
  ssh: boolean,
  rootOf: () => string | null,
  reveal: (relPath: string) => void,
  copy: (text: string) => void = copyText,
): LocationReveal {
  return {
    label: ssh ? COPY_SERVER_PATH_LABEL : undefined,
    canReveal: (location) => projectRelativeOf(location, rootOf()) !== null,
    reveal: (location) => {
      const root = rootOf();
      const rel = projectRelativeOf(location, root);
      if (rel === null) return;
      void fileManagerActionFor(ssh, root, (relPath) => Promise.resolve(reveal(relPath)), copy)?.run(rel);
    },
  };
}
