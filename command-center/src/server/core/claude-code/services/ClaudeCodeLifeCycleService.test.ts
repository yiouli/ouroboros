import { EventEmitter } from "node:events";
import { NodeContext } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { describe, expect, vi } from "vitest";
import { testPlatformLayer } from "../../../../testing/layers/testPlatformLayer.ts";
import type { ProcessEvents, SessionProcess, UserContent } from "../../runner/claudeProcess.ts";
import { SessionRunner } from "../../runner/SessionRunner.ts";
import { SessionRunnerService } from "../../runner/SessionRunnerService.ts";
import { SessionMetaService } from "../../session/services/SessionMetaService.ts";
import { CCVAskUserQuestionService } from "./CCVAskUserQuestionService.ts";
import { ClaudeCodeLifeCycleService } from "./ClaudeCodeLifeCycleService.ts";
import { ClaudeCodePermissionService } from "./ClaudeCodePermissionService.ts";
import { ClaudeCodeService } from "./ClaudeCodeService.ts";
import { ClaudeCodeSessionProcessService } from "./ClaudeCodeSessionProcessService.ts";

const SESSION = "44444444-4444-4444-8444-444444444444";

/** A `claude -p` stand-in that reports itself started and records each user turn. */
class FakeClaude extends EventEmitter<ProcessEvents> implements SessionProcess {
  readonly pid = 4242;
  readonly written: UserContent[] = [];
  readonly args: string[];
  readonly env: NodeJS.ProcessEnv;
  constructor(args: string[], env: NodeJS.ProcessEnv) {
    super();
    this.args = args;
    this.env = env;
  }
  write(content: UserContent) {
    this.written.push(content);
    queueMicrotask(() => {
      this.emit("message", { type: "system", subtype: "init", session_id: SESSION });
      this.emit("message", { type: "assistant", session_id: SESSION });
    });
  }
  finishTurn() {
    this.emit("message", {
      type: "result",
      subtype: "success",
      session_id: SESSION,
      result: "ok",
      is_error: false,
    });
  }
  control() {}
  kill() {
    queueMicrotask(() =>
      this.emit("exit", { code: 0, signal: null, stderrTail: "", sawInit: true }),
    );
  }
}

const setup = () => {
  const spawned: FakeClaude[] = [];
  const runner = new SessionRunner({
    claudeCommand: "claude",
    pluginDir: "/plugin",
    apiUrl: () => "http://127.0.0.1:3400",
    maxRunning: 4,
    idleEndHours: 4,
    env: {},
    spawn: ({ args, env }) => {
      const process = new FakeClaude(args, env);
      spawned.push(process);
      return process;
    },
    listAgents: () => Promise.resolve([]),
    folderExists: () => true,
    cwdOf: () => "/repo",
    modeOf: () => null,
    abandonAfterMs: 20,
  });
  const decide = vi.fn(() => Effect.succeed({ allow: true }));
  // Nobody answers a question in the web app; a closed request takes the web app's copy away.
  const respondToQuestion = vi.fn(() => Effect.void);
  const layer = ClaudeCodeLifeCycleService.Live.pipe(
    Layer.provideMerge(ClaudeCodeSessionProcessService.Live),
    Layer.provide(
      Layer.mock(ClaudeCodePermissionService, {
        decide,
        cancelPendingRequests: () => Effect.void,
      }),
    ),
    Layer.provide(
      Layer.mock(ClaudeCodeService, { resolvePermissionMode: () => Effect.succeed("default") }),
    ),
    Layer.provide(
      Layer.mock(CCVAskUserQuestionService, {
        ask: () => Effect.never,
        respondToQuestion,
        cancelPendingRequests: () => Effect.void,
      }),
    ),
    Layer.provide(SessionRunnerService.layerOf(runner)),
    Layer.provide(Layer.mock(SessionMetaService, {})),
    Layer.provide(testPlatformLayer()),
    Layer.provide(NodeContext.layer),
  );
  return { runner, spawned, decide, respondToQuestion, layer };
};

const settle = Effect.promise(() => new Promise((r) => setTimeout(r, 5)));

