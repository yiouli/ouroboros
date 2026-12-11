import { zValidator } from "@hono/zod-validator";
import { Effect, Runtime } from "effect";
import { Hono } from "hono";
import { z } from "zod";
import { QueueService } from "../../core/queue/QueueService.ts";

/** The longest a long poll holds its connection, under common client and proxy timeouts. */
const MAX_WAIT_S = 25;

const askSchema = z.object({
  pid: z.number().int().positive(),
  label: z.string().min(1),
  repo: z.string(),
  session: z.string().optional(),
});

/** How long a long poll may wait, in seconds: none by default, at most MAX_WAIT_S. */
const waitSchema = z.object({
  wait: z.coerce.number().min(0).max(MAX_WAIT_S).default(0),
});

/**
 * The machine's shared-resource queue, which `ob queue run` and ob's own heavy steps call. Local and without the
 * web app's password, like `/api/chat/status`: a request's id goes only to its requester, and only that id can
 * wait on or release the request.
 */
export const queueRoutes = Effect.gen(function* () {
  const queue = yield* QueueService;
  const run = Runtime.runPromise(yield* Effect.runtime<never>());

  return new Hono()
    .get("/", async (c) => c.json(await run(queue.view())))
    .post("/requests", zValidator("json", askSchema), async (c) => {
      const { session, ...ask } = c.req.valid("json");
      return c.json(await run(queue.request({ ...ask, session: session ?? null })));
    })
    .get("/requests/:id", zValidator("query", waitSchema), async (c) => {
      const { wait } = c.req.valid("query");
      return c.json(await run(queue.wait(c.req.param("id"), wait)));
    })
    .delete("/requests/:id", async (c) => {
      await run(queue.release(c.req.param("id")));
      return c.json({ released: true });
    });
});
