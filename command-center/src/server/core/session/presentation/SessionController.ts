import { FileSystem } from "@effect/platform";
import { Context, Effect, Layer, Option } from "effect";
import type { ControllerResponse } from "../../../lib/effect/toEffectResponse.ts";
import type { InferEffect } from "../../../lib/effect/types.ts";
import { AgentSessionRepository } from "../../agent-session/infrastructure/AgentSessionRepository.ts";
import { EventBus } from "../../events/services/EventBus.ts";
import {
  SessionRepository,
  type SessionWindowRequest,
} from "../../session/infrastructure/SessionRepository.ts";
import { generateSessionHtml } from "../services/ExportService.ts";
import { SessionLocator } from "../services/SessionLocator.ts";

const LayerImpl = Effect.gen(function* () {
  const sessionRepository = yield* SessionRepository;
  const agentSessionRepository = yield* AgentSessionRepository;
  const fs = yield* FileSystem.FileSystem;
  const eventBus = yield* EventBus;
  const sessionLocator = yield* SessionLocator;

  /**
   * A session for its page: its newest window by default, and the whole transcript only when asked
   * for it, as the JSONL download does (GH-291).
   */
  const getSession = (options: {
    projectId: string;
    sessionId: string;
    window: SessionWindowRequest | "full";
  }) =>
    Effect.gen(function* () {
      const { projectId, sessionId, window: request } = options;

      if (request === "full") {
        const { session } = yield* sessionRepository.getSession(projectId, sessionId);
        return {
          status: 200,
          response: { session, window: null },
        } as const satisfies ControllerResponse;
      }

      const { session, window } = yield* sessionRepository.getSessionWindow(
        projectId,
        sessionId,
        request,
      );
      return {
        status: 200,
        response: { session, window: session === null ? null : window },
      } as const satisfies ControllerResponse;
    });

  const exportSessionHtml = (options: { projectId: string; sessionId: string }) =>
    Effect.gen(function* () {
      const { projectId, sessionId } = options;

      const { session } = yield* sessionRepository.getSession(projectId, sessionId);

      if (session === null) {
        return {
          status: 404,
          response: { error: "Session not found" },
        } as const satisfies ControllerResponse;
      }

      const html = yield* generateSessionHtml(session, projectId, agentSessionRepository);

      return {
        status: 200,
        response: { html },
      } as const satisfies ControllerResponse;
    });

  const deleteSession = (options: { projectId: string; sessionId: string }) =>
    Effect.gen(function* () {
      const { projectId, sessionId } = options;
      const location = yield* sessionLocator.locate(projectId, sessionId).pipe(Effect.option);
      const sessionPath = Option.isSome(location) ? location.value.filePath : null;

      // Check if session file exists
      const exists = sessionPath !== null && (yield* fs.exists(sessionPath));
      if (sessionPath === null || !exists) {
        return {
          status: 404,
          response: { error: "Session not found" },
        } as const satisfies ControllerResponse;
      }

      // Delete the session file
      const deleteResult = yield* fs.remove(sessionPath).pipe(
        Effect.map(() => ({ success: true, error: null }) as const),
        Effect.catchAll((error) =>
          Effect.succeed({
            success: false,
            error: `Failed to delete session: ${error.message}`,
          } as const),
        ),
      );

      if (!deleteResult.success) {
        return {
          status: 500,
          response: { error: deleteResult.error },
        } as const satisfies ControllerResponse;
      }

      // Emit sessionListChanged event to notify clients
      yield* eventBus.emit("sessionListChanged", { projectId });

      return {
        status: 200,
        response: { success: true },
      } as const satisfies ControllerResponse;
    });

  return {
    getSession,
    exportSessionHtml,
    deleteSession,
  };
});

export type ISessionController = InferEffect<typeof LayerImpl>;
export class SessionController extends Context.Tag("SessionController")<
  SessionController,
  ISessionController
>() {
  static Live = Layer.effect(this, LayerImpl);
}
