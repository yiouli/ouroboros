import { Command, FileSystem, Path } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { describe, expect, vi } from "vitest";
import { testPlatformLayer } from "../../../../testing/layers/testPlatformLayer.ts";
import { DrizzleService, initDbAtPath } from "../../../lib/db/DrizzleService.ts";
import { sessions } from "../../../lib/db/schema.ts";
import { RepoResolver } from "../../git/services/RepoResolver.ts";
import { configuredProjectId } from "../../project/functions/matchProject.ts";
import { RunRecordService } from "../../runner/RunRecordService.ts";
import { TranscriptStore } from "../../transcript-store/TranscriptStore.ts";
import { encodeFolder } from "../functions/folderNames.ts";
import { SyncService } from "./SyncService.ts";

// Thousands of folders and real git: these outlast the 5 s default.
vi.setConfig({ testTimeout: 60_000 });

const git = (cwd: string, ...args: string[]) =>
  Command.string(
    Command.make("git", "-c", "user.email=t@example.com", "-c", "user.name=t", ...args).pipe(
      Command.workingDirectory(cwd),
    ),
  );

const transcript = (sessionId: string, cwd: string, text: string) =>
  `${JSON.stringify({
    parentUuid: null,
    isSidechain: false,
    userType: "external",
    cwd,
    sessionId,
    version: "2.1.0",
    gitBranch: "",
    type: "user",
    message: { role: "user", content: text },
    uuid: crypto.randomUUID(),
    timestamp: "2026-10-31T00:00:00.000Z",
  })}\n`;

/** Every path the sync service asked the file system about, through a wrapping FileSystem. */
const touched: string[] = [];
const spyingFileSystem = Layer.effect(
  FileSystem.FileSystem,
  Effect.map(FileSystem.FileSystem, (inner) => {
    const spy =
      <A extends unknown[], R>(f: (path: string, ...rest: A) => R) =>
      (path: string, ...rest: A) => {
        touched.push(path);
        return f(path, ...rest);
      };
    return {
      ...inner,
      stat: spy(inner.stat),
      readDirectory: spy(inner.readDirectory),
      readFile: spy(inner.readFile),
      readFileString: spy(inner.readFileString),
      open: spy(inner.open),
      exists: spy(inner.exists),
    };
  }),
).pipe(Layer.provide(NodeContext.layer));

const buildSync = (root: string, claudeDir: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const drizzle = initDbAtPath(path.join(root, "cache.db"), path.join(root, "transcripts.db"));
    const layer = SyncService.Live.pipe(
      Layer.provide(TranscriptStore.Live),
      Layer.provide(RunRecordService.layerAt(path.join(root, "runner.db"), null)),
      Layer.provide(Layer.succeed(DrizzleService, drizzle)),
      Layer.provide(
        RepoResolver.layerAt(path.join(root, "folders.json")).pipe(
          Layer.provide(NodeContext.layer),
        ),
      ),
      Layer.provide(
        testPlatformLayer({
          claudeCodePaths: {
            globalClaudeDirectoryPath: claudeDir,
            claudeProjectsDirPath: path.join(claudeDir, "projects"),
          },
        }),
      ),
      Layer.provide(spyingFileSystem),
      Layer.provide(NodeContext.layer),
    );
    const context = yield* Layer.build(layer);
    const run = <A, E>(f: (sync: SyncService["Type"]) => Effect.Effect<A, E>) =>
      Effect.flatMap(SyncService, f).pipe(Effect.provide(context));
    return { drizzle, run };
  });

const makeRepo = (dir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* git(dir, "init", "-q", "-b", "main");
    yield* fs.writeFileString(path.join(dir, "a.txt"), "a");
    yield* git(dir, "add", "a.txt");
    yield* git(dir, "commit", "-q", "-m", "init");
  });

/** Writes a transcript where Claude Code would: under the folder named after `launch`. */
const writeAt = (claudeDir: string, launch: string, id: string, cwd: string, text = "hi") =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const folder = path.join(claudeDir, "projects", encodeFolder(launch));
    yield* fs.makeDirectory(folder, { recursive: true });
    yield* fs.writeFileString(path.join(folder, `${id}.jsonl`), transcript(id, cwd, text));
    return folder;
  });

