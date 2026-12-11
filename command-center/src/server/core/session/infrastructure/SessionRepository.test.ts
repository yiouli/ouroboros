import { SystemError } from "@effect/platform/Error";
import { it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { expect } from "vitest";
import {
  createFileInfo,
  testFileSystemLayer,
} from "../../../../testing/layers/testFileSystemLayer.ts";
import { testPlatformLayer } from "../../../../testing/layers/testPlatformLayer.ts";
import { testSessionLocatorLayer } from "../../../../testing/layers/testSessionLocatorLayer.ts";
import type { SessionMeta } from "../../types.ts";
import { SessionRepository } from "../infrastructure/SessionRepository.ts";
import { SessionMetaService } from "../services/SessionMetaService.ts";
import { createMockSessionMeta } from "../testing/createMockSessionMeta.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const testSessionMetaServiceLayer = (meta: SessionMeta) =>
  Layer.mock(SessionMetaService, {
    getSessionMeta: () => Effect.succeed(meta),
  });

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("SessionRepository", () => {
  describe("getSession", () => {
    it.live("returns session details when session file exists", () =>
      Effect.gen(function* () {
        const projectId = Buffer.from("/test/project").toString("base64url");
        const sessionId = "test-session";
        const sessionPath = `/test/project/${sessionId}.jsonl`;
        const mockDate = new Date("2024-01-01T00:00:00.000Z");
        const mockMeta: SessionMeta = createMockSessionMeta({
          messageCount: 3,
          firstUserMessage: null,
        });

        const mockContent = `{"type":"user","message":{"role":"user","content":"Hello"}}\n{"type":"assistant","message":{"role":"assistant","content":"Hi"}}\n{"type":"user","message":{"role":"user","content":"Test"}}`;

        const SessionMetaServiceMock = testSessionMetaServiceLayer(mockMeta);

        const result = yield* Effect.gen(function* () {
          const repo = yield* SessionRepository;
          return yield* repo.getSession(projectId, sessionId);
        }).pipe(
          Effect.provide(SessionRepository.Live),
          Effect.provide(testSessionLocatorLayer()),
          Effect.provide(SessionMetaServiceMock),
          Effect.provide(
            testFileSystemLayer({
              exists: (path: string) => Effect.succeed(path === sessionPath),
              readFileString: (path: string) =>
                path === sessionPath
                  ? Effect.succeed(mockContent)
                  : Effect.fail(
                      new SystemError({
                        method: "readFileString",
                        reason: "NotFound",
                        module: "FileSystem",
                        cause: undefined,
                      }),
                    ),
              stat: () =>
                Effect.succeed(
                  createFileInfo({
                    type: "File",
                    mtime: Option.some(mockDate),
                  }),
                ),
            }),
          ),
          Effect.provide(
            testPlatformLayer({
              claudeCodePaths: { claudeProjectsDirPath: "/test" },
            }),
          ),
        );

        expect(result.session).not.toBeNull();
        if (result.session === null) {
          throw new Error("Expected session to exist");
        }
        expect(result.session.id).toBe(sessionId);
        expect(result.session.jsonlFilePath).toBe(sessionPath);
        expect(result.session.meta).toEqual(mockMeta);
        expect(result.session.conversations).toHaveLength(3);
        expect(result.session.lastModifiedAt).toEqual(mockDate);
      }),
    );

    it.live("returns null when session does not exist", () =>
      Effect.gen(function* () {
        const projectId = Buffer.from("/test/project").toString("base64url");
        const sessionId = "nonexistent-session";

        const FileSystemMock = testFileSystemLayer({
          exists: () => Effect.succeed(false),
        });

        const SessionMetaServiceMock = testSessionMetaServiceLayer(
          createMockSessionMeta({
            messageCount: 0,
            firstUserMessage: null,
          }),
        );

        const result = yield* Effect.gen(function* () {
          const repo = yield* SessionRepository;
          return yield* repo.getSession(projectId, sessionId);
        }).pipe(
          Effect.provide(SessionRepository.Live),
          Effect.provide(testSessionLocatorLayer()),
          Effect.provide(SessionMetaServiceMock),
          Effect.provide(FileSystemMock),
          Effect.provide(
            testPlatformLayer({
              claudeCodePaths: { claudeProjectsDirPath: "/test" },
            }),
          ),
        );

        expect(result.session).toBeNull();
      }),
    );
  });
});
