// One request at a time for "choose a folder on the server". A screen asks with chooseServerFolder(); the shell's mount
// (ServerFolderChooser.tsx) shows the picker in choose mode and answers through the request's resolve. No React here, so
// the request is testable on its own.

export interface ServerFolderRequest {
  /** Unique per request, so the mounted picker starts afresh for each one. */
  id: number;
  title: string;
  /** Answers the request: the chosen absolute path, or null when the user cancelled. */
  resolve(path: string | null): void;
}

type Listener = (request: ServerFolderRequest | null) => void;

let current: ServerFolderRequest | null = null;
let sequence = 0;
const listeners = new Set<Listener>();

function publish(): void {
  for (const listener of [...listeners]) listener(current);
}

/**
 * Asks the user to choose a folder on the server. Resolves the absolute path, or null when cancelled. A request that is
 * still open is cancelled first: only one picker is on screen, and the newer question is the one the user sees.
 */
export function chooseServerFolder(options: { title: string }): Promise<string | null> {
  current?.resolve(null);
  return new Promise<string | null>((resolve) => {
    const request: ServerFolderRequest = {
      id: ++sequence,
      title: options.title,
      resolve: (path) => {
        // Only the request that is still open may answer; a late answer from a replaced request is dropped.
        if (current !== request) return;
        current = null;
        publish();
        resolve(path);
      },
    };
    current = request;
    publish();
  });
}

/** Ends the open request as cancelled (the picker closes). Used when the server mode leaves ssh under it. */
export function cancelServerFolderChooser(): void {
  current?.resolve(null);
}

/** The open request, or null. */
export function currentServerFolderChooser(): ServerFolderRequest | null {
  return current;
}

/** Hears each request as it opens (and null when it ends). Returns the unsubscribe. */
export function subscribeServerFolderChooser(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
