import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { basename, sep } from "node:path";
import { loadSettings, type ProjectEntry, removeProject, statePaths, writeProject } from "../config.js";
import { type SetupError, SetupFailure } from "./result.js";

/** A folder's slug: its base name, lowercased, each run outside [a-z0-9] a `-`. */
export function slug(dir: string): string {
  const s = basename(dir)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return s === "" ? "project" : s;
}

const inside = (folder: string, top: string) => folder === top || folder.startsWith(top.endsWith(sep) ? top : top + sep);

/** A folder's repository (its common git directory) and its path from the top of its checkout, or null outside git. */
function placeOf(dir: string): { commonDir: string; subPath: string } | null {
  const r = spawnSync("git", ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"], { encoding: "utf8" });
  if (r.status !== 0) return null;
  const [commonDir, top] = r.stdout.trim().split("\n");
  if (!commonDir || !top) return null;
  const real = (p: string) => (existsSync(p) ? realpathSync(p) : p);
  const folder = real(dir);
  const root = real(top);
  return { commonDir: real(commonDir), subPath: folder === root ? "" : folder.slice(root.length + 1) };
}

/**
 * The project a folder already belongs to, the way the service counts sessions (design §6.2): a
 * project folder that is the folder or holds it, else the project at or above the same place in
 * another checkout of the same repository, as a linked worktree is. The deepest such project wins.
 */
export function containingProject<P extends ProjectEntry>(dir: string, projects: readonly P[]): P | undefined {
  let best: P | undefined;
  for (const p of projects) if (inside(dir, p.dir) && (best === undefined || p.dir.length > best.dir.length)) best = p;
  if (best !== undefined) return best;
  const here = placeOf(dir);
  if (here === null) return undefined;
  let depth = -1;
  for (const p of projects) {
    const there = existsSync(p.dir) ? placeOf(p.dir) : null;
    if (there === null || there.commonDir !== here.commonDir) continue;
    if (there.subPath !== "" && !inside(here.subPath, there.subPath)) continue;
    if (there.subPath.length > depth) [best, depth] = [p, there.subPath.length];
  }
  return best;
}

export type ProjectRequest = { dir: string } | { dir: string; remove: true };

export type ProjectAnswer =
  | { ok: false; error: "already_project"; detail: string; used_by: string }
  | { ok: true; dir: string }
  | { ok: true; removed: true };

/**
 * Project setup in the service (quiet-slack design): writes the folder to the settings as a project,
 * or removes it, and has the service apply them.
 */
export function setupProject(request: ProjectRequest, deps: { settingsPath: string; applied: () => void }): ProjectAnswer {
  if ("remove" in request) {
    removeProject(deps.settingsPath, request.dir);
    deps.applied();
    return { ok: true, removed: true };
  }
  // A worktree or a subfolder of a project is that project already: its sessions count there (CC-5).
  const settings = (() => {
    try {
      return loadSettings(deps.settingsPath).config.projects;
    } catch {
      return [];
    }
  })();
  const owner = containingProject(request.dir, settings);
  if (owner !== undefined && owner.dir !== request.dir)
    return { ok: false, error: "already_project", detail: `${request.dir} is part of the project at ${owner.dir}`, used_by: owner.dir };
  writeProject(deps.settingsPath, { dir: request.dir });
  deps.applied();
  return { ok: true, dir: request.dir };
}

/**
 * `setup project`: the command asks the running service on its local endpoint with the admin token,
 * and prints the answer: `not_running` when nothing answers, and `starting` while the service
 * answers but its chat side isn't up yet (design §7.1).
 */
export async function projectCommand(
  ctx: { stateDir: string; configPath: string },
  request: ProjectRequest,
  // A first project on a machine with many sessions can take the service a while to apply.
  opts: { timeoutMs?: number } = {},
): Promise<Record<string, unknown>> {
  const { readFileSync } = await import("node:fs");
  const { loadSettings } = await import("../config.js");
  if (!existsSync(request.dir)) throw new SetupFailure("invalid_input", `${request.dir} does not exist`);
  const dir = realpathSync(request.dir);
  const port = loadSettings(ctx.configPath).config.web.port;
  const tokenFile = statePaths(ctx.stateDir).adminToken;
  // The chat side writes the token when it starts, which a first start can take minutes to reach.
  if (!existsSync(tokenFile)) return (await answers(port)) ? starting() : notRunning(port);
  const token = readFileSync(tokenFile, "utf8").trim();
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${port}/api/chat/projects`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ ...request, dir }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 180_000),
    });
  } catch (err) {
    // A slow answer means the service is busy; anything else, that nothing answered.
    return err instanceof Error && err.name === "TimeoutError" ? slow() : notRunning(port);
  }
  const answer = (await res.json().catch(() => ({ ok: false, error: "command_failed", detail: `the service answered ${res.status}` }))) as Record<string, unknown>;
  if (answer["ok"] === true) return answer;
  throw new SetupFailure(String(answer["error"] ?? "command_failed") as SetupError, String(answer["detail"] ?? answer["error"]), answer);
}

/** Whether anything answers on the service's port. */
async function answers(port: number): Promise<boolean> {
  try {
    await fetch(`http://127.0.0.1:${port}/api/version`, { signal: AbortSignal.timeout(5_000) });
    return true;
  } catch {
    return false;
  }
}

function slow(): never {
  throw new SetupFailure("starting", "the command center took too long to answer, which it can while it applies the settings on a machine with many sessions: wait with `setup verify --wait 120`, then check with `setup slug --dir <dir>` before trying again");
}

function starting(): never {
  throw new SetupFailure("starting", "the command center is running but not connected to Slack yet, which a first start can take a few minutes to do: wait with `setup verify --wait 120`, then try again");
}

function notRunning(port: number): never {
  throw new SetupFailure("not_running", `the command center service is not answering on port ${port}: \`setup service install\` starts it`);
}

/** `setup slug`: the folder's slug, and its project when it is one already. */
export async function slugCommand(ctx: { configPath: string }, dir: string): Promise<Record<string, unknown>> {
  const real = existsSync(dir) ? realpathSync(dir) : dir;
  let project: { name: string; dir: string } | null = null;
  if (existsSync(ctx.configPath)) {
    // A worktree or a subfolder of a project is that project: `dir` says which folder it is set up in.
    const found = containingProject(real, loadSettings(ctx.configPath).config.projects);
    if (found) project = { name: found.name, dir: found.dir };
  }
  return { slug: slug(real), dir: real, project };
}
