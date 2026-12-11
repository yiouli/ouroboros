/* oxlint-disable no-restricted-imports */
/* Exception: the admin token is a file the service writes for the operator's own user. */
import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  defaultConfigPath,
  type ProjectRequest,
  setupProject,
  statePaths,
} from "@pixie/command-center-relay";
import { Effect, Runtime } from "effect";
import { Hono } from "hono";
import { z } from "zod";
import { readBuildInfo } from "../../core/chat/buildInfo.ts";
import { ChatBridge } from "../../core/chat/ChatBridge.ts";
import { SessionRunnerService } from "../../core/runner/SessionRunnerService.ts";
import { InitializeService } from "../initialize.ts";

// Remove first: the plain form would take a removal too, dropping its `remove`.
const requestSchema = z.union([
  z.object({ dir: z.string(), remove: z.literal(true) }),
  z.object({ dir: z.string() }),
]);

const sameToken = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * The chat side's local endpoints: `GET /status`, which `command-center setup verify` and `command-center doctor`
 * read, and `POST /projects`, which `setup project` calls (design §7.1). It sits outside the web app's password
 * check and takes the admin token the Slack side writes to the state folder at each start.
 */
export const chatRoutes = (
  deps: {
    /** Where the build stamp is: beside the bundle this module is built into (design §7.3). */
    buildDir?: string;
  } = {},
) =>
  Effect.gen(function* () {
    const chatBridge = yield* ChatBridge;
    const runner = yield* SessionRunnerService;
    const initialize = yield* InitializeService;
    const runtime = yield* Effect.runtime<never>();
    // Read once: the build this process loaded, which a rebuild on disk doesn't change.
    const build = readBuildInfo(deps.buildDir ?? dirname(fileURLToPath(import.meta.url)));

    return new Hono()
      .get("/status", (c) => {
        // Unauthenticated, like the web app on localhost: `command-center setup verify` and `command-center doctor` read it.
        const s = chatBridge.status();
        return c.json(
          s.connected
            ? {
                connected: true,
                bot_user_id: s.botUserId,
                ...(s.botHandle === undefined ? {} : { bot_handle: s.botHandle }),
                build,
                activity: runner.activity(),
              }
            : { connected: false, build, activity: runner.activity() },
        );
      })
      .post("/projects", async (c) => {
        const stateDir = chatBridge.adminStateDir();
        if (stateDir === null)
          return c.json(
            {
              ok: false,
              error: "starting",
              detail:
                "the service is running but its Slack side isn't connected yet: wait with `setup verify --wait 120`, then try again",
            },
            503,
          );
        let expected = "";
        try {
          expected = readFileSync(statePaths(stateDir).adminToken, "utf8").trim();
        } catch {
          // No token file: nobody can authenticate.
        }
        const given = c.req.header("authorization")?.replace(/^Bearer /, "") ?? "";
        if (expected === "" || !sameToken(given, expected))
          return c.json(
            { ok: false, error: "not_authorized", detail: "the admin token is missing or wrong" },
            401,
          );
        const parsed = requestSchema.safeParse(await c.req.json().catch(() => null));
        if (!parsed.success)
          return c.json(
            {
              ok: false,
              error: "invalid_input",
              detail: "expected { dir } or { dir, remove: true }",
            },
            400,
          );
        const request: ProjectRequest = parsed.data;
        const answer = setupProject(request, {
          settingsPath: defaultConfigPath(),
          // The reload's pass over every transcript folder can take minutes, so the answer doesn't wait for it.
          applied: () => Runtime.runFork(runtime)(initialize.reloadSettings()),
        });
        return c.json(answer, answer.ok ? 200 : 409);
      });
  });
