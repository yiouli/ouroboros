import { FileSystem, Path } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, Either, Layer } from "effect";
import { expect } from "vitest";
import { createInMemoryDrizzle } from "../../../../testing/layers/testDrizzleServiceLayer.ts";
import { testPlatformLayer } from "../../../../testing/layers/testPlatformLayer.ts";
import { testSyncServiceLayer } from "../../../../testing/layers/testSyncServiceLayer.ts";
import { DrizzleService } from "../../../lib/db/DrizzleService.ts";
import { projects, sessions } from "../../../lib/db/schema.ts";
import { SessionLocator } from "./SessionLocator.ts";

const SESSION = "11111111-1111-4111-8111-111111111111";
const GIT_PROJECT = "g0123456789abcdef";

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped();
  const projectsDir = path.join(root, "projects");
  const dir = path.join(projectsDir, "-repo-wt");
  yield* fs.makeDirectory(dir, { recursive: true });
  const filePath = path.join(dir, `${SESSION}.jsonl`);
  yield* fs.writeFileString(filePath, "{}\n");

  const drizzle = createInMemoryDrizzle();
  drizzle.db
    .insert(projects)
    .values({
      id: "folder",
      name: "repo",
      path: "/repo",
      dirPath: dir,
      sessionCount: 1,
      dirMtimeMs: 0,
      syncedAt: 0,
    })
    .run();
  const insertRow = (configuredProjectId: string | null) =>
    drizzle.db
      .insert(sessions)
      .values({
        id: SESSION,
        projectId: "folder",
        configuredProjectId,
        filePath,
        fileMtimeMs: 0,
        lastModifiedAt: "2026-10-25T00:00:00.000Z",
        syncedAt: 0,
        cwd: "/repo/.claude/worktrees/x",
      })
      .run();
  const layerWith = (track: (ids: readonly string[]) => Effect.Effect<void>) =>
    SessionLocator.Live.pipe(
      Layer.provide(Layer.succeed(DrizzleService, drizzle)),
      Layer.provide(testSyncServiceLayer({ track })),
      Layer.provide(testPlatformLayer({ claudeCodePaths: { claudeProjectsDirPath: projectsDir } })),
      Layer.provide(NodeContext.layer),
    );
  return { dir, filePath, insertRow, layerWith, layer: layerWith(() => Effect.void) };
});

const use = <A, E, R>(
  layer: Layer.Layer<SessionLocator, never, R>,
  f: (l: SessionLocator["Type"]) => Effect.Effect<A, E>,
) => Effect.flatMap(SessionLocator, f).pipe(Effect.provide(layer));

describe("SessionLocator", () => {
  it.scoped("takes the transcript, its folder and the working folder from the session's row", () =>
    Effect.gen(function* () {
      const { dir, filePath, insertRow, layer } = yield* setup;
      insertRow(GIT_PROJECT);
      expect(yield* use(layer, (l) => l.locate(GIT_PROJECT, SESSION))).toEqual({
        filePath,
        transcriptDir: dir,
        cwd: "/repo/.claude/worktrees/x",
      });
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("refuses a session that belongs to another git project", () =>
    Effect.gen(function* () {
      const { insertRow, layer } = yield* setup;
      insertRow(GIT_PROJECT);
      expect(
        Either.isLeft(yield* Effect.either(use(layer, (l) => l.locate("gother", SESSION)))),
      ).toBe(true);
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("tracks a session nothing tracks yet, then finds it", () =>
    Effect.gen(function* () {
      const { filePath, insertRow, layerWith } = yield* setup;
      const tracked: string[] = [];
      const layer = layerWith((ids) =>
        Effect.sync(() => {
          tracked.push(...ids);
          insertRow(GIT_PROJECT);
        }),
      );
      const found = yield* use(layer, (l) => l.locate(GIT_PROJECT, SESSION));
      expect(found.filePath).toBe(filePath);
      expect(tracked).toEqual([SESSION]);
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("rejects an unsafe session id", () =>
    Effect.gen(function* () {
      const { layer } = yield* setup;
      expect(
        Either.isLeft(
          yield* Effect.either(use(layer, (l) => l.locate(GIT_PROJECT, "../etc/passwd"))),
        ),
      ).toBe(true);
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("gives a git project's newest transcript folder", () =>
    Effect.gen(function* () {
      const { dir, insertRow, layer } = yield* setup;
      insertRow(GIT_PROJECT);
      expect(yield* use(layer, (l) => l.projectDir(GIT_PROJECT))).toBe(dir);
      expect(Either.isLeft(yield* Effect.either(use(layer, (l) => l.projectDir("gnone"))))).toBe(
        true,
      );
    }).pipe(Effect.provide(NodeContext.layer)),
  );
});
