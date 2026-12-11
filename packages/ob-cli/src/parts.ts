/**
 * Which unit of the project a path belongs to (docs/profile-schema, "Version 6: units and checks"):
 * `ob part list`, `ob part of` and `ob part checks`. A path belongs to the first unit whose globs match
 * it, and to `project` when none does. The commands keep the name part until units replace it
 * everywhere (docs/ob-hello/redesign-gaps.md, G11).
 */
import { isAbsolute, relative } from "node:path";
import { globRegex } from "./glob.js";
import { UNCONFIRMED_MARK } from "./context.js";
import { getPath, partLeaves } from "./profile.js";

type Values = Record<string, unknown>;
type Tree = Record<string, unknown>;

export interface PartRow { name: string; paths: string[] }

/** The name `ob part of` gives a path no unit holds. */
export const PROJECT = "project";

const isTree = (v: unknown): v is Tree => typeof v === "object" && v !== null && !Array.isArray(v);
/** The profile's units by name, the topic's notes left out. */
export const unitsOf = (values: Values): Record<string, Tree> =>
  Object.fromEntries(Object.entries(isTree(values.units) ? values.units : {}).filter(([n, u]) => n !== "notes" && isTree(u))) as Record<string, Tree>;

/** Each unit in profile order. */
export function partList(values: Values): PartRow[] {
  return Object.entries(unitsOf(values)).map(([name, u]) => ({ name, paths: Array.isArray(u.paths) ? (u.paths as string[]) : [] }));
}

/** A path as the units' globs read it: relative to the repo root, without a leading ./ */
export function repoPath(path: string, root: string): string {
  return (isAbsolute(path) ? relative(root, path) : path).replace(/^(\.\/)+/, "");
}

/** The name of the first unit whose globs match the repo-relative path, or `project`. */
export function partOf(path: string, values: Values): string {
  for (const { name, paths } of partList(values)) if (paths.some((g) => globRegex(g).test(path))) return name;
  return PROJECT;
}

/** A unit's settings for `ob part checks`: each one it sets but its paths, by its path inside the unit. */
export interface PartChecks {
  part: string;
  settings: Record<string, unknown>;
  /** The settings among them that were detected and nobody confirmed. */
  unconfirmed: string[];
}

/** The settings of the unit a path belongs to (run, deploy and observe) as the profile holds them. */
export function partChecks(path: string, values: Values, unconfirmed: ReadonlySet<string> = new Set()): PartChecks {
  const part = partOf(path, values);
  const unit = unitsOf(values)[part] ?? {};
  const leaves = partLeaves(unit).filter((l) => l !== "paths");
  return {
    part,
    settings: Object.fromEntries(leaves.map((l) => [l, getPath(unit, l)])),
    unconfirmed: leaves.filter((l) => unconfirmed.has(`units.${part}.${l}`)),
  };
}

const showValue = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));

export function renderPartChecks(c: PartChecks): string {
  const lines = Object.entries(c.settings).map(([leaf, v]) => `${leaf}  ${showValue(v)}  (units.${c.part}.${leaf})${c.unconfirmed.includes(leaf) ? UNCONFIRMED_MARK : ""}`);
  return [`part  ${c.part}`, ...(lines.length ? lines : ["nothing set"])].join("\n");
}

export const PART_USAGE = `ob part <command>             the project's units (units.<name>): what ships on its own, each with its paths and settings
  list [--json]               each unit: name and paths
  of <path> [--json]          the unit a repo-relative path belongs to (the first whose globs match), or "project"
  checks <path> [--json]      that unit's settings, each by its path inside the unit: run.setup, run.build,
                              run.launch, run.ready.*, deploy.check, observe.*;
                              a value nobody confirmed is marked UNCONFIRMED (--json: listed under "unconfirmed")`;

export interface PartIo { out: (s: string) => void; err: (s: string) => void }

/** `ob part <list|of|checks>`; returns the exit code. */
export function partCommand(cmd: string | undefined, rest: string[], values: Values, root: string, io: PartIo, unconfirmed: ReadonlySet<string> = new Set()): number {
  const json = rest.includes("--json");
  const args = rest.filter((a) => a !== "--json");
  if (cmd === "list" && !args.length) {
    const rows = partList(values);
    io.out(json ? JSON.stringify(rows, null, 2) : rows.map((r) => `${r.name}  ${r.paths.join(", ")}`).join("\n"));
    return 0;
  }
  if ((cmd === "of" || cmd === "checks") && args.length === 1) {
    const path = repoPath(args[0]!, root);
    if (cmd === "of") {
      const part = partOf(path, values);
      io.out(json ? JSON.stringify({ path, part }) : part);
      return 0;
    }
    const c = partChecks(path, values, unconfirmed);
    io.out(json ? JSON.stringify(c, null, 2) : renderPartChecks(c));
    return 0;
  }
  io.err(PART_USAGE);
  return 64;
}