describe("ClaudeCodeLifeCycleService on the session runner", () => {
  it.live("starts a web session as one claude -p process and follows its turn to paused", () => {
    const { spawned, layer } = setup();
    return Effect.gen(function* () {
      const lifeCycle = yield* ClaudeCodeLifeCycleService;
      const processes = yield* ClaudeCodeSessionProcessService;
      const { sessionProcess } = yield* lifeCycle.startSessionProcess({
        projectId: "p1",
        cwd: "/repo",
        sessionId: SESSION,
        resume: false,
        input: { text: "hello" },
        ccOptions: { model: "sonnet" },
      });
      yield* settle;
      expect(spawned).toHaveLength(1);
      expect(spawned[0]?.args).toEqual(
        expect.arrayContaining(["-p", "--session-id", SESSION, "--model", "sonnet"]),
      );
      expect(spawned[0]?.written).toEqual(["hello"]);
      expect((yield* processes.getSessionProcess(sessionProcess.def.sessionProcessId)).type).toBe(
        "file_created",
      );

      spawned[0]?.finishTurn();
      yield* settle;
      expect((yield* processes.getSessionProcess(sessionProcess.def.sessionProcessId)).type).toBe(
        "paused",
      );

      // A continue is the next turn of the same process.
      yield* lifeCycle.continueSessionProcess({
        sessionProcessId: sessionProcess.def.sessionProcessId,
        baseSessionId: SESSION,
        input: { text: "and then?" },
      });
      yield* settle;
      expect(spawned).toHaveLength(1);
      expect(spawned[0]?.written).toEqual(["hello", "and then?"]);
    }).pipe(Effect.provide(layer));
  });

  it.live("answers the plugin's permission request with the web app's decision", () => {
    const { runner, spawned, decide, layer } = setup();
    return Effect.gen(function* () {
      const lifeCycle = yield* ClaudeCodeLifeCycleService;
      yield* lifeCycle.startSessionProcess({
        projectId: "p1",
        cwd: "/repo",
        sessionId: SESSION,
        resume: false,
        input: { text: "deploy" },
      });
      yield* settle;
      const token = String(spawned[0]?.env["CC_SESSION_TOKEN"]);
      const requestId = runner.openRequest(token, {
        kind: "permission",
        tool: "Bash",
        input: { command: "pnpm deploy" },
      });
      expect(requestId).not.toBeNull();
      const answer = yield* Effect.promise(() => runner.poll(token, String(requestId), 1000));
      expect(answer).toEqual({ allow: true });
      expect(decide).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: SESSION, projectId: "p1", toolName: "Bash" }),
      );
    }).pipe(Effect.provide(layer));
  });

  it.live("aborting stops the process and completes the session", () => {
    const { runner, layer } = setup();
    return Effect.gen(function* () {
      const lifeCycle = yield* ClaudeCodeLifeCycleService;
      const processes = yield* ClaudeCodeSessionProcessService;
      const { sessionProcess } = yield* lifeCycle.startSessionProcess({
        projectId: "p1",
        cwd: "/repo",
        sessionId: SESSION,
        resume: false,
        input: { text: "long job" },
      });
      yield* settle;
      yield* lifeCycle.abortTask(sessionProcess.def.sessionProcessId);
      yield* settle;
      expect(runner.state(SESSION)).toBeNull();
      expect((yield* processes.getSessionProcess(sessionProcess.def.sessionProcessId)).type).toBe(
        "completed",
      );
    }).pipe(Effect.provide(layer));
  });

  it.live("closes the web app's copy of a question its hook stopped polling (GH-1149)", () => {
    const { runner, spawned, respondToQuestion, layer } = setup();
    return Effect.gen(function* () {
      const lifeCycle = yield* ClaudeCodeLifeCycleService;
      yield* lifeCycle.startSessionProcess({
        projectId: "p1",
        cwd: "/repo",
        sessionId: SESSION,
        resume: false,
        input: { text: "which browser?" },
      });
      yield* settle;
      const token = String(spawned[0]?.env["CC_SESSION_TOKEN"]);
      const requestId = runner.openRequest(token, { kind: "question", questions: [] });
      yield* Effect.promise(() => new Promise((r) => setTimeout(r, 40)));
      expect(respondToQuestion).toHaveBeenCalledWith({
        questionRequestId: requestId,
        answers: {},
        annotations: {},
      });
    }).pipe(Effect.provide(layer));
  });
});
