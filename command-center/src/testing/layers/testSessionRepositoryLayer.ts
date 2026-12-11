import { Effect, Layer } from "effect";
import { SessionRepository } from "../../server/core/session/infrastructure/SessionRepository";

export const testSessionRepositoryLayer = () =>
  Layer.mock(SessionRepository, {
    getSession: () => Effect.fail(new Error("Not implemented in mock")),
    getSessionWindow: () => Effect.fail(new Error("Not implemented in mock")),
  });
