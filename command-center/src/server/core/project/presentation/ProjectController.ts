import { FileSystem, Path } from "@effect/platform";
import { Context, Effect, Layer } from "effect";
import type { ControllerResponse } from "../../../lib/effect/toEffectResponse.ts";
import type { InferEffect } from "../../../lib/effect/types.ts";
import { ChatBridge } from "../../chat/ChatBridge.ts";
import { ClaudeCodeLifeCycleService } from "../../claude-code/services/ClaudeCodeLifeCycleService.ts";
import { projectReader } from "../../project-pages/ProjectReader.ts";
import { SyncService } from "../../sync/services/SyncService.ts";
import { ProjectRepository } from "../infrastructure/ProjectRepository.ts";

const LayerImpl = Effect.gen(function* () {
  const projectRepository = yield* ProjectRepository;
  const claudeCodeLifeCycleService = yield* ClaudeCodeLifeCycleService;
  const syncService = yield* SyncService;
  const chatBridge = yield* ChatBridge;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const getProjects = () =>
    Effect.gen(function* () {
      const { projects } = yield* projectRepository.getProjects();
      return {
        status: 200,
        response: { projects },
      } as const satisfies ControllerResponse;
    });

  const getProject = (projectId: string) =>
    Effect.gen(function* () {
      const { project } = yield* projectRepository.getProject(projectId);
      return { status: 200, response: { project } } as const satisfies ControllerResponse;
    });

  /**
   * A project's work as the direct messages list it (GH-1143): its builds in progress and the
   * sessions the command center ran in no build, from the supervisor's latest snapshot. Both lists
   * are empty while the supervisor has no snapshot.
   */
  const getOverview = (projectId: string) =>
    Effect.gen(function* () {
      const { project } = yield* projectRepository.getProject(projectId);
      const dir = project.meta.projectPath ?? project.claudeProjectPath;
      return {
        status: 200,
        response: chatBridge.projectOverview(dir) ?? { builds: [], sessions: [] },
      } as const satisfies ControllerResponse;
    });

  const createProject = (options: { projectPath: string }) =>
    Effect.gen(function* () {
      const { projectPath } = options;

      // Projects come from the settings: a session started outside every one would be hidden.
      const projectId = yield* syncService.projectOfCwd(projectPath);
      if (projectId === null) {
        return {
          status: 400,
          response: { error: "The folder is not inside a configured project" },
        } as const satisfies ControllerResponse;
      }

      // Check if CLAUDE.md exists in the project directory
      const claudeMdPath = path.join(projectPath, "CLAUDE.md");
      const claudeMdExists = yield* fileSystem.exists(claudeMdPath);

      const result = yield* claudeCodeLifeCycleService.startSessionProcess({
        projectId,
        cwd: projectPath,
        sessionId: crypto.randomUUID(),
        resume: false,
        input: {
          text: claudeMdExists ? "describe this project" : "/init",
        },
      });

      const { sessionId } = result;

      return {
        status: 201,
        response: {
          projectId,
          sessionId,
        },
      } as const satisfies ControllerResponse;
    });

  /**
   * Project pages (design, Project pages): the project's context and work records, read through ob, read-only.
   */
  const reader = projectReader();

  const readPage = <T extends object>(projectId: string, read: (dir: string) => Promise<T>) =>
    Effect.gen(function* () {
      const { project } = yield* projectRepository.getProject(projectId);
      const dir = project.meta.projectPath;
      if (dir === null)
        return {
          status: 404,
          response: { error: "This project has no folder on this machine" },
        } as const satisfies ControllerResponse;
      const result = yield* Effect.either(
        Effect.tryPromise({ try: () => read(dir), catch: (error) => error }),
      );
      if (result._tag === "Right")
        return {
          status: 200,
          response: { data: result.right },
        } as const satisfies ControllerResponse;
      const error = result.left;
      return {
        status: 502,
        response: { error: error instanceof Error ? error.message : String(error) },
      } as const satisfies ControllerResponse;
    });

  const getContextGraph = (projectId: string) => readPage(projectId, (dir) => reader.graph(dir));
  const getWork = (projectId: string) =>
    readPage(projectId, async (dir) => ({ records: await reader.work(dir) }));

  return {
    getProjects,
    getProject,
    getOverview,
    createProject,
    getContextGraph,
    getWork,
  };
});

export type IProjectController = InferEffect<typeof LayerImpl>;
export class ProjectController extends Context.Tag("ProjectController")<
  ProjectController,
  IProjectController
>() {
  static Live = Layer.effect(this, LayerImpl);
}
