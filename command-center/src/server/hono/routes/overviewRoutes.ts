import { Effect } from "effect";
import { Hono } from "hono";
import { ProjectController } from "../../core/project/presentation/ProjectController.ts";
import { effectToResponse } from "../../lib/effect/toEffectResponse.ts";
import type { HonoContext } from "../app.ts";
import { getHonoRuntime } from "../runtime.ts";

/**
 * A project's work list (GH-1143). It has its own prefix: the typed client drops routes once the
 * project prefix's schema grows past what the type checker resolves.
 */
const overviewRoutes = Effect.gen(function* () {
  const projectController = yield* ProjectController;
  const runtime = yield* getHonoRuntime;

  return new Hono<HonoContext>().get("/:projectId", async (c) => {
    const response = await effectToResponse(
      c,
      projectController.getOverview(c.req.param("projectId")).pipe(Effect.provide(runtime)),
    );
    return response;
  });
});

export { overviewRoutes };
