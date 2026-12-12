import { Command, CommandExecutor, FileSystem, Path } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { expect, vi } from "vitest";
import { testPlatformLayer } from "../../../../testing/layers/testPlatformLayer.ts";
import { DrizzleService, initDbAtPath } from "../../../lib/db/DrizzleService.ts";
import { configuredProjects, projects, sessions } from "../../../lib/db/schema.ts";
import { RepoResolver } from "../../git/services/RepoResolver.ts";
import { configuredProjectId } from "../../project/functions/matchProject.ts";
import { RunRecordService } from "../../runner/RunRecordService.ts";
import { TranscriptStore } from "../../transcript-store/TranscriptStore.ts";
import { encodeFolder } from "../functions/folderNames.ts";
import { SyncService } from "./SyncService.ts";

// Real git and transcript reads: alongside the rest of the suite these outlast the 5 s default.
vi.setConfig({ testTimeout: 30_000 });

const git = (cwd: string, ...args: string[]) =>
  Command.string(
    Command.make("git", "-c", "user.email=t@example.com", "-c", "user.name=t", ...args).pipe(
      Command.workingDirectory(cwd),
    ),
  );

const transcript = (sessionId: string, cwd: string, text: string) =>
  JSON.stringify({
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
    timestamp: "2026-10-25T00:00:00.000Z",
  });

/** Counts the git commands the resolver runs. */
const gitCalls = { count: 0 };
const countingExecutor = Layer.effect(
  CommandExecutor.CommandExecutor,
  Effect.map(CommandExecutor.CommandExecutor, (inner) => ({
    ...inner,
    string: (command: Command.Command, encoding?: string) => {
      gitCalls.count++;
      return inner.string(command, encoding);
    },
  })),
).pipe(Layer.provide(NodeContext.layer));

/** A cache, transcript store and resolver under `root`, reading transcripts from `claudeDir`. */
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
          Layer.provide(countingExecutor),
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
      Layer.provide(NodeContext.layer),
    );
    // One worker for the whole test: building the layer per call would start one each time.
    const context = yield* Layer.build(layer);
    const run = <A, E>(f: (sync: SyncService["Type"]) => Effect.Effect<A, E>) =>
      Effect.flatMap(SyncService, f).pipe(Effect.provide(context));
    return { drizzle, run };
  });

/** A repository at `dir` with one commit. */
const makeRepo = (dir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* git(dir, "init", "-q", "-b", "main");
    yield* fs.writeFileString(path.join(dir, "a.txt"), "a");
    yield* git(dir, "add", ".");
    yield* git(dir, "commit", "-q", "-m", "init");
  });

