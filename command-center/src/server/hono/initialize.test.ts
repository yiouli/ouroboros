import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeFileSystem } from "@effect/platform-node";
import { describe, it } from "@effect/vitest";
import { Effect, Layer, Logger, Ref } from "effect";
import { expect } from "vitest";
import { testPlatformLayer } from "../../testing/layers/testPlatformLayer.ts";
import { testProjectRepositoryLayer } from "../../testing/layers/testProjectRepositoryLayer.ts";
import { testSessionMetaServiceLayer } from "../../testing/layers/testSessionMetaServiceLayer.ts";
import { testSessionRepositoryLayer } from "../../testing/layers/testSessionRepositoryLayer.ts";
import { testSyncServiceLayer } from "../../testing/layers/testSyncServiceLayer.ts";
import { ChatBridge } from "../core/chat/ChatBridge.ts";
import { ClaudeCodeLifeCycleService } from "../core/claude-code/services/ClaudeCodeLifeCycleService.ts";
import { EventBus } from "../core/events/services/EventBus.ts";
import { FileWatcherService } from "../core/events/services/fileWatcher.ts";
import type { InternalEventDeclaration } from "../core/events/types/InternalEventDeclaration.ts";
import { ProjectRepository } from "../core/project/infrastructure/ProjectRepository.ts";
import { DEFAULT_SESSIONS, SettingsFile } from "../core/project/services/SettingsFile.ts";
import { RateLimitAutoScheduleService } from "../core/rate-limit/services/RateLimitAutoScheduleService.ts";
import type { ProcessEvents, SessionProcess } from "../core/runner/claudeProcess.ts";
import { RunRecordService } from "../core/runner/RunRecordService.ts";
import { SessionRunner } from "../core/runner/SessionRunner.ts";
import { SessionRunnerService } from "../core/runner/SessionRunnerService.ts";
import { SchedulerConfigBaseDir } from "../core/scheduler/config.ts";
import { SchedulerService } from "../core/scheduler/domain/Scheduler.ts";
import { createMockSessionMeta } from "../core/session/testing/createMockSessionMeta.ts";
import { SyncService } from "../core/sync/services/SyncService.ts";
import { InitializeService } from "./initialize.ts";

/** What start-up did, in order: tracking, the watcher's start and refreshes, and taking the settings. */
const order: string[] = [];

const fileWatcherWithEventBus = Layer.effect(
  FileWatcherService,
  Effect.map(FileWatcherService, (inner) => ({
    ...inner,
    startWatching: () =>
      Effect.sync(() => order.push("watch")).pipe(Effect.zipRight(inner.startWatching())),
    refresh: () => Effect.sync(() => order.push("refresh")).pipe(Effect.zipRight(inner.refresh())),
  })),
).pipe(
  Layer.provideMerge(FileWatcherService.Live),
  Layer.provideMerge(EventBus.Live),
  Layer.provide(testSyncServiceLayer()),
);

// Mock RateLimitAutoScheduleService for testing
const mockRateLimitAutoScheduleService = Layer.succeed(RateLimitAutoScheduleService, {
  start: () => Effect.void,
  stop: () => Effect.void,
});

/** Whether the chat side was started. */
const chatState = { started: false, settingsChanged: false };

// Mock SyncService for testing
/** Whether taking the settings started, and whether it should block forever, as a slow one would. */
const settingsState = { started: false, block: false };
const mockSyncService = Layer.succeed(SyncService, {
  // Taking the settings finds the folders and hands them over to be watched; it reads nothing.
  applySettings: (_entries, beforeRead) =>
    (beforeRead?.() ?? Effect.void).pipe(
      Effect.zipRight(
        Effect.sync(() => {
          settingsState.started = true;
          order.push("settings");
        }),
      ),
      Effect.zipRight(Effect.suspend(() => (settingsState.block ? Effect.never : Effect.void))),
      Effect.as({ gained: [], lost: [] }),
    ),
  track: () => Effect.sync(() => order.push("track")),
  untrackAllBut: () => Effect.sync(() => order.push("untrack")),
  projectOfCwd: () => Effect.succeed(null),
  matchingFolders: () => Effect.succeed([]),
  folderMatches: () => Effect.succeed(false),
  syncSessionFile: () => Effect.succeed(null),
  projectOfFolder: () => Effect.succeed(null),
});

