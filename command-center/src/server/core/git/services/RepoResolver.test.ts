import { Command, CommandExecutor, FileSystem, Path } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { expect, vi } from "vitest";
import { testPlatformLayer } from "../../../../testing/layers/testPlatformLayer.ts";
import { RepoResolver } from "./RepoResolver.ts";

const git = (cwd: string, ...args: string[]) =>
  Command.string(
    Command.make("git", "-c", "user.email=t@example.com", "-c", "user.name=t", ...args).pipe(
      Command.workingDirectory(cwd),
    ),
  );

/** A temp folder with a repository `main` holding one commit. */
const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const main = path.join(root, "main");
  yield* fs.makeDirectory(main);
  yield* git(main, "init", "-q", "-b", "main");
  yield* fs.writeFileString(path.join(main, "a.txt"), "a");
  yield* git(main, "add", ".");
  yield* git(main, "commit", "-q", "-m", "init");
  return { root, main, memory: path.join(root, "folders.json") };
});

const withResolver = <A, E>(
  memory: string,
  body: (r: RepoResolver["Type"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const resolver = yield* RepoResolver;
    return yield* body(resolver);
  }).pipe(Effect.provide(RepoResolver.layerAt(memory).pipe(Layer.provide(NodeContext.layer))));

describe("RepoResolver.resolve", () => {
  it.scoped("files the main checkout and a linked worktree under one common directory", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, main, memory } = yield* setup;
      const linked = path.join(root, "wt-feature");
      yield* git(main, "worktree", "add", "-q", "-b", "feature", linked);

      const [a, b] = yield* withResolver(memory, (r) =>
        Effect.all([r.resolve(path.join(main), []), r.resolve(path.join(linked), [])]),
      );
      expect(a?.commonDir).toBe(path.join(main, ".git"));
      expect(b?.commonDir).toBe(path.join(main, ".git"));
      expect(b?.mainWorktree).toBe(main);
      expect(a?.toplevel).toBe(main);
      expect(b?.toplevel).toBe(linked);
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("files two clones under two common directories", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, main, memory } = yield* setup;
      const clone = path.join(root, "clone");
      yield* git(root, "clone", "-q", main, clone);

      const [a, b] = yield* withResolver(memory, (r) =>
        Effect.all([r.resolve(main, []), r.resolve(clone, [])]),
      );
      expect(a?.commonDir).not.toBe(b?.commonDir);
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("gives a submodule its own common directory", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, main, memory } = yield* setup;
      const lib = path.join(root, "lib");
      yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(lib);
        yield* git(lib, "init", "-q", "-b", "main");
        yield* fs.writeFileString(path.join(lib, "l.txt"), "l");
        yield* git(lib, "add", ".");
        yield* git(lib, "commit", "-q", "-m", "lib");
      });
      yield* git(main, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "lib");

      const [parent, sub] = yield* withResolver(memory, (r) =>
        Effect.all([r.resolve(main, []), r.resolve(path.join(main, "lib"), [])]),
      );
      expect(sub?.commonDir).not.toBe(parent?.commonDir);
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("uses a bare repository's newest worktree as its main worktree", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, main, memory } = yield* setup;
      const bare = path.join(root, "bare.git");
      yield* git(root, "clone", "-q", "--bare", main, bare);
      const wt = path.join(root, "bare-wt");
      yield* git(bare, "worktree", "add", "-q", wt, "main");

      const id = yield* withResolver(memory, (r) => r.resolve(wt, []));
      expect(id?.commonDir).toBe(bare);
      expect(id?.mainWorktree).toBe(wt);
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("finds a deleted worktree it never saw through the repository's worktree records", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, main, memory } = yield* setup;
      const linked = path.join(root, "wt-gone");
      yield* git(main, "worktree", "add", "-q", "-b", "gone", linked);
      yield* fs.remove(linked, { recursive: true });

      const id = yield* withResolver(memory, (r) =>
        r.resolve(path.join(linked, "sub"), [path.join(main, ".git")]),
      );
      expect(id?.commonDir).toBe(path.join(main, ".git"));
      expect(id?.toplevel).toBe(linked);
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("remembers a folder across resolvers after the folder and its record are gone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, main, memory } = yield* setup;
      const linked = path.join(root, "wt-seen");
      yield* git(main, "worktree", "add", "-q", "-b", "seen", linked);

      yield* withResolver(memory, (r) => r.resolve(linked, []));
      yield* git(main, "worktree", "remove", "--force", linked);
      expect(yield* fs.exists(linked)).toBe(false);

      const id = yield* withResolver(memory, (r) => r.resolve(linked, []));
      expect(id?.commonDir).toBe(path.join(main, ".git"));
      expect(id?.toplevel).toBe(linked);
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("returns null for a folder outside any repository, and doesn't remember that", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, memory } = yield* setup;
      const plain = path.join(root, "plain");
      yield* fs.makeDirectory(plain);

      expect(yield* withResolver(memory, (r) => r.resolve(plain, []))).toBeNull();
      yield* git(plain, "init", "-q");
      expect((yield* withResolver(memory, (r) => r.resolve(plain, [])))?.commonDir).toBe(
        path.join(plain, ".git"),
      );
    }).pipe(Effect.provide(NodeContext.layer)),
  );
});

