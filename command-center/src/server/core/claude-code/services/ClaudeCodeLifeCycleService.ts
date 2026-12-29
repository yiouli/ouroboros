import { Context, Effect, Layer } from "effect";
import { ulid } from "ulid";
import type { InferEffect } from "../../../lib/effect/types.ts";
import { EventBus } from "../../events/services/EventBus.ts";
import type { SessionFlags } from "../../runner/claudeProcess.ts";
import { isRunnerError, type RunnerEvent } from "../../runner/SessionRunner.ts";
import { SessionRunnerService } from "../../runner/SessionRunnerService.ts";
import { toUserContent, type UserMessageInput } from "../functions/userMessage.ts";
import * as CCSessionProcess from "../models/CCSessionProcess.ts";
import type * as CCTurn from "../models/ClaudeCodeTurn.ts";
import { type StreamMessage, toStreamMessage } from "../models/streamMessage.ts";
import { CCVAskUserQuestionService } from "./CCVAskUserQuestionService.ts";
import { ClaudeCodePermissionService } from "./ClaudeCodePermissionService.ts";
import { ClaudeCodeService } from "./ClaudeCodeService.ts";
import { ClaudeCodeSessionProcessService } from "./ClaudeCodeSessionProcessService.ts";

/** The web app's session options as Claude Code's own flags and environment (design §13.1). */
const toSessionFlags = (
  ccOptions: CCTurn.CCOptions | undefined,
): { flags: SessionFlags; env: Record<string, string> } => {
  const o = ccOptions ?? {};
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(o.env ?? {})) if (value !== undefined) env[key] = value;
  if (o.maxThinkingTokens !== undefined) env["MAX_THINKING_TOKENS"] = String(o.maxThinkingTokens);
  return {
    flags: {
      ...(o.model !== undefined ? { model: o.model } : {}),
      ...(typeof o.systemPrompt === "string" ? { systemPrompt: o.systemPrompt } : {}),
      ...(typeof o.systemPrompt === "object" && o.systemPrompt.append !== undefined
        ? { appendSystemPrompt: o.systemPrompt.append }
        : {}),
      ...(o.disallowedTools !== undefined ? { disallowedTools: o.disallowedTools } : {}),
      ...(o.settingSources !== undefined ? { settingSources: o.settingSources } : {}),
      ...(o.effort !== undefined ? { effort: o.effort } : {}),
      ...(o.maxBudgetUsd !== undefined ? { maxBudgetUsd: o.maxBudgetUsd } : {}),
      ...(o.agent !== undefined ? { agent: o.agent } : {}),
      ...(o.sandbox !== undefined ? { settings: JSON.stringify({ sandbox: o.sandbox }) } : {}),
    },
    env,
  };
};

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value)) : {};

