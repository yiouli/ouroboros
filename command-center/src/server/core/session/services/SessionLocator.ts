import { Path } from "@effect/platform";
import { and, desc, eq } from "drizzle-orm";
import { Context, Data, Effect, Layer } from "effect";
import { DrizzleService } from "../../../lib/db/DrizzleService.ts";
import { configuredProjects, sessions } from "../../../lib/db/schema.ts";
import { ApplicationContext } from "../../platform/services/ApplicationContext.ts";
import { encodeFolder } from "../../sync/functions/folderNames.ts";
import { SyncService } from "../../sync/services/SyncService.ts";
import { validateSessionId } from "../functions/id.ts";

export class SessionNotFoundError extends Data.TaggedError("SessionNotFoundError")<{
  projectId: string;
  sessionId: string;
}> {}

export class ProjectNotFoundError extends Data.TaggedError("ProjectNotFoundError")<{
  projectId: string;
}> {}

export type SessionLocation = {
  /** The session's transcript file. */
  filePath: string;
  /** The folder holding the transcript, its subagent files and its tasks. */
  transcriptDir: string;
  /** The session's working folder, where it resumes; null until the transcript records one. */
  cwd: string | null;
};

/**
 * Finds a session's files and folder from its own cache row, so no code turns a project id back
 * into a path.
 */
const LayerImpl = Effect.gen(function* () {
  const path = yield* Path.Path;
  const { db } = yield* DrizzleService;
  const appContext = yield* ApplicationContext;
  const syncService = yield* SyncService;

  /**
   * The transcript folder of a project's newest tracked session, else of the project's own folder,
   * for project-level files such as tasks.
   */
  const projectDir = (projectId: string): Effect.Effect<string, ProjectNotFoundError> =>
    Effect.gen(function* () {
      const row = db
        .select({ filePath: sessions.filePath })
        .from(sessions)
        .where(eq(sessions.configuredProjectId, projectId))
        .orderBy(desc(sessions.fileMtimeMs))
        .limit(1)
        .get();
      if (row !== undefined) return path.dirname(row.filePath);
      const project = db
        .select({ dir: configuredProjects.dir })
        .from(configuredProjects)
        .where(eq(configuredProjects.id, projectId))
        .get();
      if (project === undefined) return yield* new ProjectNotFoundError({ projectId });
      const { claudeProjectsDirPath } = yield* appContext.claudeCodePaths;
      return path.join(claudeProjectsDirPath, encodeFolder(project.dir));
    });

  const fromRow = (projectId: string, sessionId: string) => {
    const row = db
      .select({ filePath: sessions.filePath, cwd: sessions.cwd })
      .from(sessions)
      .where(and(eq(sessions.id, sessionId), eq(sessions.configuredProjectId, projectId)))
      .get();
    return row === undefined
      ? undefined
      : { filePath: row.filePath, transcriptDir: path.dirname(row.filePath), cwd: row.cwd };
  };

  const locate = (
    projectId: string,
    sessionId: string,
  ): Effect.Effect<SessionLocation, SessionNotFoundError> =>
    Effect.gen(function* () {
      const notFound = new SessionNotFoundError({ projectId, sessionId });
      if (!validateSessionId(sessionId)) return yield* notFound;

      const known = fromRow(projectId, sessionId);
      if (known !== undefined) return known;

      // A session nothing tracks yet: track it, which finds and reads its transcript.
      yield* syncService.track([sessionId]);
      return fromRow(projectId, sessionId) ?? (yield* notFound);
    });

  return { locate, projectDir };
});

export type ISessionLocator = Effect.Effect.Success<typeof LayerImpl>;

export class SessionLocator extends Context.Tag("SessionLocator")<
  SessionLocator,
  ISessionLocator
>() {
  static readonly Live = Layer.effect(this, LayerImpl);
}
