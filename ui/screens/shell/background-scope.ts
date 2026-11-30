// Which project the desktop's background work (the Auto Tasks scheduler and the Loop run manager) may run for. Pure.

/**
 * The project root a background job of `kind` may use, or null. Local and hub mode keep both kinds, because a hub can
 * have a project root (project_open is refused only in ssh mode). In ssh mode the Loop schedule runs: its stages run on
 * the server through the Loop host commands. Auto Tasks stays off there, because its files and revert guard are local
 * only. `mode` is undefined until the first status read, which keeps both kinds off until the mode is known.
 */
export function backgroundRoot(mode: string | undefined, projectRoot: string | null, kind: "loop" | "autotasks"): string | null {
  if (mode === undefined) return null;
  if (mode === "ssh" && kind === "autotasks") return null;
  return projectRoot;
}
