import { FileSystem } from "@effect/platform";
import { Context, Effect, Layer, Option } from "effect";
import type { InferEffect } from "../../../lib/effect/types.ts";
import { parseJsonl } from "../../claude-code/functions/parseJsonl.ts";
import type { SessionDetail } from "../../types.ts";
import { validateSessionId } from "../functions/id.ts";
import {
  openTranscriptReader,
  readLinesAfter,
  readWindowBefore,
} from "../functions/transcriptWindow.ts";
import { SessionLocator } from "../services/SessionLocator.ts";
import { SessionMetaService } from "../services/SessionMetaService.ts";

/** Which part of a transcript the session page asks for (GH-291). */
export type SessionWindowRequest =
  | { kind: "latest" }
  | { kind: "before"; cursor: number }
  | { kind: "after"; offset: number };

/**
 * Where the returned entries sit in the transcript. `latest` and `before` are a window: the entries
 * from a typed message on, with `olderCursor` for the window before it. `after` holds only entries
 * appended after the offset asked for; when that offset is gone, a `latest` window comes instead.
 */
export type SessionWindow = {
  kind: "latest" | "before" | "after";
  olderCursor: number | null;
  endOffset: number;
};

const LayerImpl = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const sessionMetaService = yield* SessionMetaService;
  const sessionLocator = yield* SessionLocator;

  const getSession = (projectId: string, sessionId: string) =>
    Effect.gen(function* () {
      // Validate sessionId contains only safe characters
      if (!validateSessionId(sessionId)) {
        return yield* Effect.fail(new Error("Invalid session ID: contains unsafe characters"));
      }

      const location = yield* sessionLocator.locate(projectId, sessionId).pipe(Effect.option);
      if (Option.isNone(location)) {
        return { session: null };
      }
      const sessionPath = location.value.filePath;

      // Check if session file exists
      const exists = yield* fs.exists(sessionPath);
      if (!exists) {
        return { session: null };
      }

      const sessionDetail = yield* Effect.gen(function* () {
        // Read session file
        const content = yield* fs.readFileString(sessionPath);
        const allLines = content.split("\n").filter((line) => line.trim());

        const conversations = parseJsonl(allLines.join("\n"));

        // Get file stats
        const stat = yield* fs.stat(sessionPath);

        // Get session metadata
        const meta = yield* sessionMetaService.getSessionMeta(projectId, sessionId);

        const sessionDetail: SessionDetail = {
          id: sessionId,
          jsonlFilePath: sessionPath,
          meta,
          conversations,
          lastModifiedAt: Option.getOrElse(stat.mtime, () => new Date()),
        };

        return sessionDetail;
      });

      return {
        session: sessionDetail,
      };
    });

  /** One window of a session's transcript, read from its end, never the whole file (GH-291). */
  const getSessionWindow = (projectId: string, sessionId: string, request: SessionWindowRequest) =>
    Effect.gen(function* () {
      if (!validateSessionId(sessionId)) {
        return yield* Effect.fail(new Error("Invalid session ID: contains unsafe characters"));
      }
      const empty = { kind: request.kind, olderCursor: null, endOffset: 0 } as SessionWindow;
      const location = yield* sessionLocator.locate(projectId, sessionId).pipe(Effect.option);
      if (Option.isNone(location)) return { session: null, window: empty };
      const sessionPath = location.value.filePath;
      if (!(yield* fs.exists(sessionPath))) return { session: null, window: empty };

      const read = yield* Effect.scoped(
        Effect.gen(function* () {
          const reader = yield* openTranscriptReader(fs, sessionPath);
          if (request.kind === "after") {
            const after = yield* readLinesAfter(reader, request.offset);
            if (after !== null) {
              return {
                lines: after.lines,
                window: { kind: "after", olderCursor: null, endOffset: after.endOffset },
              } as const;
            }
          }
          const end = request.kind === "before" ? request.cursor : null;
          const found = yield* readWindowBefore(reader, end);
          return {
            lines: found.lines,
            window: {
              kind: request.kind === "before" ? "before" : "latest",
              olderCursor: found.olderCursor,
              endOffset: found.endOffset,
            },
          } as const;
        }),
      );

      const conversations = parseJsonl(read.lines.map((l) => l.text).join("\n"));
      const stat = yield* fs.stat(sessionPath);
      const meta = yield* sessionMetaService.getSessionMeta(projectId, sessionId);
      const session: SessionDetail = {
        id: sessionId,
        jsonlFilePath: sessionPath,
        meta,
        conversations,
        lastModifiedAt: Option.getOrElse(stat.mtime, () => new Date()),
      };
      const window: SessionWindow = read.window;
      return { session, window };
    });

  return {
    getSession,
    getSessionWindow,
  };
});

export type ISessionRepository = InferEffect<typeof LayerImpl>;

export class SessionRepository extends Context.Tag("SessionRepository")<
  SessionRepository,
  ISessionRepository
>() {
  static Live = Layer.effect(this, LayerImpl);
}
