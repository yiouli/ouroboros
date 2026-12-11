import { Context, Deferred, Effect, Layer, Ref } from "effect";
import { ulid } from "ulid";
import type { QuestionRequest, QuestionResponse } from "../../../../types/question.ts";
import type { InferEffect } from "../../../lib/effect/types.ts";
import { EventBus } from "../../events/services/EventBus.ts";

const LayerImpl = Effect.gen(function* () {
  const pendingQuestionsRef = yield* Ref.make<Map<string, QuestionRequest>>(new Map());
  const deferredsRef = yield* Ref.make<Map<string, Deferred.Deferred<QuestionResponse, never>>>(
    new Map(),
  );
  const eventBus = yield* EventBus;

  const waitQuestionResponse = (request: QuestionRequest) =>
    Effect.gen(function* () {
      const deferred = yield* Deferred.make<QuestionResponse, never>();

      yield* Ref.update(deferredsRef, (deferreds) => {
        const next = new Map(deferreds);
        next.set(request.id, deferred);
        return next;
      });

      yield* Ref.update(pendingQuestionsRef, (requests) => {
        const next = new Map(requests);
        next.set(request.id, request);
        return next;
      });

      yield* eventBus.emit("questionRequested", {
        questionRequest: request,
      });

      const response = yield* Deferred.await(deferred);

      yield* Ref.update(pendingQuestionsRef, (requests) => {
        const next = new Map(requests);
        next.delete(request.id);
        return next;
      });

      yield* Ref.update(deferredsRef, (deferreds) => {
        const next = new Map(deferreds);
        next.delete(request.id);
        return next;
      });

      return response;
    });

  const respondToQuestion = (response: QuestionResponse): Effect.Effect<void> =>
    Effect.gen(function* () {
      const deferreds = yield* Ref.get(deferredsRef);
      const deferred = deferreds.get(response.questionRequestId);

      if (deferred !== undefined) {
        // Look up the sessionId before deleting from the map
        const pendingQuestions = yield* Ref.get(pendingQuestionsRef);
        const request = pendingQuestions.get(response.questionRequestId);

        yield* Deferred.succeed(deferred, response);

        yield* Ref.update(pendingQuestionsRef, (requests) => {
          const next = new Map(requests);
          next.delete(response.questionRequestId);
          return next;
        });

        yield* Ref.update(deferredsRef, (ds) => {
          const next = new Map(ds);
          next.delete(response.questionRequestId);
          return next;
        });

        if (request !== undefined) {
          yield* eventBus.emit("questionResolved", {
            sessionId: request.sessionId,
          });
        }
      }
    });

  /** Puts a session's AskUserQuestion to the web app and its chat threads until someone answers. */
  const ask = (options: {
    /** The runner's request id, so an answer given elsewhere can close this one. */
    requestId?: string;
    turnId: string;
    projectId: string;
    sessionId: string;
    questions: QuestionRequest["questions"];
  }): Effect.Effect<QuestionResponse> =>
    waitQuestionResponse({
      id: options.requestId ?? ulid(),
      turnId: options.turnId,
      projectId: options.projectId,
      sessionId: options.sessionId,
      questions: options.questions,
      timestamp: Date.now(),
    });

  const cancelPendingRequests = (sessionId: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const pendingQuestions = yield* Ref.get(pendingQuestionsRef);
      const deferreds = yield* Ref.get(deferredsRef);

      const matchingRequestIds: string[] = [];
      for (const [id, request] of pendingQuestions) {
        if (request.sessionId === sessionId) {
          matchingRequestIds.push(id);
          const deferred = deferreds.get(id);
          if (deferred !== undefined) {
            const emptyResponse: QuestionResponse = {
              questionRequestId: request.id,
              answers: {},
              annotations: {},
            };
            yield* Deferred.succeed(deferred, emptyResponse);
          }
        }
      }

      if (matchingRequestIds.length > 0) {
        yield* Ref.update(pendingQuestionsRef, (requests) => {
          const next = new Map(requests);
          for (const id of matchingRequestIds) {
            next.delete(id);
          }
          return next;
        });

        yield* Ref.update(deferredsRef, (ds) => {
          const next = new Map(ds);
          for (const id of matchingRequestIds) {
            next.delete(id);
          }
          return next;
        });
      }
    });

  const getPendingQuestionRequests = Effect.gen(function* () {
    const pendingQuestions = yield* Ref.get(pendingQuestionsRef);
    return [...pendingQuestions.values()];
  });

  return {
    waitQuestionResponse,
    respondToQuestion,
    ask,
    cancelPendingRequests,
    getPendingQuestionRequests,
  };
});

export type ICCVAskUserQuestionService = InferEffect<typeof LayerImpl>;

export class CCVAskUserQuestionService extends Context.Tag("CCVAskUserQuestionService")<
  CCVAskUserQuestionService,
  ICCVAskUserQuestionService
>() {
  static Live = Layer.effect(this, LayerImpl);
}
