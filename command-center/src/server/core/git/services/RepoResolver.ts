import { Command, CommandExecutor, FileSystem, Path } from "@effect/platform";
import { Context, Effect, Layer, Option, Ref } from "effect";
import { z } from "zod";
import { indexDirectory, seedFolderMemory } from "../../../lib/db/indexDir.ts";
import { ApplicationContext } from "../../platform/services/ApplicationContext.ts";
import {
  findWorktreeRecordFor,
  isInsideFolder,
  parseWorktreeList,
  pickMainWorktree,
  type WorktreeRecord,
} from "../functions/repoIdentity.ts";

export type RepoIdentity = {
  /** Realpath of the repository's common git directory: one per repository, shared by its worktrees. */
  commonDir: string;
  /** The top of the checkout the folder is in, or null when it is in none (a bare repository's own folder). */
  toplevel: string | null;
  /** The folder new sessions in this repository run in, or null for a bare repository with no worktree. */
  mainWorktree: string | null;
};

const folderMemorySchema = z.object({
  version: z.literal(1),
  folders: z.record(
    z.string(),
    // Entries written before checkouts were recorded have no toplevel; they are asked again.
    z.object({ commonDir: z.string(), toplevel: z.string().nullable().optional(), at: z.number() }),
  ),
});
type FolderMemory = z.infer<typeof folderMemorySchema>;
type Place = Pick<RepoIdentity, "commonDir" | "toplevel">;

/** How long a no-repository answer holds while its folder stays the same (design §6.2). */
const NO_REPOSITORY_TTL_MS = 24 * 60 * 60 * 1000;
/** How long git's answers about a repository or an ancestor folder are reused within a sync. */
const SHORT_TTL_MS = 60 * 1000;

/** Remembers the results of `compute` per key for `ttlMs`. */
const memoize = <A>(ttlMs: number, compute: (key: string) => Effect.Effect<A>) => {
  const entries = new Map<string, { value: A; at: number }>();
  return (key: string): Effect.Effect<A> =>
    Effect.gen(function* () {
      const hit = entries.get(key);
      if (hit !== undefined && Date.now() - hit.at < ttlMs) return hit.value;
      const value = yield* compute(key);
      entries.set(key, { value, at: Date.now() });
      return value;
    });
};

