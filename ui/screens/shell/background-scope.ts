// Which project the desktop's background work (the Auto Tasks scheduler, the Loop run manager and the Factory run
// manager) may run for. Pure.

/**
 * The project root a background job of `kind` may use, or null. Local and hub mode keep every kind, because a hub can
 * have a project root (project_open is refused only in ssh mode). In ssh mode the Loop schedule and the Factory run
 * manager run: their stages run on the server through the Loop host commands. Auto Tasks stays off there, because its
 * files and revert guard are local only. `mode` is undefined until the first status read, which keeps every kind off
 * until the mode is known.
 */
export function backgroundRoot(mode: string | undefined, projectRoot: string | null, kind: "loop" | "autotasks" | "factory"): string | null {
  if (mode === undefined) return null;
  if (mode === "ssh" && kind === "autotasks") return null;
  return projectRoot;
}