describe("SyncService configured projects", () => {
  it.scoped(
    "files only the configured folders' sessions, a worktree's with its repository's project, and reads no other folder",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());

        const app = path.join(root, "app");
        yield* makeRepo(app);
        const linked = path.join(root, "app-wt");
        yield* git(app, "worktree", "add", "-q", "-b", "feature", linked);
        const notes = path.join(root, "notes");
        yield* fs.makeDirectory(notes);
        const other = path.join(root, "other");
        yield* makeRepo(other);

        const claudeDir = path.join(root, "claude");
        // Each transcript goes where Claude Code writes it: under its launch folder's name.
        const write = (id: string, cwd: string, text: string) =>
          Effect.gen(function* () {
            const dir = encodeFolder(cwd);
            yield* fs.makeDirectory(path.join(claudeDir, "projects", dir), { recursive: true });
            yield* fs.writeFileString(
              path.join(claudeDir, "projects", dir, `${id}.jsonl`),
              transcript(id, cwd, text),
            );
          });
        const ids = {
          app: "11111111-1111-4111-8111-111111111111",
          linked: "22222222-2222-4222-8222-222222222222",
          notes: "33333333-3333-4333-8333-333333333333",
          other: "44444444-4444-4444-8444-444444444444",
        };
        yield* write(ids.app, app, "fix the bug");
        yield* write(ids.linked, linked, "<command-name>/init</command-name>");
        yield* write(ids.notes, notes, "hello");
        yield* write(ids.other, other, "elsewhere");

        const { drizzle, run } = yield* buildSync(root, claudeDir);
        const changed = yield* run((sync) =>
          sync.applySettings([
            { dir: app, name: "app" },
            { dir: notes, name: "notes" },
          ]),
        );
        expect(changed).toEqual({
          gained: [configuredProjectId(app), configuredProjectId(notes)],
          lost: [],
        });
        yield* run((sync) => sync.track(Object.values(ids)));
        // The same folders again: every answer is remembered, so git isn't asked (design §6.3).
        const afterFirst = gitCalls.count;
        yield* run((sync) =>
          sync.applySettings([
            { dir: app, name: "app" },
            { dir: notes, name: "notes" },
          ]),
        );
        expect(gitCalls.count).toBe(afterFirst);

        const projectRows = drizzle.db.select().from(configuredProjects).all();
        expect(projectRows.find((row) => row.dir === app)).toMatchObject({
          commonDir: path.join(app, ".git"),
          mainWorktree: app,
        });
        expect(projectRows.find((row) => row.dir === notes)).toMatchObject({ commonDir: null });

        const byId = new Map(
          drizzle.db
            .select()
            .from(sessions)
            .all()
            .map((s) => [s.id, s]),
        );
        expect(byId.get(ids.app)).toMatchObject({ configuredProjectId: configuredProjectId(app) });
        expect(byId.get(ids.linked)).toMatchObject({
          cwd: linked,
          configuredProjectId: configuredProjectId(app),
        });
        expect(byId.get(ids.notes)).toMatchObject({
          configuredProjectId: configuredProjectId(notes),
        });
        // A repository no project is in is not read, so its session has no row (design §6.4).
        expect(byId.get(ids.other)).toBeUndefined();
      }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped(
    "applies a settings change: a project added can be tracked, a project removed leaves",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const app = path.join(root, "app");
        yield* makeRepo(app);
        const other = path.join(root, "other");
        yield* makeRepo(other);

        const claudeDir = path.join(root, "claude");
        const appId = "11111111-1111-4111-8111-111111111111";
        const otherId = "44444444-4444-4444-8444-444444444444";
        for (const [id, cwd] of [
          [appId, app],
          [otherId, other],
        ] as const) {
          const dir = encodeFolder(cwd);
          yield* fs.makeDirectory(path.join(claudeDir, "projects", dir), { recursive: true });
          yield* fs.writeFileString(
            path.join(claudeDir, "projects", dir, `${id}.jsonl`),
            transcript(id, cwd, "hi"),
          );
        }

        const { drizzle, run } = yield* buildSync(root, claudeDir);
        const projectOf = (id: string) =>
          drizzle.db
            .select()
            .from(sessions)
            .all()
            .find((s) => s.id === id)?.configuredProjectId;

        yield* run((sync) => sync.applySettings([{ dir: app, name: "app" }]));
        yield* run((sync) => sync.track([appId, otherId]));
        expect(projectOf(appId)).toBe(configuredProjectId(app));
        expect(projectOf(otherId)).toBeUndefined();

        const added = yield* run((sync) =>
          sync.applySettings([
            { dir: app, name: "app" },
            { dir: other, name: "other" },
          ]),
        );
        expect(added).toEqual({ gained: [configuredProjectId(other)], lost: [] });
        yield* run((sync) => sync.track([otherId]));
        expect(projectOf(otherId)).toBe(configuredProjectId(other));

        const removed = yield* run((sync) => sync.applySettings([{ dir: other, name: "other" }]));
        expect(removed).toEqual({ gained: [], lost: [configuredProjectId(app)] });
        // The app folder can no longer match: its rows go, and its project leaves the listing.
        expect(projectOf(appId)).toBeUndefined();
        expect(
          drizzle.db
            .select()
            .from(configuredProjects)
            .all()
            .map((row) => row.id),
        ).toEqual([configuredProjectId(other)]);
      }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("syncs one transcript file and follows it when it moves to a worktree's folder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const main = path.join(root, "app");
      yield* makeRepo(main);
      const linked = path.join(main, ".claude", "worktrees", "x");
      yield* git(main, "worktree", "add", "-q", "-b", "x", linked);
      const plain = path.join(root, "scratch");
      yield* fs.makeDirectory(plain);

      const claudeDir = path.join(root, "claude");
      const id = "44444444-4444-4444-8444-444444444444";
      const oldDir = path.join(claudeDir, "projects", encodeFolder(main));
      const newDir = path.join(claudeDir, "projects", encodeFolder(linked));
      yield* fs.makeDirectory(oldDir, { recursive: true });
      yield* fs.makeDirectory(newDir, { recursive: true });
      const oldFile = path.join(oldDir, `${id}.jsonl`);
      const newFile = path.join(newDir, `${id}.jsonl`);
      yield* fs.writeFileString(oldFile, transcript(id, main, "start"));

      const { drizzle, run } = yield* buildSync(root, claudeDir);
      yield* run((s) => s.applySettings([{ dir: main, name: "app" }]));
      const sync = (file: string) => run((s) => s.syncSessionFile(file));
      const expected = configuredProjectId(main);

      // Untracked, the file is not read; tracked, it is.
      expect(yield* sync(oldFile)).toBe(null);
      yield* run((s) => s.track([id]));
      expect(yield* sync(oldFile)).toBe(expected);

      // Entering the worktree: Claude Code writes the whole transcript under the worktree's folder.
      yield* fs.writeFileString(
        newFile,
        [transcript(id, main, "start"), transcript(id, linked, "go on")].join("\n"),
      );
      yield* fs.remove(oldFile);
      expect(yield* sync(newFile)).toBe(expected);
      expect(yield* sync(oldFile)).toBe(null);
      const rows = drizzle.db.select().from(sessions).all();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        filePath: newFile,
        cwd: linked,
        configuredProjectId: expected,
      });

      const plainId = "55555555-5555-4555-8555-555555555555";
      const plainDir = path.join(claudeDir, "projects", encodeFolder(plain));
      yield* fs.makeDirectory(plainDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(plainDir, `${plainId}.jsonl`),
        transcript(plainId, plain, "hi"),
      );
      yield* run((s) => s.track([plainId]));
      expect(drizzle.db.select().from(sessions).all()).toHaveLength(1);
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped(
    "with no project in the settings reads no transcript folder, and drops what an earlier project filed",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const app = path.join(root, "app");
        yield* makeRepo(app);
        const claudeDir = path.join(root, "claude");
        for (const [id, cwd] of [
          ["66666666-6666-4666-8666-666666666666", app],
          ["77777777-7777-4777-8777-777777777777", path.join(root, "elsewhere")],
        ] as const) {
          const dir = encodeFolder(cwd);
          yield* fs.makeDirectory(path.join(claudeDir, "projects", dir), { recursive: true });
          yield* fs.writeFileString(
            path.join(claudeDir, "projects", dir, `${id}.jsonl`),
            transcript(id, cwd, "hi"),
          );
        }
        const { drizzle, run } = yield* buildSync(root, claudeDir);

        // A machine set up but with no project yet: nothing is filed.
        yield* run((sync) => sync.applySettings([]));
        expect(drizzle.db.select().from(projects).all()).toEqual([]);
        expect(drizzle.db.select().from(sessions).all()).toEqual([]);

        yield* run((sync) => sync.applySettings([{ dir: app, name: "app" }]));
        yield* run((sync) =>
          sync.track([
            "66666666-6666-4666-8666-666666666666",
            "77777777-7777-4777-8777-777777777777",
          ]),
        );
        expect(drizzle.db.select().from(sessions).all()).toHaveLength(1);
        yield* run((sync) => sync.applySettings([]));
        expect(drizzle.db.select().from(sessions).all()).toEqual([]);
      }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped(
    "files a session that just started, before its transcript has a working folder, under its folder's project (GH-1124)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const app = path.join(root, "app");
        yield* makeRepo(app);
        const notes = path.join(root, "notes");
        yield* fs.makeDirectory(notes);

        const claudeDir = path.join(root, "claude");
        const folder = path.join(claudeDir, "projects", encodeFolder(app));
        yield* fs.makeDirectory(folder, { recursive: true });
        const earlier = "11111111-1111-4111-8111-111111111111";
        yield* fs.writeFileString(
          path.join(folder, `${earlier}.jsonl`),
          transcript(earlier, app, "an earlier session"),
        );
        // Claude Code's opening lines, which carry no working folder: the first with one comes with the prompt.
        const started = "22222222-2222-4222-8222-222222222222";
        const file = path.join(folder, `${started}.jsonl`);
        yield* fs.writeFileString(
          file,
          [
            { type: "session-owner", via: "login", sessionId: started },
            { type: "api-request-route", provider: "anthropic", sessionId: started },
            { type: "queue-operation", operation: "enqueue", sessionId: started, content: "hi" },
            { type: "queue-operation", operation: "dequeue", sessionId: started },
          ]
            .map((line) => `${JSON.stringify(line)}\n`)
            .join(""),
        );

        const { drizzle, run } = yield* buildSync(root, claudeDir);
        const projectOf = (id: string) =>
          drizzle.db
            .select()
            .from(sessions)
            .all()
            .find((s) => s.id === id)?.configuredProjectId;
        yield* run((sync) =>
          sync.applySettings([
            { dir: app, name: "app" },
            { dir: notes, name: "notes" },
          ]),
        );
        // Nothing read demo's folder yet, as after a start: the earlier session isn't tracked.
        yield* run((sync) => sync.track([started]));
        expect(projectOf(started)).toBe(configuredProjectId(app));

        // Once the transcript names its working folder, that folder decides.
        yield* fs.writeFileString(file, `${transcript(started, notes, "hi")}\n`, { flag: "a" });
        yield* run((sync) => sync.syncSessionFile(file));
        expect(projectOf(started)).toBe(configuredProjectId(notes));
      }).pipe(Effect.provide(NodeContext.layer)),
  );
});
