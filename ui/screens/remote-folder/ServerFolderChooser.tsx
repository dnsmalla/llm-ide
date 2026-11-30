// The mount for "choose a server folder": the shell renders it once. It shows the same picker as Open a project, in
// choose mode, while a request is open, and answers the request with the folder or with null on Cancel and Escape.
import { useSyncExternalStore, type ReactNode } from "react";
import { FolderPicker } from "./FolderPicker.tsx";
import { currentServerFolderChooser, subscribeServerFolderChooser } from "./chooser.ts";
import type { PickerDeps, WorkspaceIo } from "./model.ts";

export interface ServerFolderChooserProps {
  io: WorkspaceIo;
  deps: PickerDeps;
}

export function ServerFolderChooser({ io, deps }: ServerFolderChooserProps): ReactNode {
  const request = useSyncExternalStore(subscribeServerFolderChooser, currentServerFolderChooser, currentServerFolderChooser);
  if (request === null) return null;
  return (
    <FolderPicker
      key={request.id}
      io={io}
      deps={deps}
      options={{ purpose: "choose", title: request.title }}
      onChosen={(path) => request.resolve(path)}
      onClose={() => request.resolve(null)}
    />
  );
}
