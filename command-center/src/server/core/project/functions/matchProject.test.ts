import { Command, FileSystem, Path } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { expect } from "vitest";
import { RepoResolver } from "../../git/services/RepoResolver.ts";
import {
  configuredProjectId,
  couldMatch,
  matchProject,
  resolveConfiguredProjects,
} from "./matchProject.ts";

const git = (cwd: string, ...args: string[]) =>
  Command.string(
    Command.make("git", "-c", "user.email=t@example.com", "-c", "user.name=t", ...args).pipe(
      Command.workingDirectory(cwd),
    ),
  );

/** A temp folder with a repository `app` holding one commit, and a linked worktree `app-wt`. */
const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const app = path.join(root, "app");
  yield* fs.makeDirectory(path.join(app, "web", "src"), { recursive: true });
  yield* git(app, "init", "-q", "-b", "main");
  yield* fs.writeFileString(path.join(app, "web", "src", "a.txt"), "a");
  yield* git(app, "add", ".");
  yield* git(app, "commit", "-q", "-m", "init");
  const linked = path.join(root, "app-wt");
  yield* git(app, "worktree", "add", "-q", "-b", "feature", linked);
  return { root, app, linked, memory: path.join(root, "folders.json") };
});

const withResolver = <A, E>(
  memory: string,
  body: (r: RepoResolver["Type"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    return yield* body(yield* RepoResolver);
  }).pipe(Effect.provide(RepoResolver.layerAt(memory).pipe(Layer.provide(NodeContext.layer))));

/** Resolves the configured folders, then matches each cwd. */
const matchAll = (memory: string, dirs: string[], cwds: string[]) =>
  withResolver(memory, (resolver) =>
    Effect.gen(function* () {
      const projects = yield* resolveConfiguredProjects(
        dirs.map((dir) => ({ dir, name: dir })),
        resolver,
      );
      const ids: (string | null)[] = [];
      for (const cwd of cwds) ids.push(yield* matchProject(cwd, projects, resolver));
      return ids;
    }),
  );

describe("matchProject", () => {
  it.scoped("files a folder under the deepest configured folder holding it", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { app, memory } = yield* setup;
      const web = path.join(app, "web");
      const ids = yield* matchAll(memory, [app, web], [path.join(web, "src"), app]);
      expect(ids).toEqual([configuredProjectId(web), configuredProjectId(app)]);
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("files a worktree's subfolder at the same place in the main checkout's project", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { app, linked, memory } = yield* setup;
      const web = path.join(app, "web");
      const ids = yield* matchAll(memory, [app, web], [path.join(linked, "web", "src"), linked]);
      expect(ids).toEqual([configuredProjectId(web), configuredProjectId(app)]);
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("files a bare repository's worktrees together, whichever one is configured", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, app, memory } = yield* setup;
      const bare = path.join(root, "bare.git");
      yield* git(root, "clone", "-q", "--bare", app, bare);
      const one = path.join(root, "one");
      const two = path.join(root, "two");
      yield* git(bare, "worktree", "add", "-q", one, "main");
      yield* git(bare, "worktree", "add", "-q", "-b", "two", two);
      // The newest worktree is the bare repository's main one; the project is set up in the other.
      yield* fs.writeFileString(path.join(two, "touch.txt"), "t");
      const ids = yield* matchAll(memory, [one], [path.join(two, "web"), one]);
      expect(ids).toEqual([configuredProjectId(one), configuredProjectId(one)]);
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("keeps a deleted worktree's sessions with the project through git's records", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, app, memory } = yield* setup;
      const gone = path.join(root, "elsewhere", "wt-gone");
      yield* git(app, "worktree", "add", "-q", "-b", "gone", gone);
      yield* fs.remove(gone, { recursive: true });
      const ids = yield* matchAll(memory, [app], [path.join(gone, "web")]);
      expect(ids).toEqual([configuredProjectId(app)]);
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("matches a folder outside git by path only", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, memory } = yield* setup;
      const notes = path.join(root, "notes");
      yield* fs.makeDirectory(path.join(notes, "daily"), { recursive: true });
      const ids = yield* matchAll(memory, [notes], [path.join(notes, "daily"), root]);
      expect(ids).toEqual([configuredProjectId(notes), null]);
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("files nothing from a repository no project is in", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, app, memory } = yield* setup;
      const other = path.join(root, "other");
      yield* fs.makeDirectory(other);
      yield* git(other, "init", "-q", "-b", "main");
      const ids = yield* matchAll(memory, [app], [other]);
      expect(ids).toEqual([null]);
      const could = yield* withResolver(memory, (resolver) =>
        Effect.gen(function* () {
          const projects = yield* resolveConfiguredProjects([{ dir: app, name: "app" }], resolver);
          return [
            yield* couldMatch(other, projects, resolver),
            yield* couldMatch(path.join(app, "web"), projects, resolver),
          ];
        }),
      );
      expect(could).toEqual([false, true]);
    }).pipe(Effect.provide(NodeContext.layer)),
  );
});
