// Which project the desktop's background work (the Auto Tasks scheduler, the Loop run manager and the Factory run
// manager) may run for. Pure.

/**
 * The project root a background job of `kind` may use, or null. Every kind keeps its root in every mode, because a
 * hub or an ssh server has a project root (project_open is refused only in ssh mode). In ssh mode the Loop schedule,
 * the Factory run manager and the Auto Tasks scheduler run: their stages and revert guard use the server folder through
 * the Loop host commands (all SHARED in ssh_parity.rs). `mode` is undefined until the first status read, which keeps
 * every kind off until the mode is known.
 */
export function backgroundRoot(mode: string | undefined, projectRoot: string | null, kind: "loop" | "autotasks" | "factory"): string | null {
  if (mode === undefined) return null;
  return projectRoot;
}