const LayerImpl = Effect.gen(function* () {
  const eventBusService = yield* EventBus;
  const sessionProcessService = yield* ClaudeCodeSessionProcessService;
  const permissionService = yield* ClaudeCodePermissionService;
  const claudeCodeService = yield* ClaudeCodeService;
  const ccvAskUserQuestionService = yield* CCVAskUserQuestionService;
  const runner = yield* SessionRunnerService;

  const continueSessionProcess = (options: {
    sessionProcessId: string;
    baseSessionId: string;
    input: UserMessageInput;
  }) => {
    const { sessionProcessId, baseSessionId, input } = options;

    return Effect.gen(function* () {
      const { sessionProcess, task } = yield* sessionProcessService.continueSessionProcess({
        sessionProcessId,
        turnDef: {
          type: "continue",
          sessionId: baseSessionId,
          baseSessionId: baseSessionId,
          turnId: ulid(),
        },
      });

      sessionProcess.def.setNextMessage(input);
      return {
        sessionProcess,
        task,
      };
    });
  };

  const startSessionProcess = (options: {
    projectId: string;
    cwd: string;
    input: UserMessageInput;
    sessionId: string;
    resume: boolean;
    ccOptions?: CCTurn.CCOptions;
  }) => {
    const { projectId, cwd, input, sessionId, resume, ccOptions } = options;

    return Effect.gen(function* () {
      const turnDef: CCTurn.NewClaudeCodeTurnDef | CCTurn.ResumeClaudeCodeTurnDef = !resume
        ? { type: "new", turnId: ulid(), sessionId, ccOptions }
        : { type: "resume", turnId: ulid(), sessionId, baseSessionId: sessionId, ccOptions };

      const permissionMode = yield* claudeCodeService.resolvePermissionMode(
        ccOptions?.permissionMode,
      );
      const { flags, env } = toSessionFlags(ccOptions);

      const sendToRunner = (next: UserMessageInput) => {
        Effect.runFork(
          sessionProcessService.updateRawUserMessage({
            sessionProcessId: sessionProcess.def.sessionProcessId,
            rawUserMessage: next.text,
          }),
        );
        runner.send(sessionId, toUserContent(next), "web", { dir: cwd }).catch(failTurn);
      };

      const { sessionProcess, task } = yield* sessionProcessService.startSessionProcess({
        sessionDef: {
          projectId,
          cwd,
          abortController: new AbortController(),
          setNextMessage: (next) => sendToRunner(next),
          sessionProcessId: ulid(),
        },
        turnDef,
      });

      const currentTurnId = () =>
        Effect.runSync(
          sessionProcessService.getSessionProcess(sessionProcess.def.sessionProcessId).pipe(
            Effect.map((p) => ("currentTask" in p ? p.currentTask.def.turnId : task.def.turnId)),
            Effect.orElseSucceed(() => task.def.turnId),
          ),
        );

      const failTurn = (error: unknown) => {
        Effect.runFork(
          sessionProcessService.changeTurnState({
            sessionProcessId: sessionProcess.def.sessionProcessId,
            turnId: currentTurnId(),
            nextTask: { status: "failed", def: task.def, error },
          }),
        );
      };

      const handleMessage = (message: StreamMessage) =>
        Effect.gen(function* () {
          const processState = yield* sessionProcessService.getSessionProcess(
            sessionProcess.def.sessionProcessId,
          );
          if (processState.type === "completed" || processState.type === "paused") return;

          if (message.type === "system" && processState.type === "starting") {
            yield* sessionProcessService.toInitializedState({
              sessionProcessId: processState.def.sessionProcessId,
              initContext: { initMessage: message },
            });
            yield* eventBusService.emit("sessionListChanged", {
              projectId: processState.def.projectId,
            });
            yield* eventBusService.emit("sessionChanged", {
              projectId: processState.def.projectId,
              sessionId: message.session_id,
            });
            return;
          }

          if (message.type === "assistant" && processState.type === "initialized") {
            yield* sessionProcessService.toFileCreatedState({
              sessionProcessId: processState.def.sessionProcessId,
            });
          }

          if (
            message.type === "result" &&
            (processState.type === "file_created" || processState.type === "initialized")
          ) {
            yield* sessionProcessService.toPausedState({
              sessionProcessId: processState.def.sessionProcessId,
              resultMessage: message,
            });
            yield* eventBusService.emit("sessionChanged", {
              projectId: processState.def.projectId,
              sessionId: message.session_id,
            });
            yield* eventBusService.emit("turnCompleted", {
              sessionProcessId: processState.def.sessionProcessId,
              sessionId: message.session_id,
              resultText: message.subtype === "success" ? (message.result ?? "") : "",
              isError: message.is_error,
            });
          }
        });

      /** A request the plugin opened during one of this session's turns. */
      const kinds = new Map<string, "permission" | "question">();
      const handleRequest = (event: Extract<RunnerEvent, { type: "request" }>) => {
        const context = {
          requestId: event.requestId,
          turnId: currentTurnId(),
          projectId,
          sessionId,
        };
        kinds.set(event.requestId, event.request.kind);
        const answer =
          event.request.kind === "permission"
            ? permissionService
                .decide({
                  ...context,
                  permissionMode,
                  toolName: event.request.tool,
                  toolInput: asRecord(event.request.input),
                })
                .pipe(Effect.map((decision) => runner.answer(event.requestId, decision)))
            : ccvAskUserQuestionService
                .ask({ ...context, questions: event.request.questions })
                .pipe(
                  Effect.map((response) =>
                    runner.answer(event.requestId, { answers: response.answers }),
                  ),
                );
        Effect.runFork(answer);
      };

      let settleExit: () => void = () => {};
      const daemonPromise = new Promise<void>((resolve) => {
        settleExit = resolve;
      });

      const unsubscribe = runner.subscribe((event) => {
        if (event.sessionId !== sessionId) return;
        if (event.type === "message") {
          Effect.runFork(
            handleMessage(toStreamMessage(event.message)).pipe(
              Effect.catchAll((error) => Effect.sync(() => failTurn(error))),
            ),
          );
        } else if (event.type === "request") {
          handleRequest(event);
        } else if (event.type === "request_closed") {
          // Answered in a chat thread, or cancelled, as when its turn ended without it (GH-1149):
          // the web app's copy of the request closes too.
          const kind = kinds.get(event.requestId);
          kinds.delete(event.requestId);
          const answer = event.answer;
          if (kind === "permission")
            Effect.runFork(
              permissionService.respondToPermissionRequest({
                permissionRequestId: event.requestId,
                decision: answer !== null && "allow" in answer && answer.allow ? "allow" : "deny",
              }),
            );
          // Chat about this answers nothing, but the web app's copy closes all the same.
          if (kind === "question" && (answer === null || !("allow" in answer)))
            Effect.runFork(
              ccvAskUserQuestionService.respondToQuestion({
                questionRequestId: event.requestId,
                answers: answer !== null && "answers" in answer ? answer.answers : {},
                annotations: {},
              }),
            );
        } else if (event.type === "exited") {
          unsubscribe();
          if (event.error !== undefined) failTurn(event.error);
          Effect.runFork(
            Effect.gen(function* () {
              const current = yield* sessionProcessService.getSessionProcess(
                sessionProcess.def.sessionProcessId,
              );
              // Already completed (by abortTask) keeps its abortedByUser flag.
              if (current.type === "completed") return;
              yield* sessionProcessService.toCompletedState({
                sessionProcessId: current.def.sessionProcessId,
              });
            }).pipe(Effect.ensuring(Effect.sync(settleExit))),
          );
        }
      });

      yield* sessionProcessService.updateRawUserMessage({
        sessionProcessId: sessionProcess.def.sessionProcessId,
        rawUserMessage: input.text,
      });

      const content = toUserContent(input);
      // Only a mode the web app names is the session's choice; otherwise the runner's record,
      // the transcript's mode, then the settings file decide (design Part 1.5).
      const named = ccOptions?.permissionMode;
      const started = resume
        ? runner.send(sessionId, content, "web", {
            dir: cwd,
            permissionMode: named,
            flags,
            env,
          })
        : runner.start({
            dir: cwd,
            sessionId,
            firstMessage: content,
            origin: "web",
            permissionMode: named,
            flags,
            env,
          });
      started.catch((error: unknown) => {
        failTurn(isRunnerError(error) ? error : new Error(String(error)));
      });

      // Return immediately with the known sessionId
      return {
        sessionProcess,
        task,
        daemonPromise,
        sessionId: turnDef.sessionId,
      };
    });
  };

  const getPublicSessionProcesses = () =>
    Effect.gen(function* () {
      const processes = yield* sessionProcessService.getSessionProcesses();
      return processes.filter((process) => CCSessionProcess.isPublic(process));
    });

  const abortTask = (sessionProcessId: string): Effect.Effect<void, Error> =>
    Effect.gen(function* () {
      // A session the runner runs for the chat, as the web app's list shows it (design §13.2).
      if (sessionProcessId.startsWith("runner:")) {
        runner.stop(sessionProcessId.slice("runner:".length));
        return;
      }
      const currentProcess = yield* sessionProcessService.getSessionProcess(sessionProcessId);

      yield* permissionService.cancelPendingRequests(currentProcess.sessionId);
      yield* ccvAskUserQuestionService.cancelPendingRequests(currentProcess.sessionId);

      currentProcess.def.abortController.abort();
      runner.stop(currentProcess.sessionId);

      yield* sessionProcessService.toCompletedState({
        sessionProcessId: currentProcess.def.sessionProcessId,
        error: new Error("Task aborted"),
        abortedByUser: true,
      });
    });

  const abortAllTasks = () =>
    Effect.gen(function* () {
      const processes = yield* sessionProcessService.getSessionProcesses();

      for (const process of processes) {
        yield* permissionService.cancelPendingRequests(process.sessionId);
        yield* ccvAskUserQuestionService.cancelPendingRequests(process.sessionId);
        process.def.abortController.abort();
        runner.stop(process.sessionId);

        yield* sessionProcessService.toCompletedState({
          sessionProcessId: process.def.sessionProcessId,
          error: new Error("Task aborted"),
          abortedByUser: true,
        });
      }
    });

  return {
    continueSessionProcess,
    startSessionProcess,
    abortTask,
    abortAllTasks,
    getPublicSessionProcesses,
  };
});

export type IClaudeCodeLifeCycleService = InferEffect<typeof LayerImpl>;

export class ClaudeCodeLifeCycleService extends Context.Tag("ClaudeCodeLifeCycleService")<
  ClaudeCodeLifeCycleService,
  IClaudeCodeLifeCycleService
>() {
  static Live = Layer.effect(this, LayerImpl);
}
