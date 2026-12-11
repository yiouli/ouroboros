import { FileSystem, Path } from "@effect/platform";
import { Context, Effect, Fiber, Layer, Runtime, Schedule } from "effect";
import { ChatBridge } from "../core/chat/ChatBridge.ts";
import { ClaudeCodeLifeCycleService } from "../core/claude-code/services/ClaudeCodeLifeCycleService.ts";
import { EventBus } from "../core/events/services/EventBus.ts";
import { FileWatcherService } from "../core/events/services/fileWatcher.ts";
import { startEventLoopMonitor } from "../core/platform/functions/eventLoopMonitor.ts";
import { ProjectRepository } from "../core/project/infrastructure/ProjectRepository.ts";
import { type ProjectSetting, SettingsFile } from "../core/project/services/SettingsFile.ts";
import { RateLimitAutoScheduleService } from "../core/rate-limit/services/RateLimitAutoScheduleService.ts";
import { RunRecordService } from "../core/runner/RunRecordService.ts";
import { SessionRunnerService } from "../core/runner/SessionRunnerService.ts";
import { SchedulerConfigBaseDir } from "../core/scheduler/config.ts";
import { SchedulerService } from "../core/scheduler/domain/Scheduler.ts";
import { SyncService } from "../core/sync/services/SyncService.ts";

type InitializeServiceInterface = {
  readonly startInitialization: () => Effect.Effect<void>;
  readonly stopCleanup: () => Effect.Effect<void>;
  /** Applies the settings file now, without waiting for its watcher (project setup, design §7.1). */
  readonly reloadSettings: () => Effect.Effect<void>;
};

export class InitializeService extends Context.Tag("InitializeService")<
  InitializeService,
  InitializeServiceInterface
