import { zValidator } from "@hono/zod-validator";
import { Effect } from "effect";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import {
  type ProjectNotFoundError,
  type SessionNotFoundError,
  SessionLocator,
} from "../../core/session/services/SessionLocator.ts";
import { TasksController } from "../../core/tasks/presentation/TasksController.ts";
import { TaskCreateSchema, TaskUpdateSchema } from "../../core/tasks/schema.ts";
import { effectToResponse } from "../../lib/effect/toEffectResponse.ts";
import type { HonoContext } from "../app.ts";
import { getHonoRuntime } from "../runtime.ts";

/** The transcript folder tasks live beside: the session's when one is named, else the project's. */
const taskDirOf = (projectId: string, sessionId: string | undefined) =>
  Effect.gen(function* () {
    const locator = yield* SessionLocator;
    const dir: Effect.Effect<string, SessionNotFoundError | ProjectNotFoundError> =
      sessionId !== undefined && sessionId !== ""
        ? Effect.map(locator.locate(projectId, sessionId), (l) => l.transcriptDir)
        : locator.projectDir(projectId);
    return yield* dir.pipe(Effect.orElseSucceed(() => null));
  });

const tasksRoutes = Effect.gen(function* () {
  const tasksController = yield* TasksController;
  const runtime = yield* getHonoRuntime;

  return new Hono<HonoContext>()
    .get(
      "/",
      zValidator(
        "query",
        z.object({
          projectId: z.string(),
          sessionId: z.string().optional(),
        }),
      ),
      async (c) => {
        const { projectId, sessionId } = c.req.valid("query");
        const projectPath = await Effect.runPromise(
          taskDirOf(projectId, sessionId).pipe(Effect.provide(runtime)),
        );
        if (projectPath === null) {
          throw new HTTPException(404, { message: "Project or session not found" });
        }

        const status = 200 as const;

        const response = await effectToResponse(
          c,
          tasksController.listTasks(projectPath, sessionId).pipe(
            Effect.map((tasks) => ({
              status,
              response: tasks,
            })),
            Effect.provide(runtime),
          ),
        );
        return response;
      },
    )
    .post(
      "/",
      zValidator(
        "query",
        z.object({
          projectId: z.string(),
          sessionId: z.string().optional(),
        }),
      ),
      zValidator("json", TaskCreateSchema),
      async (c) => {
        const { projectId, sessionId } = c.req.valid("query");
        const body = c.req.valid("json");
        const projectPath = await Effect.runPromise(
          taskDirOf(projectId, sessionId).pipe(Effect.provide(runtime)),
        );
        if (projectPath === null) {
          throw new HTTPException(404, { message: "Project or session not found" });
        }

        const status = 200 as const;

        const response = await effectToResponse(
          c,
          tasksController.createTask(projectPath, body, sessionId).pipe(
            Effect.map((task) => ({
              status,
              response: task,
            })),
            Effect.provide(runtime),
          ),
        );
        return response;
      },
    )
    .patch(
      "/:taskId",
      zValidator(
        "query",
        z.object({
          projectId: z.string(),
          sessionId: z.string().optional(),
        }),
      ),
      zValidator("json", TaskUpdateSchema.omit({ taskId: true })),
      async (c) => {
        const { taskId } = c.req.param();
        const { projectId, sessionId } = c.req.valid("query");
        const body = c.req.valid("json");
        const projectPath = await Effect.runPromise(
          taskDirOf(projectId, sessionId).pipe(Effect.provide(runtime)),
        );
        if (projectPath === null) {
          throw new HTTPException(404, { message: "Project or session not found" });
        }

        const status = 200 as const;

        const response = await effectToResponse(
          c,
          tasksController.updateTask(projectPath, { ...body, taskId }, sessionId).pipe(
            Effect.map((task) => ({
              status,
              response: task,
            })),
            Effect.provide(runtime),
          ),
        );
        return response;
      },
    );
});

export { tasksRoutes };
