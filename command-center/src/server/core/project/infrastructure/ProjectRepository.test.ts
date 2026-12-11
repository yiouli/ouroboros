import { it } from "@effect/vitest";
import { Effect } from "effect";
import { describe, expect } from "vitest";
import { makeDrizzleTestServiceLayer } from "../../../../testing/layers/testDrizzleServiceLayer.ts";
import { configuredProjects, projects, sessions } from "../../../lib/db/schema.ts";
import { ProjectRepository } from "./ProjectRepository.ts";

const configuredProject = (
  overrides: Partial<typeof configuredProjects.$inferInsert> & { id: string },
) => ({
  dir: `/work/${overrides.id}`,
  commonDir: `/work/${overrides.id}/.git`,
  mainWorktree: `/work/${overrides.id}`,
  name: overrides.id,
  sessionCount: 1,
  lastActivityMs: 0,
  ...overrides,
});

const layer = makeDrizzleTestServiceLayer((db) => {
  db.insert(configuredProjects)
    .values(configuredProject({ id: "gold", lastActivityMs: 100 }))
    .run();
  db.insert(configuredProjects)
    .values(
      configuredProject({
        id: "gnew",
        lastActivityMs: 200,
        commonDir: null,
        mainWorktree: null,
        sessionCount: 3,
      }),
    )
    .run();
  db.insert(projects)
    .values({ id: "folder", name: null, path: null, sessionCount: 0, dirMtimeMs: 0, syncedAt: 0 })
    .run();
  db.insert(sessions)
    .values({
      id: "s1",
      projectId: "folder",
      configuredProjectId: "gold",
      filePath: "/claude/projects/-work-gold/s1.jsonl",
      fileMtimeMs: 0,
      lastModifiedAt: "2026-10-25T00:00:00.000Z",
      syncedAt: 0,
    })
    .run();
  const typed: [string, number, number][] = [
    ["s2", 500, 1],
    ["s3", 300, 1],
    // A session left out of every list doesn't move the window.
    ["s4", 900, 0],
  ];
  for (const [id, lastTypedAtMs, listed] of typed)
    db.insert(sessions)
      .values({
        id,
        projectId: "folder",
        configuredProjectId: "gold",
        filePath: `/claude/projects/-work-gold/${id}.jsonl`,
        fileMtimeMs: 0,
        lastModifiedAt: "2026-10-25T00:00:00.000Z",
        syncedAt: 0,
        lastTypedAtMs,
        listed,
      })
      .run();
});

const run = <A, E>(f: (repo: ProjectRepository["Type"]) => Effect.Effect<A, E>) =>
  Effect.flatMap(ProjectRepository, f).pipe(
    Effect.provide(ProjectRepository.Live),
    Effect.provide(layer),
  );

describe("ProjectRepository", () => {
  it.live("describes a configured project by its folder and activity, in git or not", () =>
    Effect.gen(function* () {
      const { project } = yield* run((repo) => repo.getProject("gnew"));
      expect(project).toEqual({
        id: "gnew",
        claudeProjectPath: "/work/gnew",
        lastModifiedAt: new Date(200),
        meta: { projectName: "gnew", projectPath: "/work/gnew", sessionCount: 3 },
      });
    }),
  );

  it.live("fails for an id that names no configured project", () =>
    Effect.gen(function* () {
      const error = yield* run((repo) => repo.getProject("folder")).pipe(Effect.flip);
      expect(String(error)).toContain("Project not found");
    }),
  );

  it.live("lists configured projects, newest activity first", () =>
    Effect.gen(function* () {
      const { projects: list } = yield* run((repo) => repo.getProjects());
      expect(list.map((project) => project.id)).toEqual(["gnew", "gold"]);
    }),
  );

  it.live("maps a session to its configured project", () =>
    Effect.gen(function* () {
      expect(yield* run((repo) => repo.getProjectIdOfSession("s1"))).toBe("gold");
      expect(yield* run((repo) => repo.getProjectIdOfSession("missing"))).toBeNull();
    }),
  );
});
