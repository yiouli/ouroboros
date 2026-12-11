import { it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { describe, expect } from "vitest";
import { testProjectRepositoryLayer } from "../../../../testing/layers/testProjectRepositoryLayer.ts";
import { testSessionLocatorLayer } from "../../../../testing/layers/testSessionLocatorLayer.ts";
import { SessionRunner } from "../../runner/SessionRunner.ts";
import { SessionRunnerService } from "../../runner/SessionRunnerService.ts";
import { ccOptionsSchema } from "../schema.ts";
import { ClaudeCodeLifeCycleService } from "../services/ClaudeCodeLifeCycleService.ts";
import { ClaudeCodeSessionProcessController } from "./ClaudeCodeSessionProcessController.ts";

const projectId = Buffer.from("/claude/projects/-repo").toString("base64url");
const worktreeSession = "11111111-1111-4111-8111-111111111111";

const run = (resume: boolean) =>
  Effect.gen(function* () {
    const cwds: string[] = [];
    const lifeCycle = Layer.mock(ClaudeCodeLifeCycleService, {
      startSessionProcess: (options) =>
        Effect.sync(() => {
          cwds.push(options.cwd);
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only the fields the controller reads
          return {
            sessionProcess: { def: { sessionProcessId: "sp1" } },
            sessionId: options.sessionId,
          } as never;
        }),
    });
    const layers = Layer.mergeAll(
      lifeCycle,
      Layer.succeed(SessionRunnerService, fakeRunner().runner),
      testSessionLocatorLayer(new Map([[worktreeSession, "/repo/.claude/worktrees/x"]])),
      testProjectRepositoryLayer({
        projects: [
          {
            id: projectId,
            claudeProjectPath: "/claude/projects/-repo",
            lastModifiedAt: new Date(0),
            meta: { projectName: "repo", projectPath: "/repo", sessionCount: 1 },
          },
        ],
      }),
    );
    yield* Effect.gen(function* () {
      const controller = yield* ClaudeCodeSessionProcessController;
      yield* controller.createSessionProcess({
        projectId,
        sessionId: worktreeSession,
        resume,
        input: { text: "go on" },
      });
    }).pipe(Effect.provide(ClaudeCodeSessionProcessController.Live), Effect.provide(layers));
    return cwds;
  });

describe("ClaudeCodeSessionProcessController.createSessionProcess", () => {
  it.effect("resumes a worktree session in its own worktree", () =>
    Effect.gen(function* () {
      expect(yield* run(true)).toEqual(["/repo/.claude/worktrees/x"]);
    }),
  );

  it.effect("starts a new session in the project's folder", () =>
    Effect.gen(function* () {
      expect(yield* run(false)).toEqual(["/repo"]);
    }),
  );
});

/** A runner over stand-in processes that start at once and record control requests. */
const fakeRunner = () => {
  const controls: unknown[] = [];
  const written: unknown[] = [];
  const runner = new SessionRunner({
    claudeCommand: "claude",
    pluginDir: "/plugin",
    apiUrl: () => "http://127.0.0.1:0",
    maxRunning: 4,
    idleEndHours: 4,
    env: {},
    spawn: () => {
      const handlers: Record<string, ((v: unknown) => void)[]> = {};
      const process = {
        pid: 900 + written.length,
        write: (content: unknown) => void written.push(content),
        control: (request: unknown) => void controls.push(request),
        kill: () => {},
        on: (event: string, listener: (v: never) => void) => {
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the stand-in's own listeners
          (handlers[event] ??= []).push(listener as (v: unknown) => void);
          return process;
        },
      };
      queueMicrotask(() =>
        handlers["message"]?.forEach((l) =>
          l({ type: "system", subtype: "init", permissionMode: "default" }),
        ),
      );
      return process;
    },
    listAgents: () => Promise.resolve([]),
    folderExists: () => true,
    cwdOf: () => "/repo",
    modeOf: () => null,
  });
  return { runner, controls, written };
};

const withController = <A, E>(
  runner: SessionRunner,
  body: (
    controller: Effect.Effect.Success<typeof ClaudeCodeSessionProcessController>,
  ) => Effect.Effect<A, E>,
) => {
  const lifeCycle = Layer.mock(ClaudeCodeLifeCycleService, {
    getPublicSessionProcesses: () => Effect.succeed([]),
  });
  const layers = Layer.mergeAll(
    lifeCycle,
    Layer.succeed(SessionRunnerService, runner),
    testSessionLocatorLayer(new Map()),
    testProjectRepositoryLayer({
      projects: [
        {
          id: projectId,
          claudeProjectPath: "/claude/projects/-repo",
          lastModifiedAt: new Date(0),
          meta: { projectName: "repo", projectPath: "/repo", sessionCount: 1 },
        },
      ],
      sessionProjects: new Map([[worktreeSession, projectId]]),
    }),
  );
  return Effect.gen(function* () {
    return yield* body(yield* ClaudeCodeSessionProcessController);
  }).pipe(Effect.provide(ClaudeCodeSessionProcessController.Live), Effect.provide(layers));
};

describe("the web app's list of running sessions (GH-273)", () => {
  it.effect(
    "lists a session started from Slack, and continues it through the runner with the settings it names",
    () =>
      Effect.gen(function* () {
        const { runner, controls, written } = fakeRunner();
        yield* Effect.promise(() => runner.send(worktreeSession, "from Slack", "chat"));
        const listed = yield* withController(runner, (c) => c.getSessionProcesses());
        expect(listed.response.processes).toEqual([
          {
            id: `runner:${worktreeSession}`,
            projectId,
            sessionId: worktreeSession,
            status: "running",
          },
        ]);
        yield* withController(runner, (c) =>
          c.continueSessionProcess({
            projectId,
            sessionProcessId: `runner:${worktreeSession}`,
            baseSessionId: worktreeSession,
            input: { text: "and from the web app" },
            ccOptions: { permissionMode: "auto" },
          }),
        );
        expect(written).toEqual(["from Slack", "and from the web app"]);
        expect(controls).toEqual([{ subtype: "set_permission_mode", mode: "auto" }]);
      }),
  );

  it.effect("accepts auto as a permission mode", () =>
    Effect.sync(() => {
      expect(ccOptionsSchema.safeParse({ permissionMode: "auto" }).success).toBe(true);
    }),
  );
});
