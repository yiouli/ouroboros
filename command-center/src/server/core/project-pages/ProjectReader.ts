/* oxlint-disable no-restricted-imports */
/* Exception: like the supervisor, the project pages run ob as a child process and read its database. */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { defaultStateDir } from "@pixie/command-center-relay";
import { z } from "zod";
import { loadSupervisorSettings, obCommand } from "../supervisor/settings.ts";
import { obCommands, runOb } from "../supervisor/Snapshot.ts";
import { SupervisorDb } from "../supervisor/SupervisorDb.ts";

const graphSchema = z.object({ url: z.string() });

/** A read ob couldn't answer; the route answers it with 502 and its message. */
export class ObReadError extends Error {}

const parse = <T>(schema: z.ZodType<T>, stdout: string, what: string): T => {
  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch {
    throw new ObReadError(`${what} printed no JSON`);
  }
  const result = schema.safeParse(json);
  if (!result.success)
    throw new ObReadError(`${what} printed unexpected JSON: ${result.error.message}`);
  return result.data;
};

const failed = (what: string) => (error: unknown) => {
  if (error instanceof ObReadError) throw error;
  throw new ObReadError(
    `ob couldn't read ${what}: ${error instanceof Error ? error.message : String(error)}`,
  );
};

export type ProjectReaderDeps = { ob: () => string; env: NodeJS.ProcessEnv; stateDir: string };

const defaults = (): ProjectReaderDeps => {
  const stateDir = defaultStateDir();
  return {
    ob: () => obCommand(loadSupervisorSettings(stateDir).settings),
    // oxlint-disable-next-line node/no-process-env -- ob runs with the command center's environment
    env: process.env,
    stateDir,
  };
};

/** Reads where a project's context graph opens in Neo4j Browser, and its work records, through the ob beside the command center (design, Project pages). */
export const projectReader = (deps: ProjectReaderDeps = defaults()) => {
  const graph = async (dir: string) =>
    parse(
      graphSchema,
      await runOb(deps.ob(), ["context", "browser"], dir, deps.env).catch(
        failed("the project's context graph"),
      ),
      "ob context browser",
    );

  const work = async (dir: string) => {
    const records = await obCommands(deps.ob, deps.env)
      .workList(dir)
      .catch(failed("the project's work records"));
    const dbFile = resolve(deps.stateDir, "supervisor.db");
    let snapshot = null;
    if (existsSync(dbFile)) {
      try {
        const db = SupervisorDb.open(dbFile);
        try {
          snapshot = db.loadSnapshot();
        } finally {
          db.close();
        }
      } catch {
        snapshot = null;
      }
    }
    return records.map((r) => {
      const prs = snapshot?.work[r.id]?.pullRequests ?? [];
      return {
        ...r,
        pullRequests: r.prs.map((url) => {
          const known = prs.find((p) => p.url === url);
          return known === undefined
            ? { url, state: null, draft: null, checks: null }
            : { url, state: known.state, draft: known.draft, checks: known.checks };
        }),
      };
    });
  };

  return { graph, work };
};