describe("SyncService finds a project's folders by name (design §6.4)", () => {
  it.scoped(
    "keeps only the project's and its worktree's folders, and touches no other folder",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const app = path.join(root, "app");
        yield* makeRepo(app);
        const linked = path.join(root, "linked");
        yield* git(app, "worktree", "add", "-q", "-b", "feature", linked);
        const claudeDir = path.join(root, "claude");

        const appId = "11111111-1111-4111-8111-111111111111";
        const linkedId = "22222222-2222-4222-8222-222222222222";
        yield* writeAt(claudeDir, app, appId, app);
        yield* writeAt(claudeDir, linked, linkedId, linked);
        // A crowded root: 5,000 folders of sessions started outside every project.
        const noise = path.join(root, "noise");
        yield* Effect.forEach(
          Array.from({ length: 5000 }, (_, n) => n),
          (n) =>
            writeAt(
              claudeDir,
              path.join(noise, String(n)),
              `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
              path.join(noise, String(n)),
            ),
          { concurrency: 64 },
        );

        const { drizzle, run } = yield* buildSync(root, claudeDir);
        touched.length = 0;
        yield* run((sync) => sync.applySettings([{ dir: app, name: "app" }]));
        yield* run((sync) => sync.track([appId, linkedId]));

        const rows = drizzle.db.select().from(sessions).all();
        expect(rows.map((row) => row.id).sort()).toEqual([appId, linkedId]);
        expect(new Set(rows.map((row) => row.configuredProjectId))).toEqual(
          new Set([configuredProjectId(app)]),
        );
        const noiseFolders = touched.filter((p) => p.includes(encodeFolder(noise)));
        expect(noiseFolders).toEqual([]);
        expect(
          [...(yield* run((sync) => sync.matchingFolders()))].map((f) => path.basename(f)).sort(),
        ).toEqual([encodeFolder(app), encodeFolder(linked)].sort());
      }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped(
    "files each session in a folder on its own, so a sibling sharing the folder's name gets no row",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const demo = path.join(root, "demo");
        yield* fs.makeDirectory(path.join(demo, "x"), { recursive: true });
        const sibling = path.join(root, "demo-x");
        yield* fs.makeDirectory(sibling);
        const claudeDir = path.join(root, "claude");
        // `<root>/demo/x` and `<root>/demo-x` are filed under the same folder name.
        const inProject = "33333333-3333-4333-8333-333333333333";
        const outside = "44444444-4444-4444-8444-444444444444";
        yield* writeAt(claudeDir, path.join(demo, "x"), inProject, path.join(demo, "x"));
        yield* writeAt(claudeDir, sibling, outside, sibling);

        const { drizzle, run } = yield* buildSync(root, claudeDir);
        yield* run((sync) => sync.applySettings([{ dir: demo, name: "demo" }]));
        yield* run((sync) => sync.track([inProject, outside]));

        const byId = new Map(
          drizzle.db
            .select()
            .from(sessions)
            .all()
            .map((row) => [row.id, row]),
        );
        expect(byId.get(inProject)?.configuredProjectId).toBe(configuredProjectId(demo));
        expect(byId.get(outside)).toBeUndefined();
      }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped(
    "keeps a folder that appears later for a worktree no name predicts, and drops an unrelated one",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const app = path.join(root, "app");
        yield* makeRepo(app);
        const claudeDir = path.join(root, "claude");
        yield* writeAt(claudeDir, app, "11111111-1111-4111-8111-111111111111", app);

        const { run } = yield* buildSync(root, claudeDir);
        yield* run((sync) => sync.applySettings([{ dir: app, name: "app" }]));

        // A worktree created after the settings loaded, somewhere no project path predicts.
        const late = path.join(root, "elsewhere", "late-wt");
        yield* fs.makeDirectory(path.dirname(late), { recursive: true });
        yield* git(app, "worktree", "add", "-q", "-b", "late", late);
        const lateFolder = yield* writeAt(
          claudeDir,
          late,
          "55555555-5555-4555-8555-555555555555",
          late,
        );
        const unrelated = path.join(root, "unrelated");
        yield* fs.makeDirectory(unrelated);
        const unrelatedFolder = yield* writeAt(
          claudeDir,
          unrelated,
          "66666666-6666-4666-8666-666666666666",
          unrelated,
        );

        expect(yield* run((sync) => sync.folderMatches(lateFolder))).toBe(true);
        expect(yield* run((sync) => sync.folderMatches(unrelatedFolder))).toBe(false);
        expect(yield* run((sync) => sync.matchingFolders())).toContain(lateFolder);
      }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("hands over the folders it keeps before it reads any transcript in them", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const app = path.join(root, "app");
      yield* makeRepo(app);
      const claudeDir = path.join(root, "claude");
      const folder = yield* writeAt(claudeDir, app, "11111111-1111-4111-8111-111111111111", app);
      const { run } = yield* buildSync(root, claudeDir);

      const handed: { folders: readonly string[]; transcriptsRead: number }[] = [];
      touched.length = 0;
      yield* run((sync) =>
        sync.applySettings([{ dir: app, name: "app" }], () =>
          Effect.map(sync.matchingFolders(), (folders) => {
            handed.push({
              folders,
              transcriptsRead: touched.filter((p) => p.endsWith(".jsonl")).length,
            });
          }),
        ),
      );
      // The watcher starts on the folder before the first pass opens a transcript (design §6.5).
      expect(handed).toEqual([{ folders: [folder], transcriptsRead: 0 }]);
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("remembers the kept folders, so a restart can watch them before any pass", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const app = path.join(root, "app");
      yield* fs.makeDirectory(app);
      const claudeDir = path.join(root, "claude");
      const folder = yield* writeAt(claudeDir, app, "11111111-1111-4111-8111-111111111111", app);

      const first = yield* buildSync(root, claudeDir);
      yield* first.run((sync) => sync.applySettings([{ dir: app, name: "app" }]));

      // A second service on the same index, before any pass or settings load.
      const second = yield* buildSync(root, claudeDir);
      expect(yield* second.run((sync) => sync.matchingFolders())).toEqual([folder]);
    }).pipe(Effect.provide(NodeContext.layer)),
  );
});
