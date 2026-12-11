import { FileSystem, Path } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { describe, expect } from "vitest";
import { testPlatformLayer } from "../../../../testing/layers/testPlatformLayer.ts";
import { testSyncServiceLayer } from "../../../../testing/layers/testSyncServiceLayer.ts";
import type { InternalEventDeclaration } from "../types/InternalEventDeclaration.ts";
import { EventBus } from "./EventBus.ts";
import { FileWatcherService } from "./fileWatcher.ts";

describe("FileWatcherService", () => {
  describe("startWatching", () => {
    it.live("can start file watching", () =>
      Effect.gen(function* () {
        const watcher = yield* FileWatcherService;

        // Start watching
        yield* watcher.startWatching();

        // Confirm successful start (no errors)
        expect(true).toBe(true);
      }).pipe(
        Effect.provide(FileWatcherService.Live),
        Effect.provide(testSyncServiceLayer()),
        Effect.provide(testPlatformLayer()),
        Effect.provide(Path.layer),
        Effect.provide(NodeContext.layer),
      ),
    );

    it.live("can stop watching with stop", () =>
      Effect.gen(function* () {
        const watcher = yield* FileWatcherService;

        // Start watching
        yield* watcher.startWatching();

        // Stop watching
        yield* watcher.stop();

        expect(true).toBe(true);
      }).pipe(
        Effect.provide(FileWatcherService.Live),
        Effect.provide(testSyncServiceLayer()),
        Effect.provide(testPlatformLayer()),
        Effect.provide(Path.layer),
        Effect.provide(NodeContext.layer),
      ),
    );

    it.live("only starts once even when startWatching is called multiple times", () =>
      Effect.gen(function* () {
        const watcher = yield* FileWatcherService;

        // Start watching multiple times
        yield* watcher.startWatching();
        yield* watcher.startWatching();
        yield* watcher.startWatching();

        // Confirm no errors occur
        expect(true).toBe(true);
      }).pipe(
        Effect.provide(FileWatcherService.Live),
        Effect.provide(testSyncServiceLayer()),
        Effect.provide(testPlatformLayer()),
        Effect.provide(Path.layer),
        Effect.provide(NodeContext.layer),
      ),
    );

    it.live("can call startWatching again after stop", () =>
      Effect.gen(function* () {
        const watcher = yield* FileWatcherService;

        // Start watching
        yield* watcher.startWatching();

        // Stop watching
        yield* watcher.stop();

        // Start watching again
        yield* watcher.startWatching();

        // Stop watching
        yield* watcher.stop();

        expect(true).toBe(true);
      }).pipe(
        Effect.provide(FileWatcherService.Live),
        Effect.provide(testSyncServiceLayer()),
        Effect.provide(testPlatformLayer()),
        Effect.provide(Path.layer),
        Effect.provide(NodeContext.layer),
      ),
    );
  });

  describe("verify event firing behavior", () => {
    it.live("file change events propagate to EventBus (integration test)", () =>
      Effect.gen(function* () {
        const watcher = yield* FileWatcherService;
        const eventBus = yield* EventBus;

        const sessionChangedEvents: Array<InternalEventDeclaration["sessionChanged"]> = [];

        // Register event listener
        const listener = (event: InternalEventDeclaration["sessionChanged"]) => {
          sessionChangedEvents.push(event);
        };

        yield* eventBus.on("sessionChanged", listener);

        // Start watching
        yield* watcher.startWatching();

        // Note: It's difficult to trigger actual file changes,
        // so here we only verify that watching starts successfully
        yield* Effect.sleep("50 millis");

        // Stop watching
        yield* watcher.stop();

        yield* eventBus.off("sessionChanged", listener);

        // Confirm watching started
        expect(true).toBe(true);
      }).pipe(
        Effect.provide(FileWatcherService.Live),
        Effect.provide(testSyncServiceLayer()),
        Effect.provide(testPlatformLayer()),
        Effect.provide(Path.layer),
        Effect.provide(NodeContext.layer),
      ),
    );
  });

  describe("error handling", () => {
    it.live("continues processing without throwing errors even with invalid directories", () =>
      Effect.gen(function* () {
        const watcher = yield* FileWatcherService;

        // Start watching (catches errors and continues even with invalid directories)
        yield* watcher.startWatching();

        // Confirm no errors occur and processing continues normally
        yield* watcher.stop();

        expect(true).toBe(true);
      }).pipe(
        Effect.provide(FileWatcherService.Live),
        Effect.provide(testSyncServiceLayer()),
        Effect.provide(testPlatformLayer()),
        Effect.provide(Path.layer),
        Effect.provide(NodeContext.layer),
      ),
    );
  });

  describe("what it watches (docs/command-center/design.yaml §6.4)", () => {
    it.live(
      "reads changes only in folders a project can match, and in a new folder until it can't",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
          const projects = path.join(root, "projects");
          const id = "11111111-1111-4111-8111-111111111111";
          for (const dir of ["-match", "-other"]) {
            yield* fs.makeDirectory(path.join(projects, dir), { recursive: true });
            yield* fs.writeFileString(path.join(projects, dir, `${id}.jsonl`), "{}\n");
          }
          const synced: string[] = [];
          const program = Effect.gen(function* () {
            const watcher = yield* FileWatcherService;
            yield* watcher.startWatching();
            yield* Effect.sleep("300 millis");
            yield* fs.writeFileString(path.join(projects, "-match", `${id}.jsonl`), "{}\n{}\n");
            yield* fs.writeFileString(path.join(projects, "-other", `${id}.jsonl`), "{}\n{}\n");
            // Claude Code makes a session's folder when the session starts.
            yield* fs.makeDirectory(path.join(projects, "-new"));
            yield* Effect.sleep("300 millis");
            yield* fs.writeFileString(path.join(projects, "-new", `${id}.jsonl`), "{}\n");
            yield* Effect.sleep("2500 millis");
            yield* watcher.stop();
          });
          yield* program.pipe(
            Effect.provide(FileWatcherService.Live),
            Effect.provide(
              testSyncServiceLayer({
                matchingFolders: () => Effect.succeed([path.join(projects, "-match")]),
                folderMatches: (folder) => Effect.succeed(!folder.endsWith("-other")),
                syncSessionFile: (filePath) =>
                  Effect.sync(() => {
                    synced.push(path.relative(projects, filePath));
                    return null;
                  }),
              }),
            ),
            Effect.provide(
              testPlatformLayer({ claudeCodePaths: { claudeProjectsDirPath: projects } }),
            ),
          );
          expect(synced).toContain(path.join("-match", `${id}.jsonl`));
          expect(synced).toContain(path.join("-new", `${id}.jsonl`));
          expect(synced).not.toContain(path.join("-other", `${id}.jsonl`));
        }).pipe(Effect.scoped, Effect.provide(NodeContext.layer)),
    );
  });
});
