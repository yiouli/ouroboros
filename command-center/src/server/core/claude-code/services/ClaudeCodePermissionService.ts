import { eq } from "drizzle-orm";
import { Context, Deferred, Effect, Layer, Ref } from "effect";
import { ulid } from "ulid";
import type { PermissionRequest, PermissionResponse } from "../../../../types/permissions.ts";
import { DrizzleService } from "../../../lib/db/DrizzleService.ts";
import { configuredProjects } from "../../../lib/db/schema.ts";
import type { InferEffect } from "../../../lib/effect/types.ts";
import { EventBus } from "../../events/services/EventBus.ts";
import { getPermissionModeFallback } from "../functions/getPermissionModeFallback.ts";
import { matchAnyRule } from "../functions/permissionRule.ts";
import { SessionAllowlistRepository } from "../infrastructure/SessionAllowlistRepository.ts";
import type { PermissionMode } from "../models/streamMessage.ts";
import { ProjectSettingsService } from "./ProjectSettingsService.ts";

const LayerImpl = Effect.gen(function* () {
  const pendingPermissionRequestsRef = yield* Ref.make<Map<string, PermissionRequest>>(new Map());
  const deferredsRef = yield* Ref.make<Map<string, Deferred.Deferred<PermissionResponse, never>>>(
    new Map(),
  );
  const eventBus = yield* EventBus;
  const sessionAllowlistRepository = yield* SessionAllowlistRepository;
  const projectSettingsService = yield* ProjectSettingsService;
  const { db } = yield* DrizzleService;

  /** A configured project's folder, or null for an id no project in the settings has. */
  const resolveProjectCwd = (projectId: string): Effect.Effect<string | null> =>
    Effect.sync(
      () =>
        db
          .select({ dir: configuredProjects.dir })
          .from(configuredProjects)
          .where(eq(configuredProjects.id, projectId))
          .get()?.dir ?? null,
    );

  const waitPermissionResponse = (request: PermissionRequest) =>
    Effect.gen(function* () {
      const deferred = yield* Deferred.make<PermissionResponse, never>();

      yield* Ref.update(deferredsRef, (deferreds) => {
        const next = new Map(deferreds);
        next.set(request.id, deferred);
        return next;
      });

      yield* Ref.update(pendingPermissionRequestsRef, (requests) => {
        const next = new Map(requests);
        next.set(request.id, request);
        return next;
      });

      yield* eventBus.emit("permissionRequested", {
        permissionRequest: request,
      });

      const response = yield* Deferred.await(deferred);

      yield* Ref.update(pendingPermissionRequestsRef, (requests) => {
        const next = new Map(requests);
        next.delete(request.id);
        return next;
      });

      yield* Ref.update(deferredsRef, (deferreds) => {
        const next = new Map(deferreds);
        next.delete(request.id);
        return next;
      });

      return response;
    });

  /**
   * Decides a tool call the session's own permission settings ask about: allowed by the mode or a
   * saved rule, else put to the web app and the session's chat threads until someone answers.
   */
  const decide = (options: {
    /** The runner's request id, so an answer given elsewhere can close this one. */
    requestId?: string;
    turnId: string;
    projectId: string;
    permissionMode?: PermissionMode | undefined;
    sessionId: string;
    toolName: string;
    toolInput: Record<string, unknown>;
  }): Effect.Effect<{ allow: boolean }> =>
    Effect.gen(function* () {
      const { turnId, projectId, sessionId, toolName, toolInput } = options;
      const permissionMode = options.permissionMode ?? "default";
      const permissionModeFallback = getPermissionModeFallback(permissionMode);
      if (permissionModeFallback === "allow") return { allow: true };

      // Session grants still apply in dontAsk mode, but plan mode must remain read-only.
      if (permissionMode !== "plan") {
        const allowlist = yield* sessionAllowlistRepository.getAllowlist(sessionId);
        if (allowlist.length > 0) {
          const projectCwd = yield* resolveProjectCwd(projectId);
          if (projectCwd !== null && matchAnyRule(allowlist, toolName, toolInput, projectCwd))
            return { allow: true };
        }
      }
      if (permissionModeFallback === "deny") return { allow: false };

      const response = yield* waitPermissionResponse({
        id: options.requestId ?? ulid(),
        turnId,
        projectId,
        sessionId,
        toolName,
        toolInput,
        timestamp: Date.now(),
      });
      return { allow: response.decision === "allow" || response.decision === "always_allow" };
    });

  const respondToPermissionRequest = (response: PermissionResponse): Effect.Effect<void> =>
    Effect.gen(function* () {
      const deferreds = yield* Ref.get(deferredsRef);
      const deferred = deferreds.get(response.permissionRequestId);

      if (deferred !== undefined) {
        // Look up the sessionId before deleting from the map
        const pendingRequests = yield* Ref.get(pendingPermissionRequestsRef);
        const request = pendingRequests.get(response.permissionRequestId);

        // Handle always_allow: persist the rule, then resolve as "allow"
        if (
          response.decision === "always_allow" &&
          request !== undefined &&
          response.alwaysAllowRule !== undefined
        ) {
          const rule = response.alwaysAllowRule;

          if (response.alwaysAllowScope === "session") {
            yield* sessionAllowlistRepository.addRule(request.sessionId, rule);
          } else if (response.alwaysAllowScope === "project") {
            const projectPath = yield* resolveProjectCwd(request.projectId);
            if (projectPath !== null) {
              yield* projectSettingsService.addProjectPermissionRule(projectPath, rule).pipe(
                Effect.catchAll((error) =>
                  Effect.gen(function* () {
                    yield* Effect.logWarning(
                      `Failed to persist project permission rule, falling back to session: ${String(error)}`,
                    );
                    yield* sessionAllowlistRepository.addRule(request.sessionId, rule);
                  }),
                ),
              );
            } else {
              // Project path not found — fall back to session-level storage
              yield* sessionAllowlistRepository.addRule(request.sessionId, rule);
            }
          }
        }

        // Resolve the deferred — convert always_allow to allow for the SDK
        yield* Deferred.succeed(deferred, response);

        yield* Ref.update(pendingPermissionRequestsRef, (requests) => {
          const next = new Map(requests);
          next.delete(response.permissionRequestId);
          return next;
        });

        yield* Ref.update(deferredsRef, (ds) => {
          const next = new Map(ds);
          next.delete(response.permissionRequestId);
          return next;
        });

        if (request !== undefined) {
          yield* eventBus.emit("permissionResolved", {
            sessionId: request.sessionId,
          });
        }
      }
    });

  const cancelPendingRequests = (sessionId: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const pendingRequests = yield* Ref.get(pendingPermissionRequestsRef);
      const deferreds = yield* Ref.get(deferredsRef);

      const matchingRequestIds: string[] = [];
      for (const [id, request] of pendingRequests) {
        if (request.sessionId === sessionId) {
          matchingRequestIds.push(id);
          const deferred = deferreds.get(id);
          if (deferred !== undefined) {
            const denyResponse: PermissionResponse = {
              permissionRequestId: request.id,
              decision: "deny",
            };
            yield* Deferred.succeed(deferred, denyResponse);
          }
        }
      }

      if (matchingRequestIds.length > 0) {
        yield* Ref.update(pendingPermissionRequestsRef, (requests) => {
          const next = new Map(requests);
          for (const id of matchingRequestIds) {
            next.delete(id);
          }
          return next;
        });

        yield* Ref.update(deferredsRef, (ds) => {
          const next = new Map(ds);
          for (const id of matchingRequestIds) {
            next.delete(id);
          }
          return next;
        });
      }
    });

  const getPendingPermissionRequests = Effect.gen(function* () {
    const pendingRequests = yield* Ref.get(pendingPermissionRequestsRef);
    return [...pendingRequests.values()];
  });

  return {
    decide,
    respondToPermissionRequest,
    cancelPendingRequests,
    getPendingPermissionRequests,
  };
});

export type IClaudeCodePermissionService = InferEffect<typeof LayerImpl>;

export class ClaudeCodePermissionService extends Context.Tag("ClaudeCodePermissionService")<
  ClaudeCodePermissionService,
  IClaudeCodePermissionService
>() {
  static Live = Layer.effect(this, LayerImpl);
}
