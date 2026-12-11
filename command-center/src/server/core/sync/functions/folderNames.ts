import { Effect } from "effect";
import type { IRepoResolver } from "../../git/services/RepoResolver.ts";
import type { ConfiguredProject } from "../../project/functions/matchProject.ts";

/**
 * The name Claude Code gives a session's transcript folder: the folder it was launched in, with
 * every character that isn't a letter or digit replaced by a dash (design A.1). Different folders can
 * share a name (`/r/app/x` and `/r/app-x`), so a name says where to look, never whose a session is.
 */
export const encodeFolder = (dir: string): string => dir.replace(/[^A-Za-z0-9]/g, "-");

/**
 * Whether a transcript folder's name can hold a session launched in one of the encoded roots or
 * below it: the root's own name, or a name that starts with it followed by a dash (design §6.4).
 */
export const fits = (name: string, encodedRoots: readonly string[]): boolean =>
  encodedRoots.some((root) => name === root || name.startsWith(`${root}-`));

/**
 * The folders a project's sessions can be launched in, as roots of names: its own folder, the same
 * place in every worktree git lists for its repository, and every folder the folder memory places in
 * that repository, which keeps deleted worktrees (design §6.4).
 */
export const projectRoots = (
  project: Pick<ConfiguredProject, "dir" | "commonDir" | "subPath">,
  resolver: Pick<IRepoResolver, "worktrees" | "rememberedIn">,
): Effect.Effect<string[]> =>
  Effect.gen(function* () {
    const roots = new Set([project.dir]);
    if (project.commonDir === null) return [...roots];
    const below = project.subPath ?? "";
    for (const worktree of yield* resolver.worktrees(project.commonDir)) {
      if (worktree.bare) continue;
      roots.add(below === "" ? worktree.path : `${worktree.path.replace(/\/$/, "")}/${below}`);
    }
    for (const folder of yield* resolver.rememberedIn(project.commonDir)) roots.add(folder);
    return [...roots];
  });
