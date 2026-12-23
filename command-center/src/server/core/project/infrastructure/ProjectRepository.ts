import { desc, eq, inArray } from "drizzle-orm";
import { Context, Effect, Layer } from "effect";
import { z } from "zod";
import { DrizzleService } from "../../../lib/db/DrizzleService.ts";
import {
  type ConfiguredProjectRow,
  configuredProjects,
  type SessionRow,
  sessions,
} from "../../../lib/db/schema.ts";
import type { InferEffect } from "../../../lib/effect/types.ts";
import type {
  BackgroundTask,
  LastEntryKind,
  UsageLimit,
} from "../../sync/functions/ingestState.ts";
import type { Project } from "../../types.ts";
import { sessionTitle } from "../functions/sessionTitle.ts";

const toProject = (row: ConfiguredProjectRow): Project => ({
  id: row.id,
  // A project is a folder from the settings; its folder identifies it.
  claudeProjectPath: row.dir,
  lastModifiedAt: new Date(row.lastActivityMs),
  meta: {
    projectName: row.name,
    projectPath: row.dir,
    sessionCount: row.sessionCount,
  },
});

/** A stored last entry kind; none recorded yet reads as a finished reply (design §6.1). */
const lastEntryKindOf = (value: string | null): LastEntryKind =>
  value === "user" || value === "assistant_tool" ? value : "assistant_end";

const usageLimitSchema = z.object({ resetsAtMs: z.number().nullable() });

/** A stored usage limit (GH-670); none, or one it can't read, reads as no limit. */
const storedUsageLimit = (json: string | null): UsageLimit | null => {
  if (json === null) return null;
  try {
    const parsed = usageLimitSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
};

const backgroundTasksSchema = z.array(
  z.object({ id: z.string(), command: z.string().nullable(), startedAt: z.number() }),
);

/** The stored background tasks (GH-98); none, or ones it can't read, read as none. */
const storedBackgroundTasks = (json: string | null): BackgroundTask[] => {
  if (json === null) return [];
  try {
    return backgroundTasksSchema.safeParse(JSON.parse(json)).data ?? [];
  } catch {
    return [];
  }
};

/** A session row as the chat side reads it; null for one whose project isn't configured. */
const chatSessionOf = (row: SessionRow) => {
  if (row.configuredProjectId === null) return null;
  return {
    projectId: row.configuredProjectId,
    title: sessionTitle(row.customTitle, row.firstUserMessageJson) ?? "Untitled session",
    // Claude Code's title or a rename, rather than the first-message fallback (GH-461).
    named: row.customTitle !== null && row.customTitle !== "",
    filePath: row.filePath,
    cwd: row.cwd,
    fileMtimeMs: row.fileMtimeMs,
    lastEntryKind: lastEntryKindOf(row.lastEntryKind),
    backgroundSinceMs: row.backgroundSinceMs,
    backgroundTasks: storedBackgroundTasks(row.backgroundTasksJson),
    usageLimit: storedUsageLimit(row.usageLimitJson),
  };
};

const LayerImpl = Effect.gen(function* () {
  const { db } = yield* DrizzleService;

  const getProject = (projectId: string) =>
    Effect.gen(function* () {
      const row = db
        .select()
        .from(configuredProjects)
        .where(eq(configuredProjects.id, projectId))
        .get();
      if (row === undefined) {
        return yield* Effect.fail(new Error("Project not found"));
      }
      return { project: toProject(row) };
    });

  /** The configured project a session belongs to, for records that still hold an old project id. */
  const getProjectIdOfSession = (sessionId: string): Effect.Effect<string | null> =>
    Effect.sync(
      () =>
        db
          .select({ configuredProjectId: sessions.configuredProjectId })
          .from(sessions)
          .where(eq(sessions.id, sessionId))
          .get()?.configuredProjectId ?? null,
    );

  const getProjects = () =>
    Effect.sync(() => {
      const rows = db
        .select()
        .from(configuredProjects)
        .orderBy(desc(configuredProjects.lastActivityMs))
        .all();
      const projectsList: Project[] = rows.map(toProject);
      return { projects: projectsList };
    });

  /** What the chat side needs of one session: its project, title, transcript and last entry. */
  const getChatSession = (sessionId: string) =>
    Effect.sync(() => {
      const row = db.select().from(sessions).where(eq(sessions.id, sessionId)).get();
      return row === undefined ? null : chatSessionOf(row);
    });

  /** `getChatSession` for many sessions at once, by id; a session the index lacks is left out. */
  const getChatSessions = (sessionIds: readonly string[]) =>
    Effect.sync(() => {
      const found = new Map<string, NonNullable<ReturnType<typeof chatSessionOf>>>();
      // SQLite caps the variables of one statement, so the ids go in chunks.
      for (let i = 0; i < sessionIds.length; i += 500) {
        const chunk = sessionIds.slice(i, i + 500);
        for (const row of db.select().from(sessions).where(inArray(sessions.id, chunk)).all()) {
          const session = chatSessionOf(row);
          if (session !== null) found.set(row.id, session);
        }
      }
      return found;
    });

  return {
    getChatSession,
    getChatSessions,
    getProjectIdOfSession,
    getProject,
    getProjects,
  };
});

export type IProjectRepository = InferEffect<typeof LayerImpl>;
export class ProjectRepository extends Context.Tag("ProjectRepository")<
  ProjectRepository,
  IProjectRepository
>() {
  static Live = Layer.effect(this, LayerImpl);
}
