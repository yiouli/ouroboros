import { Hono } from "hono";
import { z } from "zod";
import type { RunnerRequest, SessionRunner } from "./SessionRunner.ts";

/** Each long-poll stays under the plugin's 30 s fetch limit (design §13.3). */
const POLL_MS = 25_000;

const requestSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("permission"), tool: z.string(), input: z.unknown() }),
  z.object({
    kind: z.literal("question"),
    // AskUserQuestion's own input (design §13.3).
    questions: z.array(
      z.object({
        question: z.string(),
        header: z.string(),
        options: z.array(
          z.object({
            label: z.string(),
            description: z.string().default(""),
            preview: z.string().optional(),
          }),
        ),
        multiSelect: z.boolean().default(false),
      }),
    ),
  }),
]);

/** Modes that settle an ask without a person: auto mode's classifier, dontAsk's refusal. */
const MODES_THAT_DECIDE = new Set(["auto", "dontAsk"]);

const bearer = (header: string | undefined): string =>
  header?.startsWith("Bearer ") === true ? header.slice("Bearer ".length) : "";

/**
 * The local session API the command center plugin calls from inside each `claude -p` process. It
 * sits outside the web app's password check: each process authenticates with its own token.
 */
export const runnerRoutes = (runner: SessionRunner, o: { pollMs?: number } = {}) =>
  new Hono()
    .post("/requests", async (c) => {
      const token = bearer(c.req.header("authorization"));
      if (runner.sessionOfToken(token) === null)
        return c.json({ error: "unknown session token" }, 401);
      const parsed = requestSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success)
        return c.json({ error: "expected a permission or question request" }, 400);
      // In a mode that decides, as the process last confirmed it, the ask stays with the mode; while
      // a change is unconfirmed the mode is unknown and the ask goes to a person (design §13.3).
      const sessionId = runner.sessionOfToken(token);
      if (
        parsed.data.kind === "permission" &&
        sessionId !== null &&
        MODES_THAT_DECIDE.has(runner.confirmedMode(sessionId) ?? "")
      )
        return c.json({ decides: "mode" });
      const request: RunnerRequest =
        parsed.data.kind === "permission"
          ? { kind: "permission", tool: parsed.data.tool, input: parsed.data.input }
          : { kind: "question", questions: parsed.data.questions };
      const id = runner.openRequest(token, request);
      if (id === null) return c.json({ error: "unknown session token" }, 401);
      return c.json({ id });
    })
    .get("/requests/:id", async (c) => {
      const token = bearer(c.req.header("authorization"));
      const outcome = await runner.poll(token, c.req.param("id"), o.pollMs ?? POLL_MS);
      if (outcome === "unknown") return c.json({ error: "unknown request" }, 401);
      if (outcome === "gone") return c.json({ error: "the request was cancelled" }, 410);
      if (outcome === "pending") return c.json({ status: "pending" });
      return c.json({ status: "answered", answer: outcome });
    });