>() {
  static Live = Layer.effect(
    this,
    Effect.gen(function* () {
      const eventBus = yield* EventBus;
      const fileWatcher = yield* FileWatcherService;
      const rateLimitAutoScheduleService = yield* RateLimitAutoScheduleService;
      const schedulerService = yield* SchedulerService;
      const syncService = yield* SyncService;
      const chatBridge = yield* ChatBridge;
      const settingsFile = yield* SettingsFile;
      const runner = yield* SessionRunnerService;
      const runRecord = yield* RunRecordService;

      // Capture dependencies for startScheduler (which requires runtime services)
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const schedulerConfigBaseDir = yield* SchedulerConfigBaseDir;
      const lifeCycleService = yield* ClaudeCodeLifeCycleService;
      const projectRepository = yield* ProjectRepository;
      const schedulerRuntimeLayer = Layer.mergeAll(
        Layer.succeed(FileSystem.FileSystem, fs),
        Layer.succeed(Path.Path, pathService),
        Layer.succeed(SchedulerConfigBaseDir, schedulerConfigBaseDir),
        Layer.succeed(ClaudeCodeLifeCycleService, lifeCycleService),
        Layer.succeed(ProjectRepository, projectRepository),
      );

      let indexFiber: Fiber.RuntimeFiber<void> | undefined;
      let stopEventLoopMonitor: (() => void) | undefined;
      let stopSettingsWatch: (() => void) | undefined;
      let stopExitLog: (() => void) | undefined;
      let stopRunTracking: (() => void) | undefined;

      // One settings change at a time, so a quick second save can't interleave with the first.
      const settingsLock = yield* Effect.makeSemaphore(1);

      /** Files every tracked session under the saved projects and tells each page whose list changed. */
      const applySettings = (projects: ProjectSetting[]) =>
        settingsLock.withPermits(1)(
          Effect.gen(function* () {
            yield* chatBridge.settingsChanged(projects);
            // The folders a project can match may have changed: watch those, and only those.
            const { gained, lost } = yield* syncService.applySettings(projects, () =>
              fileWatcher.refresh(),
            );
            const current = yield* projectRepository.getProjects().pipe(
              Effect.map(({ projects }) => projects.map((project) => project.id)),
              Effect.catchAll(() => Effect.succeed([] as string[])),
            );
            for (const projectId of new Set([...gained, ...lost, ...current])) {
              yield* eventBus.emit("sessionListChanged", { projectId });
            }
          }).pipe(
            Effect.catchAll((e) =>
              Effect.logError(`[InitializeService] applying settings failed: ${String(e)}`),
            ),
          ),
        );

      const startInitialization = (): Effect.Effect<void> => {
        return Effect.gen(function* () {
          stopEventLoopMonitor ??= startEventLoopMonitor();
          // Every end the runner didn't plan is logged with what it knows (design §13.2).
          const runtime = yield* Effect.runtime<never>();
          // A session the runner records is tracked: the supervisor and the web app read its facts.
          stopRunTracking ??= runRecord.onAdd((sessionId) => {
            Runtime.runFork(runtime)(syncService.track([sessionId]));
          });
          stopExitLog ??= runner.subscribe((event) => {
            if (event.type !== "exited" || event.reason === "closed") return;
            Runtime.runFork(runtime)(
              Effect.logWarning(
                `[SessionRunner] session ${event.sessionId} process ended: reason ${event.reason}, in turn ${event.inTurn}, code ${event.code}, signal ${event.signal}${event.stderrTail === "" ? "" : `, error output: ${event.stderrTail}`}`,
              ),
            );
          });

          // The server listens first; the relay, the file watcher and the settings run on one
          // daemon fiber behind it. No transcript is read until a session is tracked (GH-1143).
          indexFiber = yield* Effect.forkDaemon(
            Effect.gen(function* () {
              const run = runRecord.entries().map((entry) => entry.sessionId);
              // Only the runner's sessions stay tracked; the supervisor tracks the rest it needs.
              yield* syncService.untrackAllBut(run);
              yield* chatBridge.start();
              yield* fileWatcher.startWatching();
              yield* applySettings(yield* settingsFile.load());
              yield* syncService.track(run);
              // A manual save applies live: tracked sessions are filed again.
              stopSettingsWatch = yield* settingsFile.watch((projects) => {
                Effect.runFork(
                  Effect.gen(function* () {
                    yield* Effect.logInfo("[InitializeService] settings changed");
                    yield* applySettings(projects);
                  }),
                );
              });
            }),
          );

          // Start all enabled scheduled jobs
          yield* schedulerService.startScheduler.pipe(
            Effect.provide(schedulerRuntimeLayer),
            Effect.catchAll((error) => {
              Effect.runFork(
                Effect.logError(`[InitializeService] startScheduler failed: ${String(error)}`),
              );
              return Effect.void;
            }),
          );

          // Rate limit auto-schedule service を開始
          yield* rateLimitAutoScheduleService.start();

          // ハートビートを定期的に送信
          const daemon = Effect.repeat(
            eventBus.emit("heartbeat", {}),
            Schedule.fixed("10 seconds"),
          );

          yield* Effect.logInfo("start heartbeat");
          yield* Effect.forkDaemon(daemon);
          yield* Effect.logInfo("after starting heartbeat fork");

          // The file watcher syncs a transcript once before it emits, so neither change event
          // needs another sync here (design §6.3).
        }).pipe(Effect.withSpan("start-initialization"));
      };

      const stopCleanup = (): Effect.Effect<void> =>
        Effect.gen(function* () {
          yield* schedulerService.stopScheduler.pipe(
            Effect.catchAll((error) => {
              Effect.runFork(
                Effect.logError(`[InitializeService] stopScheduler failed: ${String(error)}`),
              );
              return Effect.void;
            }),
          );
          yield* rateLimitAutoScheduleService.stop();
          stopSettingsWatch?.();
          stopSettingsWatch = undefined;
          if (indexFiber !== undefined) yield* Fiber.interrupt(indexFiber);
          indexFiber = undefined;
          yield* fileWatcher.stop();
          yield* chatBridge.stop();
          // Each session process ends with the service; the next start reports the turns it cut off.
          runner.stopAll();
          stopExitLog?.();
          stopExitLog = undefined;
          stopRunTracking?.();
          stopRunTracking = undefined;
          stopEventLoopMonitor?.();
          stopEventLoopMonitor = undefined;
        });

      const reloadSettings = (): Effect.Effect<void> =>
        Effect.gen(function* () {
          const projects = yield* settingsFile.loadValid();
          if (projects === null) return;
          yield* applySettings(projects);
        });

      return {
        startInitialization,
        stopCleanup,
        reloadSettings,
      } satisfies InitializeServiceInterface;
    }),
  );
}