/** A resolver whose git commands are counted. */
const countingResolver = (memory: string) => {
  const calls = { git: 0 };
  const executor = Layer.effect(
    CommandExecutor.CommandExecutor,
    Effect.map(CommandExecutor.CommandExecutor, (inner) => ({
      ...inner,
      string: (command: Command.Command, encoding?: string) => {
        calls.git++;
        return inner.string(command, encoding);
      },
    })),
  ).pipe(Layer.provide(NodeContext.layer));
  const layer = RepoResolver.layerAt(memory).pipe(
    Layer.provide(executor),
    Layer.provide(NodeContext.layer),
  );
  return { calls, layer };
};

describe("RepoResolver: one git call per folder (docs/command-center/design.yaml §6.2)", () => {
  it.scoped("remembers a folder in no repository, so asking again runs no git command", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, main, memory } = yield* setup;
      const plain = path.join(root, "scratch");
      yield* fs.makeDirectory(plain);
      const { calls, layer } = countingResolver(memory);
      yield* Effect.gen(function* () {
        const r = yield* RepoResolver;
        expect(yield* r.commonDirFor(plain, [path.join(main, ".git")])).toBeNull();
        const first = calls.git;
        expect(first).toBeGreaterThan(0);
        expect(yield* r.commonDirFor(plain, [path.join(main, ".git")])).toBeNull();
        expect(calls.git).toBe(first);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped(
    "checks a shared ancestor and a repository's worktree records once for many deleted folders",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, main, memory } = yield* setup;
        const { calls, layer } = countingResolver(memory);
        yield* Effect.gen(function* () {
          const r = yield* RepoResolver;
          yield* r.commonDirFor(path.join(root, "gone-1"), [path.join(main, ".git")]);
          const afterOne = calls.git;
          for (let i = 2; i <= 20; i++)
            yield* r.commonDirFor(path.join(root, `gone-${i}`), [path.join(main, ".git")]);
          expect(calls.git).toBe(afterOne);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("asks again once a folder in no repository is replaced", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, memory } = yield* setup;
      const later = path.join(root, "later");
      yield* fs.makeDirectory(later);
      const { layer } = countingResolver(memory);
      yield* Effect.gen(function* () {
        const r = yield* RepoResolver;
        expect(yield* r.commonDirFor(later, [])).toBeNull();
        yield* fs.remove(later, { recursive: true });
        yield* fs.makeDirectory(later);
        yield* git(later, "init", "-q", "-b", "main");
        expect(yield* r.commonDirFor(later, [])).toBe(path.join(later, ".git"));
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeContext.layer)),
  );
});

describe("RepoResolver.Live: the folder memory lives in the index folder (design §6.1)", () => {
  it.scoped("copies ~/.command-center/folders.json in once, then keeps its own", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, main } = yield* setup;
      const home = path.join(root, "home");
      const legacy = path.join(home, ".command-center", "folders.json");
      const indexDir = path.join(root, "state", "index");
      yield* fs.makeDirectory(path.dirname(legacy), { recursive: true });
      yield* fs.writeFileString(legacy, "{}");

      const live = RepoResolver.Live.pipe(
        Layer.provide(
          testPlatformLayer({
            claudeCodePaths: { globalClaudeDirectoryPath: path.join(home, ".claude") },
          }),
        ),
        Layer.provide(NodeContext.layer),
      );
      yield* Effect.acquireRelease(
        Effect.sync(() => vi.stubEnv("CC_INDEX_DIR", indexDir)),
        () => Effect.sync(() => vi.unstubAllEnvs()),
      );

      yield* Effect.gen(function* () {
        const resolver = yield* RepoResolver;
        yield* resolver.resolve(main, []);
      }).pipe(Effect.provide(live));

      expect(yield* fs.exists(path.join(indexDir, "folders.json"))).toBe(true);
      expect(yield* fs.readFileString(legacy)).toBe("{}");
      const memory = yield* fs.readFileString(path.join(indexDir, "folders.json"));
      expect(memory).not.toBe("{}");

      // A later start keeps the index's own memory instead of copying the old one again.
      yield* Effect.gen(function* () {
        yield* RepoResolver;
      }).pipe(Effect.provide(live));
      expect(yield* fs.readFileString(path.join(indexDir, "folders.json"))).toBe(memory);
    }).pipe(Effect.provide(NodeContext.layer)),
  );
});
