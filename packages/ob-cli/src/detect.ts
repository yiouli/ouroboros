/**
 * Deterministic detectors that bootstrap a profile from what the repo already says
 * (docs/ouroboros/implementation.md section 9.4). Each one reads files, git or gh and returns field values. Nothing here asks
 * a model, and nothing fills a never-guess field. Every detected value is written as unconfirmed.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

export type Run = (cmd: string, args: string[], cwd: string) => string | undefined;

export const defaultRun: Run = (cmd, args, cwd) => {
  try {
    return execFileSync(cmd, args, { cwd, stdio: ["ignore", "pipe", "ignore"], timeout: 20_000 }).toString().trim();
  } catch {
    return undefined;
  }
};

export interface DetectContext { root: string; run: Run }
export type Detector = (ctx: DetectContext) => Record<string, unknown>;

const readJson = (p: string): Record<string, unknown> | undefined => {
  try { return JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>; } catch { return undefined; }
};
const read = (p: string): string | undefined => (existsSync(p) ? readFileSync(p, "utf8") : undefined);
const pkg = (root: string) => readJson(join(root, "package.json"));

export const DETECTORS: Record<string, Detector> = {
  "project-name": ({ root }) => {
    const name = (pkg(root)?.name as string | undefined)?.replace(/^@[^/]+\//, "") ?? read(join(root, "pyproject.toml"))?.match(/^name\s*=\s*"([^"]+)"/m)?.[1] ?? basename(root);
    return { "project.name": name };
  },

  "github-repo": (ctx) => {
    const url = ctx.run("git", ["remote", "get-url", "origin"], ctx.root);
    const m = url?.match(/github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/);
    return m ? { "project.repo": m[1] } : {};
  },

  "default-branch": (ctx) => {
    const head = ctx.run("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], ctx.root)?.replace(/^origin\//, "");
    if (head) return { "source_control.trunk": head };
    for (const b of ["main", "master", "trunk", "dev"]) if (ctx.run("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${b}`], ctx.root) !== undefined) return { "source_control.trunk": b };
    return {};
  },

};
