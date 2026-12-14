import { FileSystem, Path } from "@effect/platform";
import { Context, Effect, Fiber, Layer, Ref, Stream } from "effect";
import { ApplicationContext } from "../../platform/services/ApplicationContext.ts";
import { SyncService } from "../../sync/services/SyncService.ts";
import { parseSessionFilePath } from "../functions/parseSessionFilePath.ts";
import { EventBus } from "./EventBus.ts";

/** Quiet time before a changed file syncs, and the longest a changing file waits (design §6.3). */
const DEBOUNCE_MS = 1000;
const MAX_WAIT_MS = 5000;

type FileWatcherServiceInterface = {
  readonly startWatching: () => Effect.Effect<void>;
  readonly stop: () => Effect.Effect<void>;
  /** Watches the folders the last pass found a project can match, and stops watching the rest. */
  readonly refresh: () => Effect.Effect<void>;
};

export class FileWatcherService extends Context.Tag("FileWatcherService")<
  FileWatcherService,
  FileWatcherServiceInterface
>() {
  static Live = Layer.effect(
    this,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const eventBus = yield* EventBus;
      const context = yield* ApplicationContext;
      const syncService = yield* SyncService;

      const isWatchingRef = yield* Ref.make(false);
      const watcherFiberRef = yield* Ref.make<Fiber.RuntimeFiber<void, unknown> | null>(null);
      /** One recursive watch per transcript folder that can hold a project's session. */
      const folderWatches = new Map<string, Fiber.RuntimeFiber<void, unknown>>();
      const debounceTimersRef = yield* Ref.make<Map<string, ReturnType<typeof setTimeout>>>(
        new Map(),
      );
      // When each pending key was first scheduled, so a file that keeps changing still syncs.
      const firstScheduledAt = new Map<string, number>();

      const clearDebounceTimer = (debounceKey: string) =>
        Effect.gen(function* () {
          const timers = yield* Ref.get(debounceTimersRef);
          const timer = timers.get(debounceKey);
          if (timer !== undefined) {
            clearTimeout(timer);
            timers.delete(debounceKey);
            yield* Ref.set(debounceTimersRef, timers);
          }
        });

      const scheduleDebouncedEmit = (
        debounceKey: string,
        payload:
          | { type: "agent"; folder: string; agentSessionId: string }
          | { type: "session"; filePath: string; sessionId: string },
      ) =>
        Effect.gen(function* () {
          const now = Date.now();
          const first = firstScheduledAt.get(debounceKey) ?? now;
          const pending = (yield* Ref.get(debounceTimersRef)).has(debounceKey);
          // A session writing every second would otherwise never be quiet long enough to sync.
          if (pending && now - first >= MAX_WAIT_MS - DEBOUNCE_MS) return;
          firstScheduledAt.set(debounceKey, first);
          yield* clearDebounceTimer(debounceKey);

          const timers = yield* Ref.get(debounceTimersRef);
          const timer = setTimeout(() => {
            firstScheduledAt.delete(debounceKey);
            // Events name the configured project; changes to sessions in no project emit nothing.
            if (payload.type === "agent") {
              Effect.runFork(
                syncService.projectOfFolder(payload.folder).pipe(
                  Effect.flatMap((projectId) =>
                    projectId === null
                      ? Effect.void
                      : eventBus.emit("agentSessionChanged", {
                          projectId,
                          agentSessionId: payload.agentSessionId,
                        }),
                  ),
                ),
              );
            } else {
              Effect.runFork(
                syncService.syncSessionFile(payload.filePath).pipe(
                  Effect.catchAll(() => Effect.succeed(null)),
                  Effect.flatMap((projectId) =>
                    projectId === null
                      ? // A new folder watched until its first transcript showed where it was launched.
                        syncService
                          .folderMatches(path.dirname(payload.filePath))
                          .pipe(
                            Effect.flatMap((matches) =>
                              matches ? Effect.void : unwatchFolder(path.dirname(payload.filePath)),
                            ),
                          )
                      : Effect.all([
                          eventBus.emit("sessionChanged", {
                            projectId,
                            sessionId: payload.sessionId,
                          }),
                          eventBus.emit("sessionListChanged", { projectId }),
                        ]),
                  ),
                ),
              );
            }

            void Effect.runPromise(clearDebounceTimer(debounceKey));
          }, DEBOUNCE_MS);

          timers.set(debounceKey, timer);
          yield* Ref.set(debounceTimersRef, timers);
        });

      const handleWatchEvent = (claudeProjectsDirPath: string, changedPath: string) =>
        Effect.gen(function* () {
          const relativePath = changedPath.startsWith(claudeProjectsDirPath)
            ? path.relative(claudeProjectsDirPath, changedPath)
            : changedPath;
          const parsed = parseSessionFilePath(relativePath);
          if (parsed === null) {
            return;
          }

          const fullPath = path.isAbsolute(changedPath)
            ? changedPath
            : path.join(claudeProjectsDirPath, changedPath);
          if (parsed.type === "agent") {
            const folder = path.join(claudeProjectsDirPath, relativePath.split(path.sep)[0] ?? "");
            yield* scheduleDebouncedEmit(`${fullPath}#agent`, {
              type: "agent",
              folder,
              agentSessionId: parsed.agentSessionId,
            });
            return;
          }

          yield* scheduleDebouncedEmit(fullPath, {
            type: "session",
            filePath: fullPath,
            sessionId: parsed.sessionId,
          });
        });

      /** A watch's failure is logged, never silent: a dead watch means sessions stop updating. */
      const logged = (what: string) =>
        Effect.catchAllCause((cause: unknown) =>
          Effect.logError(`[FileWatcher] watching ${what} failed: ${String(cause)}`),
        );

      const watchFolder = (claudeProjectsDirPath: string, folder: string) =>
        Effect.gen(function* () {
          if (folderWatches.has(folder)) return;
          const fiber = yield* fs.watch(folder, { recursive: true }).pipe(
            Stream.runForEach((event) =>
              handleWatchEvent(
                claudeProjectsDirPath,
                path.isAbsolute(event.path) ? event.path : path.join(folder, event.path),
              ),
            ),
            logged(folder),
            Effect.forkDaemon,
          );
          folderWatches.set(folder, fiber);
        });

      const unwatchFolder = (folder: string) =>
        Effect.gen(function* () {
          const fiber = folderWatches.get(folder);
          if (fiber === undefined) return;
          folderWatches.delete(folder);
          yield* Fiber.interrupt(fiber);
        });

      const refresh = (): Effect.Effect<void> =>
        Effect.gen(function* () {
          if (!(yield* Ref.get(isWatchingRef))) return;
          const { claudeProjectsDirPath } = yield* context.claudeCodePaths;
          const wanted = new Set(yield* syncService.matchingFolders());
          for (const folder of Array.from(folderWatches.keys())) {
            if (!wanted.has(folder)) yield* unwatchFolder(folder);
          }
          for (const folder of wanted) yield* watchFolder(claudeProjectsDirPath, folder);
        });

      /** A folder that appears is watched until its first transcript shows no project can match it. */
      const folderAppeared = (claudeProjectsDirPath: string, folder: string) =>
        Effect.gen(function* () {
          const stat = yield* fs.stat(folder).pipe(Effect.catchAll(() => Effect.succeed(null)));
          if (stat?.type !== "Directory" || folderWatches.has(folder)) return;
          if (!(yield* syncService.folderMatches(folder))) return;
          yield* watchFolder(claudeProjectsDirPath, folder);
          // Transcripts written before the watch began are read now.
          const names = yield* fs
            .readDirectory(folder)
            .pipe(Effect.catchAll(() => Effect.succeed([] as string[])));
          for (const name of names)
            yield* handleWatchEvent(claudeProjectsDirPath, path.join(folder, name));
        });

      const startWatching = (): Effect.Effect<void> =>
        Effect.gen(function* () {
          const isWatching = yield* Ref.get(isWatchingRef);
          if (isWatching) {
            return;
          }

          const claudeCodePaths = yield* context.claudeCodePaths;
          const claudeProjectsDirPath = claudeCodePaths.claudeProjectsDirPath;

          yield* Effect.logInfo(`Starting file watcher on: ${claudeProjectsDirPath}`);

          // Not recursive: a machine can hold tens of thousands of transcript folders, more than the
          // system's watch limit, and only those a project can match need watching (design §6.4).
          const watcherFiber = yield* fs.watch(claudeProjectsDirPath).pipe(
            Stream.runForEach((event) =>
              folderAppeared(
                claudeProjectsDirPath,
                path.isAbsolute(event.path)
                  ? event.path
                  : path.join(claudeProjectsDirPath, event.path),
              ),
            ),
            logged(claudeProjectsDirPath),
            Effect.forkDaemon,
          );

          yield* Ref.set(watcherFiberRef, watcherFiber);
          yield* Ref.set(isWatchingRef, true);
          yield* refresh();
          yield* Effect.logInfo("File watcher initialization completed");
        }).pipe(
          Effect.catchAll((error) => {
            Effect.runFork(Effect.logError(`Failed to start file watching: ${String(error)}`));
            return Effect.void;
          }),
        );

      const stop = (): Effect.Effect<void> =>
        Effect.gen(function* () {
          const timers = yield* Ref.get(debounceTimersRef);
          for (const timer of timers.values()) {
            clearTimeout(timer);
          }
          yield* Ref.set(debounceTimersRef, new Map());

          const watcherFiber = yield* Ref.get(watcherFiberRef);
          if (watcherFiber !== null) {
            yield* Fiber.interrupt(watcherFiber);
            yield* Ref.set(watcherFiberRef, null);
          }
          for (const folder of Array.from(folderWatches.keys())) yield* unwatchFolder(folder);

          yield* Ref.set(isWatchingRef, false);
        });

      return {
        startWatching,
        stop,
        refresh,
      } satisfies FileWatcherServiceInterface;
    }),
  );
}