const makeResolver = (memoryFilePath: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const executor = yield* CommandExecutor.CommandExecutor;

    const run = (cwd: string, ...args: string[]) =>
      Command.string(Command.make("git", ...args).pipe(Command.workingDirectory(cwd))).pipe(
        Effect.provideService(CommandExecutor.CommandExecutor, executor),
        Effect.option,
        // A failing git command exits non-zero with empty stdout, which Command.string doesn't treat as an error.
        Effect.map((out) =>
          Option.filter(
            Option.map(out, (text) => text.trim()),
            (text) => text !== "",
          ),
        ),
      );

    const loaded = yield* fs.readFileString(memoryFilePath).pipe(
      Effect.map((text): FolderMemory => {
        const parsed = folderMemorySchema.safeParse(JSON.parse(text));
        return parsed.success ? parsed.data : { version: 1, folders: {} };
      }),
      Effect.catchAll(() => Effect.succeed<FolderMemory>({ version: 1, folders: {} })),
    );
    const memory = yield* Ref.make(loaded);

    const remember = (folder: string, place: Place) =>
      Effect.gen(function* () {
        const next = yield* Ref.updateAndGet(memory, (m) => ({
          version: 1 as const,
          folders: { ...m.folders, [folder]: { ...place, at: Date.now() } },
        }));
        const tmp = `${memoryFilePath}.tmp`;
        yield* fs.makeDirectory(path.dirname(memoryFilePath), { recursive: true });
        yield* fs.writeFileString(tmp, JSON.stringify(next));
        yield* fs.rename(tmp, memoryFilePath);
      }).pipe(Effect.catchAll(() => Effect.void));

    // One `git worktree list` per repository serves every deleted folder checked in a sync.
    const worktrees: (commonDir: string) => Effect.Effect<WorktreeRecord[]> = memoize(
      SHORT_TTL_MS,
      (commonDir) =>
        run(commonDir, "worktree", "list", "--porcelain").pipe(
          Effect.map((out) => (Option.isSome(out) ? parseWorktreeList(out.value) : [])),
        ),
    );

    const mainWorktree = (commonDir: string): Effect.Effect<string | null> =>
      Effect.gen(function* () {
        const records = yield* worktrees(commonDir);
        const mtimes = new Map<string, number>();
        if (records.at(0)?.bare === true) {
          for (const record of records.slice(1)) {
            const stat = yield* fs.stat(record.path).pipe(Effect.option);
            if (Option.isSome(stat)) {
              mtimes.set(
                record.path,
                Option.getOrElse(stat.value.mtime, () => new Date(0)).getTime(),
              );
            }
          }
        }
        return pickMainWorktree(records, mtimes);
      });

    /** Common directory of an existing folder, if it is inside a repository. */
    const commonDirOf = (folder: string): Effect.Effect<Place | null> =>
      Effect.gen(function* () {
        const common = yield* run(
          folder,
          "rev-parse",
          "--path-format=absolute",
          "--git-common-dir",
        );
        if (Option.isNone(common)) return null;
        const commonDir = yield* fs
          .realPath(common.value)
          .pipe(Effect.orElseSucceed(() => common.value));
        const top = yield* run(folder, "rev-parse", "--show-toplevel");
        return { commonDir, toplevel: Option.getOrNull(top) };
      });

    // Many deleted folders share an ancestor such as /tmp; ask git about it once per sync.
    const ancestorCommonDirOf = memoize(SHORT_TTL_MS, commonDirOf);

    const nearestExistingAncestor = (folder: string): Effect.Effect<string | null> =>
      Effect.gen(function* () {
        let current = path.dirname(folder);
        while (true) {
          if (yield* fs.exists(current).pipe(Effect.orElseSucceed(() => false))) return current;
          const parent = path.dirname(current);
          if (parent === current) return null;
          current = parent;
        }
      });

    /** A folder's state on disk, or "missing" for a deleted one. */
    const folderKey = (folder: string) =>
      fs.stat(folder).pipe(
        // Entries coming or going change the folder's mtime, so `git init`, or replacing the folder
        // (which can reuse its inode), makes a new key.
        Effect.map(
          (info) =>
            `${Option.getOrElse(info.ino, () => 0)}:${Option.getOrElse(info.mtime, () => new Date(0)).getTime()}`,
        ),
        Effect.orElseSucceed(() => "missing"),
      );
    const noRepository = new Map<string, { key: string; at: number }>();

    const resolvePlace = (folder: string, knownCommonDirs: readonly string[]) =>
      Effect.gen(function* () {
        const remembered = (yield* Ref.get(memory)).folders[folder];
        if (remembered !== undefined && remembered.toplevel !== undefined)
          return { commonDir: remembered.commonDir, toplevel: remembered.toplevel };
        // A folder remembered before checkouts were recorded, now deleted, keeps its repository.
        if (
          remembered !== undefined &&
          !(yield* fs.exists(folder).pipe(Effect.orElseSucceed(() => false)))
        )
          return { commonDir: remembered.commonDir, toplevel: null };
        const key = yield* folderKey(folder);
        const none = noRepository.get(folder);
        if (none !== undefined && none.key === key && Date.now() - none.at < NO_REPOSITORY_TTL_MS)
          return null;
        const found = yield* findPlace(folder, knownCommonDirs);
        if (found === null) noRepository.set(folder, { key, at: Date.now() });
        return found;
      });

    const findPlace = (
      folder: string,
      knownCommonDirs: readonly string[],
    ): Effect.Effect<Place | null> =>
      Effect.gen(function* () {
        if (yield* fs.exists(folder).pipe(Effect.orElseSucceed(() => false))) {
          return yield* commonDirOf(folder);
        }

        for (const commonDir of knownCommonDirs) {
          const record = findWorktreeRecordFor(folder, yield* worktrees(commonDir));
          if (record !== undefined) return { commonDir, toplevel: record.path };
        }

        const ancestor = yield* nearestExistingAncestor(folder);
        if (ancestor === null) return null;
        const found = yield* ancestorCommonDirOf(ancestor);
        if (found !== null && found.toplevel !== null && isInsideFolder(folder, found.toplevel))
          return found;
        return null;
      });

    /** The folder's repository and checkout, remembered for later even after the folder is deleted. */
    const placeOf = (
      folder: string,
      knownCommonDirs: readonly string[],
    ): Effect.Effect<Place | null> =>
      Effect.gen(function* () {
        const place = yield* resolvePlace(folder, knownCommonDirs);
        if (place !== null) yield* remember(folder, place);
        return place;
      });

    /** The folder's repository, remembered for later even after the folder is deleted. */
    const commonDirFor = (
      folder: string,
      knownCommonDirs: readonly string[],
    ): Effect.Effect<string | null> =>
      Effect.map(placeOf(folder, knownCommonDirs), (place) => place?.commonDir ?? null);

    const resolve = (
      folder: string,
      knownCommonDirs: readonly string[],
    ): Effect.Effect<RepoIdentity | null> =>
      Effect.gen(function* () {
        const place = yield* placeOf(folder, knownCommonDirs);
        if (place === null) return null;
        return { ...place, mainWorktree: yield* mainWorktree(place.commonDir) };
      });

    /**
     * The folders the folder memory places in a repository, deleted worktrees included, so a
     * project's transcript folders can be named even after git has forgotten them (design §6.3).
     */
    const rememberedIn = (commonDir: string): Effect.Effect<string[]> =>
      Effect.map(Ref.get(memory), (m) =>
        Object.entries(m.folders)
          .filter(([, entry]) => entry.commonDir === commonDir)
          .map(([folder]) => folder),
      );

    return { resolve, commonDirFor, mainWorktree, worktrees, rememberedIn };
  });

export type IRepoResolver = Effect.Effect.Success<ReturnType<typeof makeResolver>>;

export class RepoResolver extends Context.Tag("RepoResolver")<RepoResolver, IRepoResolver>() {
  /** Folder memory at an explicit path, for tests. */
  static layerAt(memoryFilePath: string) {
    return Layer.effect(this, makeResolver(memoryFilePath));
  }

  /** Folder memory in the index folder beside the cache, outside it, so a cache rebuild keeps it. */
  static readonly Live = Layer.effect(
    this,
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const context = yield* ApplicationContext;
      const { globalClaudeDirectoryPath } = yield* context.claudeCodePaths;
      const homeDirectory = path.dirname(globalClaudeDirectoryPath);
      const indexDir = indexDirectory(homeDirectory);
      seedFolderMemory(indexDir, homeDirectory);
      return yield* makeResolver(path.resolve(indexDir, "folders.json"));
    }),
  );
}
