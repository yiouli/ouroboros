import { Effect, Layer } from "effect";
import { decodeProjectId } from "../../server/core/project/functions/id";
import {
  ProjectNotFoundError,
  SessionLocator,
  SessionNotFoundError,
} from "../../server/core/session/services/SessionLocator";

/**
 * A locator for tests whose project ids are base64url folder paths: a session's transcript is
 * `<folder>/<sessionId>.jsonl`. `cwdBySession` sets a session's working folder.
 */
export const testSessionLocatorLayer = (cwdBySession: ReadonlyMap<string, string> = new Map()) =>
  Layer.succeed(SessionLocator, {
    projectDir: (projectId: string) =>
      projectId === ""
        ? Effect.fail(new ProjectNotFoundError({ projectId }))
        : Effect.succeed(decodeProjectId(projectId)),
    locate: (projectId: string, sessionId: string) => {
      if (projectId === "" || sessionId.includes("/")) {
        return Effect.fail(new SessionNotFoundError({ projectId, sessionId }));
      }
      const transcriptDir = decodeProjectId(projectId);
      return Effect.succeed({
        filePath: `${transcriptDir}/${sessionId}.jsonl`,
        transcriptDir,
        cwd: cwdBySession.get(sessionId) ?? null,
      });
    },
  });
