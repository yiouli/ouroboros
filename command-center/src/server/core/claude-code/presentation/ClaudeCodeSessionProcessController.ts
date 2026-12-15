import { Context, Effect, Layer } from "effect";
import type { PublicSessionProcess } from "../../../../types/session-process.ts";
import type { ControllerResponse } from "../../../lib/effect/toEffectResponse.ts";
import type { InferEffect } from "../../../lib/effect/types.ts";
import { ProjectRepository } from "../../project/infrastructure/ProjectRepository.ts";
import { SessionRunnerService } from "../../runner/SessionRunnerService.ts";
import { SessionLocator } from "../../session/services/SessionLocator.ts";
import { toUserContent, type UserMessageInput } from "../functions/userMessage.ts";
import type * as CCTurn from "../models/ClaudeCodeTurn.ts";
import { ClaudeCodeLifeCycleService } from "../services/ClaudeCodeLifeCycleService.ts";

/** A session the runner runs with no web app process of its own, listed as `runner:<session id>`. */
const RUNNER_PREFIX = "runner:";

const LayerImpl = Effect.gen(function* () {
  const projectRepository = yield* ProjectRepository;
  const claudeCodeLifeCycleService = yield* ClaudeCodeLifeCycleService;
  const sessionLocator = yield* SessionLocator;
  const runner = yield* SessionRunnerService;

  const getSessionProcesses = () =>
    Effect.gen(function* () {
      const publicSessionProcesses = yield* claudeCodeLifeCycleService.getPublicSessionProcesses();
      const own: PublicSessionProcess[] = publicSessionProcesses.map((p) => ({
        id: p.def.sessionProcessId,
        projectId: p.def.projectId,
        sessionId: p.sessionId,
        status: p.type === "paused" ? "paused" : "running",
      }));
      // Every session the runner runs shows, also one started from the chat (design §13.2).
      const listed = new Set(own.map((p) => p.sessionId));
      const others: PublicSessionProcess[] = [];
      for (const p of runner.list()) {
        if (listed.has(p.sessionId)) continue;
        const projectId = yield* projectRepository.getProjectIdOfSession(p.sessionId);
        if (projectId === null) continue;
        others.push({
          id: `${RUNNER_PREFIX}${p.sessionId}`,
          projectId,
          sessionId: p.sessionId,
          status: p.state.phase === "idle" ? "paused" : "running",
        });
      }

      return {
        response: {
          processes: own.concat(others),
        },
        status: 200,
      } as const satisfies ControllerResponse;
    });

  const createSessionProcess = (options: {
    projectId: string;
    sessionId: string;
    input: UserMessageInput;
    resume: boolean;
    ccOptions?: CCTurn.CCOptions;
  }) =>
    Effect.gen(function* () {
      const { projectId, sessionId, input, resume, ccOptions } = options;

      const { project } = yield* projectRepository.getProject(projectId);

      if (project.meta.projectPath === null) {
        return {
          response: { error: "Project path not found" },
          status: 400 as const,
        } as const satisfies ControllerResponse;
      }

      // A resumed session runs in its own working folder, where Claude Code files its transcript.
      const sessionCwd = resume
        ? yield* sessionLocator.locate(projectId, sessionId).pipe(
            Effect.map((location) => location.cwd),
            Effect.orElseSucceed(() => null),
          )
        : null;

      const result = yield* claudeCodeLifeCycleService.startSessionProcess({
        projectId,
        cwd: sessionCwd ?? project.meta.projectPath,
        sessionId,
        resume,
        input,
        ccOptions,
      });

      return {
        status: 201 as const,
        response: {
          sessionProcess: {
            id: result.sessionProcess.def.sessionProcessId,
            projectId,
            sessionId: result.sessionId,
          },
        },
      } as const satisfies ControllerResponse;
    });

  const continueSessionProcess = (options: {
    projectId: string;
    input: UserMessageInput;
    baseSessionId: string;
    sessionProcessId: string;
    ccOptions?: CCTurn.CCOptions | undefined;
  }) =>
    Effect.gen(function* () {
      const { projectId, input, baseSessionId, sessionProcessId, ccOptions } = options;

      if (sessionProcessId.startsWith(RUNNER_PREFIX)) {
        // A session the runner runs for the chat: the message is its next turn, and the settings it
        // names change the running process as the chat's do (design §13.4).
        const sessionId = sessionProcessId.slice(RUNNER_PREFIX.length);
        yield* Effect.tryPromise(() =>
          runner.send(sessionId, toUserContent(input), "web", {
            permissionMode: ccOptions?.permissionMode,
            flags: {
              ...(ccOptions?.model === undefined ? {} : { model: ccOptions.model }),
              ...(ccOptions?.effort === undefined ? {} : { effort: ccOptions.effort }),
            },
          }),
        ).pipe(Effect.orDie);
        return {
          response: { sessionProcess: { id: sessionProcessId, projectId, sessionId } },
          status: 200,
        } as const satisfies ControllerResponse;
      }

      const { project } = yield* projectRepository.getProject(projectId);

      if (project.meta.projectPath === null) {
        return {
          response: { error: "Project path not found" },
          status: 400,
        } as const satisfies ControllerResponse;
      }

      const result = yield* claudeCodeLifeCycleService.continueSessionProcess({
        sessionProcessId,
        input,
        baseSessionId,
      });

      return {
        response: {
          sessionProcess: {
            id: result.sessionProcess.def.sessionProcessId,
            projectId: result.sessionProcess.def.projectId,
            sessionId: baseSessionId,
          },
        },
        status: 200,
      } as const satisfies ControllerResponse;
    });

  return {
    getSessionProcesses,
    createSessionProcess,
    continueSessionProcess,
  };
});

export type IClaudeCodeSessionProcessController = InferEffect<typeof LayerImpl>;
export class ClaudeCodeSessionProcessController extends Context.Tag(
  "ClaudeCodeSessionProcessController",
)<ClaudeCodeSessionProcessController, IClaudeCodeSessionProcessController>() {
  static Live = Layer.effect(this, LayerImpl);
}
