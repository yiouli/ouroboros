import { Effect, Layer } from "effect";
import { ProjectRepository } from "../../server/core/project/infrastructure/ProjectRepository";

export const testProjectRepositoryLayer = (options?: {
  projects?: Array<{
    id: string;
    claudeProjectPath: string;
    lastModifiedAt: Date;
    meta: {
      projectName: string | null;
      projectPath: string | null;
      sessionCount: number;
    };
  }>;
  /** Each session's project, for `getProjectIdOfSession`. */
  sessionProjects?: ReadonlyMap<string, string>;
}) => {
  const { projects = [], sessionProjects = new Map<string, string>() } = options ?? {};

  return Layer.mock(ProjectRepository, {
    getProjects: () => Effect.succeed({ projects }),
    getProjectIdOfSession: (sessionId) => Effect.succeed(sessionProjects.get(sessionId) ?? null),
    getProject: (projectId) =>
      Effect.sync(() => {
        const project = projects.find((p) => p.id === projectId);
        if (!project) {
          throw new Error("Project not found");
        }
        return {
          project: project,
        };
      }),
  });
};
