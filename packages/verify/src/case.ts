/**
 * A case: one claim about the product, how to run it and what it must show
 * (docs/ouroboros/implementation.md, section 12.3; every field is defined in
 * docs/ouroboros/catalog-reference.md). These are the words a case file and a component's targets
 * are written in, and the catalog's reader in the engine validates against the same lists.
 */
import type { EvidenceKind } from "./run.js";

export const CASE_SCHEMA = "ouroboros/case@1";
export const TIERS = ["logic", "interface", "system", "live"] as const;
export const MODES = ["deterministic", "agentic"] as const;
export const TARGET_KINDS = ["worktree", "process", "environment", "url"] as const;
export const BLOCKER_KINDS = ["permission", "tool", "provider", "secret"] as const;
export const LEVELS = ["change", "checkpoint", "merge", "scheduled"] as const;
export type Tier = (typeof TIERS)[number];
export type Mode = (typeof MODES)[number];
export type TargetKind = (typeof TARGET_KINDS)[number];
export type BlockerKind = (typeof BLOCKER_KINDS)[number];
export type Level = (typeof LEVELS)[number];

/** Each core runner and the block it reads: `run` for a runner of one action, `steps` for one of many. */
export const CORE_RUNNERS: Record<string, "run" | "steps"> = {
  command: "run", http: "run", browser: "run", timeline: "steps", eval: "run", bench: "run", profile: "run", agent: "steps",
};

/** The core drivers, which an `agent` case may use when its first step names none. */
export const CORE_DRIVERS = ["command", "http", "browser", "file", "log"] as const;

/** A component or case id: lower-case letters, digits and dashes, starting with a letter or a digit. */
export const ID = /^[a-z0-9][a-z0-9-]*$/;

export interface CaseDef {
  schema: typeof CASE_SCHEMA;
  id: string;
  /** The claim, with the state it ends on. */
  title: string;
  component: string;
  tier: Tier;
  /** Default `deterministic`. */
  mode?: Mode;
  /** A core runner, or one an extension describes. */
  runner: string;
  /** A key of the component's targets; default `worktree`. */
  target?: string;
  /** Default: placed from its measured duration. */
  level?: Level;
  /** Keys of the profile's `verification.resources` the run holds while it runs. */
  uses?: string[];
  settings?: Record<string, string | number | boolean>;
  /** The runner's block, for a runner of one action. */
  run?: Record<string, unknown>;
  /** The runner's block, for a runner of many steps. */
  steps?: StepDef[];
  capture?: CaptureDef[];
  blocker?: { kind: BlockerKind; detail: string };
}
export interface StepDef {
  id: string;
  do?: DriverCall;
  expect?: DriverCall;
  never?: DriverCall;
  within?: string;
  during?: string;
  save?: Record<string, string>;
  capture?: EvidenceKind[];
  /** On the first step of an `agent` case: the drivers the agent may use. */
  drivers?: string[];
}
/** One key, the driver's name, and the call under it. */
export type DriverCall = Record<string, unknown>;
export interface CaptureDef { kind: EvidenceKind; path: string; publish?: boolean }

/**
 * The drivers a case's steps go through: for an `agent` case the ones its first step lists, every
 * core driver when it lists none; for any other case the driver each step's call names.
 */
export function caseDrivers(c: Pick<CaseDef, "runner" | "steps">): string[] {
  const steps = Array.isArray(c.steps) ? c.steps : [];
  if (c.runner === "agent") {
    const listed = steps[0]?.drivers;
    return Array.isArray(listed) ? listed.filter((d): d is string => typeof d === "string") : [...CORE_DRIVERS];
  }
  const out = new Set<string>();
  for (const step of steps) {
    for (const kind of ["do", "expect", "never"] as const) {
      const call = step?.[kind];
      if (call && typeof call === "object" && !Array.isArray(call)) for (const name of Object.keys(call)) out.add(name);
    }
  }
  return [...out];
}

/** A duration as the catalog writes it, `500ms`, `30s`, `5m` or `2h`, in milliseconds; null when it is not one. */
export function durationMs(text: unknown): number | null {
  if (typeof text === "number" && Number.isFinite(text) && text >= 0) return text;
  if (typeof text !== "string") return null;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h)\s*$/.exec(text);
  if (!m) return null;
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[m[2] as "ms" | "s" | "m" | "h"];
  return Math.round(Number(m[1]) * unit);
}