const mockSettingsFile = Layer.succeed(SettingsFile, {
  load: () => Effect.succeed([]),
  loadValid: () => Effect.succeed([]),
  sessions: () => Effect.succeed(DEFAULT_SESSIONS),
  watch: () => Effect.succeed(() => {}),
});

// Mock SchedulerService for testing
const mockSchedulerService = Layer.succeed(SchedulerService, {
  startScheduler: Effect.void,
  stopScheduler: Effect.void,
  getJobs: () => Effect.succeed([]),
  addJob: () => Effect.die("Not implemented in tests"),
  updateJob: () => Effect.die("Not implemented in tests"),
  deleteJob: () => Effect.die("Not implemented in tests"),
});

// Mock ClaudeCodeLifeCycleService for testing
const mockLifeCycleService = Layer.succeed(ClaudeCodeLifeCycleService, {
  startSessionProcess: () => Effect.die("Not implemented in tests"),
  continueSessionProcess: () => Effect.die("Not implemented in tests"),
  abortTask: () => Effect.die("Not implemented in tests"),
  abortAllTasks: () => Effect.die("Not implemented in tests"),
  getPublicSessionProcesses: () => Effect.succeed([]),
});

/** A claude -p stand-in that starts at once, and ends when killed or told to crash. */
class FakeClaude extends EventEmitter<ProcessEvents> implements SessionProcess {
  static nextPid = 5000;
  readonly pid = FakeClaude.nextPid++;
  killed = false;
  constructor() {
    super();
    queueMicrotask(() => this.emit("message", { type: "system", subtype: "init" }));
  }
  write() {}
  control() {}
  kill() {
    this.killed = true;
    queueMicrotask(() => this.crash(null));
  }
  crash(signal: string | null) {
    this.emit("exit", { code: null, signal, stderrTail: "boom", sawInit: true });
  }
}
const spawned: FakeClaude[] = [];
const runner = new SessionRunner({
  claudeCommand: "claude",
  pluginDir: "/plugin",
  apiUrl: () => "http://127.0.0.1:0",
  maxRunning: 4,
  idleEndHours: 4,
  env: {},
  spawn: () => {
    const process = new FakeClaude();
    spawned.push(process);
    return process;
  },
  listAgents: () => Promise.resolve([]),
  folderExists: () => true,
  cwdOf: () => "/work/app",
  modeOf: () => null,
});
/** What the service logged, one line per call. */
const logged: string[] = [];
const recordingLogger = Logger.replace(
  Logger.defaultLogger,
  Logger.make(({ message }) => {
    logged.push(Array.isArray(message) ? message.join(" ") : String(message));
  }),
);

const mockSchedulerConfigBaseDir = Layer.succeed(SchedulerConfigBaseDir, "/tmp/test-scheduler");

const schedulerDependencies = Layer.mergeAll(
  NodeFileSystem.layer,
  mockSchedulerService,
  mockLifeCycleService,
  mockSchedulerConfigBaseDir,
);

const allDependencies = Layer.mergeAll(
  fileWatcherWithEventBus,
  mockRateLimitAutoScheduleService,
  mockSyncService,
  mockSettingsFile,
  testSessionMetaServiceLayer({
    meta: createMockSessionMeta({
      messageCount: 0,
      firstUserMessage: null,
    }),
  }),
  testPlatformLayer(),
  SessionRunnerService.layerOf(runner),
  RunRecordService.layerAt(join(mkdtempSync(join(tmpdir(), "cc-init-")), "runner.db"), null),
  // No Slack: the chat side logs why and serves without it.
  Layer.succeed(ChatBridge, {
    start: () =>
      Effect.sync(() => {
        chatState.started = true;
      }),
    stop: () => Effect.void,
    settingsChanged: () =>
      Effect.sync(() => {
        chatState.settingsChanged = true;
      }),
    adminStateDir: () => null,
    agentTools: () => null,
    projectOverview: () => null,
    status: () => ({ connected: false }),
  }),
).pipe(Layer.provideMerge(schedulerDependencies));

