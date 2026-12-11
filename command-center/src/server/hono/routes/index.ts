import { zValidator } from "@hono/zod-validator";
import { Effect, Runtime } from "effect";
import { setCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";
import packageJson from "../../../../package.json" with { type: "json" };
import { ChatBridge } from "../../core/chat/ChatBridge.ts";
import {
  CcvOptionsService,
  type CliOptions,
} from "../../core/platform/services/CcvOptionsService.ts";
import { EnvService } from "../../core/platform/services/EnvService.ts";
import { UserConfigService } from "../../core/platform/services/UserConfigService.ts";
import { runnerRoutes } from "../../core/runner/runnerRoutes.ts";
import { SessionRunnerService } from "../../core/runner/SessionRunnerService.ts";
import { agentRoutes } from "../../core/supervisor/AgentTools.ts";
import { userConfigSchema } from "../../lib/config/config.ts";
import type { HonoAppType, HonoContext } from "../app.ts";
import { InitializeService } from "../initialize.ts";
import { AuthMiddleware } from "../middleware/auth.middleware.ts";
import { createConfigMiddleware } from "../middleware/config.middleware.ts";
import { onShutdown } from "../onShutdown.ts";
import { getHonoRuntime } from "../runtime.ts";
import { authRoutes } from "./authRoutes.ts";
import { chatRoutes } from "./chatRoutes.ts";
import { claudeCodeRoutes } from "./claudeCodeRoutes.ts";
import { featureFlagRoutes } from "./featureFlagRoutes.ts";
import { fileSystemRoutes } from "./fileSystemRoutes.ts";
import { notificationRoutes } from "./notificationRoutes.ts";
import { overviewRoutes } from "./overviewRoutes.ts";
import { projectRoutes } from "./projectRoutes.ts";
import { queueRoutes } from "./queueRoutes.ts";
import { schedulerRoutes } from "./schedulerRoutes.ts";
import { sseRoutes } from "./sseRoutes.ts";
import { tasksRoutes } from "./tasksRoutes.ts";

const API_ONLY_ALLOWED_PREFIXES = [
  "/api/version",
  "/api/config",
  "/api/projects",
  "/api/claude-code",
  "/api/notifications",
  "/api/sse",
  // A session's approvals and questions, and setup's project endpoint, are API calls too.
  "/api/runner",
  "/api/chat",
  // Agents on this machine request the shared resource here.
  "/api/queue",
];

/** Whether `--api-only` serves a path: the API routes it lists, and nothing of the web app. */
export const apiOnlyAllows = (path: string): boolean =>
  API_ONLY_ALLOWED_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));

const createApiOnlyMiddleware = (apiOnly: boolean) =>
  createMiddleware<HonoContext>(async (c, next) => {
    if (apiOnly) {
      if (!apiOnlyAllows(c.req.path)) {
        return c.json({ error: "Not Found" }, 404);
      }
    }
    return next();
  });

export const routes = (app: HonoAppType, options: CliOptions) =>
  Effect.gen(function* () {
    const ccvOptionsService = yield* CcvOptionsService;
    yield* ccvOptionsService.loadCliOptions(options);

    const envService = yield* EnvService;
    const userConfigService = yield* UserConfigService;
    const initializeService = yield* InitializeService;
    const runner = yield* SessionRunnerService;
    const chatBridge = yield* ChatBridge;

    const { authRequiredMiddleware } = yield* AuthMiddleware;
    const apiOnly = (yield* ccvOptionsService.getCcvOptions("apiOnly")) === true;
    const basePath = yield* ccvOptionsService.getCcvOptions("basePath");
    const apiOnlyMiddleware = createApiOnlyMiddleware(apiOnly);

    const runtime = yield* getHonoRuntime;

    if ((yield* envService.getEnv("NEXT_PHASE")) !== "phase-production-build") {
      yield* initializeService.startInitialization();

      onShutdown(() => Runtime.runPromise(runtime)(initializeService.stopCleanup()));
    }

    return (
      app
        // middleware
        .use(createConfigMiddleware(basePath))
        .use(apiOnlyMiddleware)
        .use(async (c, next) => {
          await Runtime.runPromise(
            runtime,
            userConfigService.setUserConfig({
              ...c.get("userConfig"),
            }),
          );

          await next();
        })

        /**
         * Auth un-necessary Routes
         */
        .get("/api/version", (c) => {
          return c.json({
            version: packageJson.version,
          });
        })

        .route("/api/auth", yield* authRoutes)
        // Each claude -p process authenticates with its own token, not the web app's password.
        .route("/api/runner", runnerRoutes(runner))
        // The supervisor agents' tools take each agent process's own token, as /api/runner does (GH-1099).
        .route(
          "/api/supervisor",
          agentRoutes({
            sessionOfToken: (token) => runner.sessionOfToken(token),
            host: () => chatBridge.agentTools(),
          }),
        )
        // `setup project` authenticates with the admin token, not the web app's password.
        .route("/api/chat", yield* chatRoutes())
        // The shared-resource queue: agents on this machine call it, with no password, like /api/chat/status.
        .route("/api/queue", yield* queueRoutes)

        .use(authRequiredMiddleware)

        /**
         * Private Routes
         */
        .get("/api/config", (c) => {
          return c.json({
            config: c.get("userConfig"),
          });
        })
        .put("/api/config", zValidator("json", userConfigSchema), (c) => {
          const { ...config } = c.req.valid("json");

          setCookie(c, "ccv-config", JSON.stringify(config), { path: basePath });

          return c.json({
            config,
          });
        })

        // core routes
        .route("/api/projects", yield* projectRoutes)
        .route("/api/overview", yield* overviewRoutes)
        .route("/api/claude-code", yield* claudeCodeRoutes)
        .route("/api/scheduler", yield* schedulerRoutes)
        .route("/api/file-system", yield* fileSystemRoutes)
        .route("/api/feature-flags", yield* featureFlagRoutes)
        .route("/api/tasks", yield* tasksRoutes)
        .route("/api/notifications", yield* notificationRoutes)
        .route("/api/sse", yield* sseRoutes)
    );
  });

export type RouteType =
  ReturnType<typeof routes> extends Effect.Effect<infer A, unknown, unknown> ? A : never;
