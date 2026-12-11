import { createHash } from "node:crypto";
import { Effect } from "effect";
import { isInsideFolder } from "../../git/functions/repoIdentity.ts";
import type { IRepoResolver } from "../../git/services/RepoResolver.ts";

/** A project from the settings, with the place its folder has in its repository (design §6.2). */
export type ConfiguredProject = {
  id: string;
  /** Realpath of `projects[].dir`. */
  dir: string;
  name: string;
  /** The repository's common git directory, or null when the folder is outside git. */
  commonDir: string | null;
  mainWorktree: string | null;
  /** The folder's path from the top of its checkout ("" at the top), or null outside git. */
  subPath: string | null;
};

type Resolver = Pick<IRepoResolver, "resolve">;

/** The id of a configured project: "p" and the first 16 hex digits of the sha256 of its folder. */
export const configuredProjectId = (dir: string): string =>
  `p${createHash("sha256").update(dir).digest("hex").slice(0, 16)}`;

/** Finds each configured folder's repository and place in it, once per settings load. */
export const resolveConfiguredProjects = (
  entries: readonly { dir: string; name: string }[],
  resolver: Resolver,
): Effect.Effect<ConfiguredProject[]> =>
  Effect.forEach(entries, ({ dir, name }) =>
    Effect.map(resolver.resolve(dir, []), (repo) => ({
      id: configuredProjectId(dir),
      dir,
      name,
      commonDir: repo?.commonDir ?? null,
      mainWorktree: repo?.mainWorktree ?? null,
      // A bare repository's own folder is in no checkout; it holds the whole repository.
      subPath: repo === null ? null : repo.toplevel === null ? "" : pathBelow(dir, repo.toplevel),
    })),
  );

/** `folder`'s path from `top` ("" for `top` itself), or null when `folder` is not inside it. */
const pathBelow = (folder: string, top: string): string | null => {
  if (folder === top) return "";
  return isInsideFolder(folder, top) ? folder.slice(top.replace(/\/$/, "").length + 1) : null;
};

const insidePlace = (subPath: string, projectSubPath: string) =>
  projectSubPath === "" || isInsideFolder(subPath, projectSubPath);

/** The deepest configured folder that is `cwd` or holds it. */
const matchByPath = (cwd: string, projects: readonly ConfiguredProject[]) => {
  let best: ConfiguredProject | null = null;
  for (const project of projects) {
    if (!isInsideFolder(cwd, project.dir)) continue;
    if (best === null || project.dir.length > best.dir.length) best = project;
  }
  return best;
};

const commonDirsOf = (projects: readonly ConfiguredProject[]) =>
  projects.flatMap((p) => (p.commonDir === null ? [] : [p.commonDir]));

/**
 * The configured project a session in `cwd` belongs to: the deepest configured folder holding it,
 * else, inside git, the deepest project at or above the same place in any checkout of its repository.
 */
export const matchProject = (
  cwd: string,
  projects: readonly ConfiguredProject[],
  resolver: Resolver,
): Effect.Effect<string | null> =>
  Effect.gen(function* () {
    const byPath = matchByPath(cwd, projects);
    if (byPath !== null) return byPath.id;
    if (!projects.some((p) => p.commonDir !== null)) return null;

    const repo = yield* resolver.resolve(cwd, commonDirsOf(projects));
    if (repo === null || repo.toplevel === null) return null;
    const subPath = pathBelow(cwd, repo.toplevel);
    if (subPath === null) return null;
    let best: ConfiguredProject | null = null;
    for (const project of projects) {
      if (project.commonDir !== repo.commonDir || project.subPath === null) continue;
      if (!insidePlace(subPath, project.subPath)) continue;
      if (best === null || project.subPath.length > (best.subPath ?? "").length) best = project;
    }
    return best?.id ?? null;
  });

/**
 * Whether a transcript folder launched in `launchDir` can hold a project's session: Claude Code only
 * moves a session into a worktree of its own repository, so one launched elsewhere never can.
 */
export const couldMatch = (
  launchDir: string,
  projects: readonly ConfiguredProject[],
  resolver: Resolver,
): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    if (matchByPath(launchDir, projects) !== null) return true;
    const commonDirs = commonDirsOf(projects);
    if (commonDirs.length === 0) return false;
    const repo = yield* resolver.resolve(launchDir, commonDirs);
    return repo !== null && commonDirs.includes(repo.commonDir);
  });