const sharedTestLayer = Layer.provide(InitializeService.Live, allDependencies).pipe(
  Layer.merge(allDependencies),
);

describe("InitializeService", () => {
  describe("basic initialization process", () => {
    it.live("service initialization succeeds", () =>
      Effect.gen(function* () {
        const initialize = yield* InitializeService;
        const result = yield* initialize.startInitialization();

        expect(result).toBeUndefined();
      }).pipe(
        Effect.provide(sharedTestLayer),
        Effect.provide(
          testProjectRepositoryLayer({
            projects: [
              {
                id: "project-1",
                claudeProjectPath: "/path/to/project-1",
                lastModifiedAt: new Date(),
                meta: {
                  projectName: "Project 1",
                  projectPath: "/path/to/project-1",
                  sessionCount: 2,
                },
              },
            ],
          }),
        ),
        Effect.provide(testSessionRepositoryLayer()),
        Effect.provide(testPlatformLayer()),
      ),
    );

    it.live("file watcher is started", () =>
      Effect.gen(function* () {
        const initialize = yield* InitializeService;

        yield* initialize.startInitialization();

        // Verify file watcher is started
        // (In actual implementation, verify that startWatching is called)
        return "file watcher started";
      }).pipe(
        Effect.provide(sharedTestLayer),
        Effect.provide(testProjectRepositoryLayer()),
        Effect.provide(testSessionRepositoryLayer()),
        Effect.provide(testPlatformLayer()),
      ),
    );
  });

  describe("event processing", () => {
    it.live("receives sessionChanged event", () =>
      Effect.gen(function* () {
        const initialize = yield* InitializeService;
        const eventBus = yield* EventBus;
        const eventsRef = yield* Ref.make<Array<InternalEventDeclaration["sessionChanged"]>>([]);

        // Set up listener for sessionChanged event
        yield* eventBus.on("sessionChanged", (event) => {
          Effect.runSync(Ref.update(eventsRef, (events) => [...events, event]));
        });

        yield* initialize.startInitialization();

        // Emit event
        yield* eventBus.emit("sessionChanged", {
          projectId: "project-1",
          sessionId: "session-1",
        });

        // Wait a bit for event to be processed
        yield* Effect.sleep("50 millis");

        const result = yield* Ref.get(eventsRef);
        expect(result).toHaveLength(1);
        expect(result[0]).toEqual({
          projectId: "project-1",
          sessionId: "session-1",
        });
      }).pipe(
        Effect.provide(sharedTestLayer),
        Effect.provide(testProjectRepositoryLayer()),
        Effect.provide(testSessionRepositoryLayer()),
        Effect.provide(testPlatformLayer()),
      ),
    );

    it.live("heartbeat event is emitted periodically", () =>
      Effect.gen(function* () {
        const initialize = yield* InitializeService;
        const eventBus = yield* EventBus;
        const heartbeatCountRef = yield* Ref.make(0);

        // Set up listener for heartbeat event
        yield* eventBus.on("heartbeat", () =>
          Effect.runSync(Ref.update(heartbeatCountRef, (count) => count + 1)),
        );

        yield* initialize.startInitialization();

        // Wait a bit to verify heartbeat is emitted
        // (In actual tests, should use mock to shorten time)
        yield* Effect.sleep("100 millis");

        const result = yield* Ref.get(heartbeatCountRef);
        // heartbeat is emitted immediately once first, then every 10 seconds
        // At 100ms, only the first one is emitted
        expect(result).toBeGreaterThanOrEqual(1);
      }).pipe(
        Effect.provide(sharedTestLayer),
        Effect.provide(testProjectRepositoryLayer()),
        Effect.provide(testSessionRepositoryLayer()),
        Effect.provide(testPlatformLayer()),
      ),
    );
  });

  describe("serving at once (docs/command-center/design.yaml §6.3)", () => {
    it.live("returns before the settings are taken, so the server can listen at once", () =>
      Effect.gen(function* () {
        settingsState.started = false;
        settingsState.block = true;
        chatState.started = false;
        chatState.settingsChanged = false;
        const initialize = yield* InitializeService;
        yield* initialize.startInitialization().pipe(Effect.timeout("5 seconds"));
        yield* Effect.sleep("50 millis");
        expect(settingsState.started).toBe(true);
        expect(chatState.started).toBe(true);
        expect(chatState.settingsChanged).toBe(true);
        yield* initialize.stopCleanup();
        settingsState.block = false;
      }).pipe(
        Effect.provide(sharedTestLayer),
        Effect.provide(testProjectRepositoryLayer()),
        Effect.provide(testSessionRepositoryLayer()),
        Effect.provide(testPlatformLayer()),
      ),
    );
  });

  describe("start order (GH-1143)", () => {
    it.live(
      "keeps only the runner's sessions, watches the folders, then tracks the runner's sessions",
      () =>
        Effect.gen(function* () {
          order.length = 0;
          const initialize = yield* InitializeService;
          yield* initialize.startInitialization().pipe(Effect.timeout("5 seconds"));
          yield* Effect.sleep("50 millis");
          expect(order.slice(0, 5)).toEqual(["untrack", "watch", "refresh", "settings", "track"]);
          yield* initialize.stopCleanup();
        }).pipe(
          Effect.provide(sharedTestLayer),
          Effect.provide(testProjectRepositoryLayer()),
          Effect.provide(testSessionRepositoryLayer()),
          Effect.provide(testPlatformLayer()),
        ),
    );
  });

  describe("cache initialization", () => {
    it.live("doesn't throw error even if cache initialization fails", () => {
      const mockProjectRepositoryLayer = Layer.mock(ProjectRepository, {
        getProjects: () => Effect.die(new Error("Failed to get projects")),
        getProject: () => Effect.fail(new Error("Not implemented in mock")),
      });

      return Effect.gen(function* () {
        const initialize = yield* InitializeService;
        const result = yield* initialize.startInitialization();
        expect(result).toBeUndefined();
      }).pipe(
        Effect.provide(sharedTestLayer),
        Effect.provide(mockProjectRepositoryLayer),
        Effect.provide(testSessionRepositoryLayer()),
        Effect.provide(testPlatformLayer()),
      );
    });
  });

  describe("cleanup", () => {
    it.live("resources are cleaned up with stopCleanup", () =>
      Effect.gen(function* () {
        const initialize = yield* InitializeService;
        yield* initialize.startInitialization();
        yield* initialize.stopCleanup();
      }).pipe(
        Effect.provide(sharedTestLayer),
        Effect.provide(testProjectRepositoryLayer()),
        Effect.provide(testSessionRepositoryLayer()),
        Effect.provide(testPlatformLayer()),
      ),
    );
  });

  describe("the session runner over the service's life (GH-273)", () => {
    it.live("logs each session process the runner didn't end, and ends the rest at shutdown", () =>
      Effect.gen(function* () {
        const initialize = yield* InitializeService;
        yield* initialize.startInitialization();
        const S1 = "11111111-1111-4111-8111-111111111111";
        yield* Effect.promise(() => runner.send(S1, "hi", "chat"));
        spawned.at(-1)?.crash("SIGKILL");
        expect(logged.filter((line) => line.includes("process ended"))).toEqual([
          expect.stringContaining("reason crashed, in turn true, code null, signal SIGKILL"),
        ]);
        yield* Effect.promise(() => runner.send(S1, "again", "chat"));
        yield* initialize.stopCleanup();
        expect(spawned.at(-1)?.killed).toBe(true);
      }).pipe(
        Effect.provide(sharedTestLayer),
        Effect.provide(testProjectRepositoryLayer()),
        Effect.provide(testSessionRepositoryLayer()),
        Effect.provide(testPlatformLayer()),
        Effect.provide(recordingLogger),
      ),
    );
  });
});
