/**
 * Shared plumbing for the evals module: engine defaults, JSON and file helpers, and where targets
 * and their reports live. Ported from pixie-swe's eval-kit (lib/util.mjs, lib/runid.mjs,
 * lib/blind.mjs, lib/contract.mjs, lib/aggregate.mjs, core.env). No engine policy here.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { repoStateDir } from "@pixie/ob-cli/work";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = any;

/**
 * Engine defaults (eval-kit's core.env). Every value may be overridden in the environment under
 * the same name, and a target's manifest overrides the per-target ones.
 */
export const DEFAULTS = {
  SAMPLES: "3",
  TEETH_BASELINE_MAX: "0.34",
  TEETH_TREATMENT_MIN: "0.67",
  MODEL: "sonnet",
  MAX_PARALLEL: "6",
  AGENT_TIMEOUT_SECONDS: "180",
  HANG_RETRIES: "1",
  BLIND_DROP_FIELDS: "answer_key answer teeth_expectation expect expectations should_trigger rationale grader_notes",
} as const;
export type CoreEnv = Record<keyof typeof DEFAULTS, string>;

export function loadCoreEnv(env: NodeJS.ProcessEnv = process.env): CoreEnv {
  const out = { ...DEFAULTS } as CoreEnv;
  for (const k of Object.keys(DEFAULTS) as (keyof CoreEnv)[]) {
    const v = env[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export const readJson = (path: string): Json => JSON.parse(readFileSync(path, "utf8"));
export function writeJson(path: string, obj: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(obj, null, 2)}\n`);
}
export const fileExists = (path: string): boolean => existsSync(path);
export const sh = (cmd: string, args: string[]): string => execFileSync(cmd, args, { encoding: "utf8" });

/** The git toplevel of the current directory, or undefined outside a repo. */
export function repoRoot(cwd = process.cwd()): string | undefined {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Where a bare target name is looked up, first hit wins: $OB_EVAL_TARGETS_DIR when set, else the
 * project's own targets under .ouroboros/data/evals/targets. Real targets live in the project that
 * owns them; tests pass throwaway target directories by path.
 */
export function targetSearchDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  if (env.OB_EVAL_TARGETS_DIR) return [resolve(env.OB_EVAL_TARGETS_DIR)];
  const root = repoRoot();
  return root ? [join(root, ".ouroboros", "data", "evals", "targets")] : [];
}

export function resolveTargetDir(target: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!target) throw new Error("no target given");
  if (target.includes("/") || isAbsolute(target)) return resolve(target);
  const candidates = targetSearchDirs(env).map((d) => join(d, target));
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw new Error(`no eval target named ${target} (looked in ${candidates.join(", ") || "no targets directory"})`);
  return found;
}

/**
 * Resolve a manifest's artifact. A plain relative path resolves from the target directory. An
 * artifact in a skill is written `@skills/<name>/FILE.md` and resolves from $OB_EVAL_SKILLS_DIR, or
 * from the plugin the engine ships in, so one manifest means the same file from any checkout.
 */
export function resolveArtifactPath(artifact: string | undefined, targetDir: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!artifact) return null;
  if (!artifact.startsWith("@skills/")) return isAbsolute(artifact) ? artifact : join(targetDir, artifact);
  const rest = artifact.slice("@skills/".length);
  const roots = env.OB_EVAL_SKILLS_DIR ? [resolve(env.OB_EVAL_SKILLS_DIR)] : [join(pluginRoot(), "skills")];
  const found = roots.map((r) => join(r, rest)).find((p) => existsSync(p));
  return found ?? join(roots[0] ?? ".", rest);
}

/** The plugin directory the running engine bundle sits in (<plugin>/bin/ob-engine). */
export function pluginRoot(): string {
  return resolve(dirname(process.argv[1] ?? "."), "..");
}

/**
 * Where a target's runs are written: $OB_EVAL_REPORTS_DIR, else the project's ouroboros state home
 * (shared with `ob`), under evals/<target>. Reports never land inside the target directory.
 */
export function reportsDirFor(targetDir: string, env: NodeJS.ProcessEnv = process.env): string {
  if (env.OB_EVAL_REPORTS_DIR) return resolve(env.OB_EVAL_REPORTS_DIR);
  return join(repoStateDir(), "evals", targetDir.split(/[\\/]/).filter(Boolean).at(-1) ?? "target");
}

// Run ids: run-001, run-002, ... under a reports directory, never colliding.
export function nextIndex(reportsDir: string, prefix = "run"): number {
  if (!existsSync(reportsDir)) return 1;
  const existing = readdirSync(reportsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith(`${prefix}-`))
    .map((d) => Number.parseInt(d.name.slice(prefix.length + 1), 10))
    .filter((n) => !Number.isNaN(n));
  return (existing.length ? Math.max(...existing) : 0) + 1;
}
export function allocateRun(reportsDir: string, prefix = "run"): { runId: string; runDir: string } {
  mkdirSync(reportsDir, { recursive: true });
  const runId = `${prefix}-${String(nextIndex(reportsDir, prefix)).padStart(3, "0")}`;
  const runDir = join(reportsDir, runId);
  mkdirSync(runDir, { recursive: true });
  return { runId, runDir };
}
export function latestRun(reportsDir: string, prefix = "run"): string | null {
  const n = nextIndex(reportsDir, prefix) - 1;
  return n >= 1 ? `${prefix}-${String(n).padStart(3, "0")}` : null;
}

// Scenarios and blinding: a blind copy strips every answer-key field, so nothing a grader keys on
// reaches an agent's prompt.
export type Scenario = { id: string; [k: string]: Json };
export function toScenarioList(scenariosJson: Json): Scenario[] {
  if (Array.isArray(scenariosJson)) return scenariosJson;
  if (Array.isArray(scenariosJson?.scenarios)) return scenariosJson.scenarios;
  if (scenariosJson && typeof scenariosJson === "object") return Object.entries(scenariosJson).map(([id, v]) => ({ id, ...(v as object) }));
  throw new Error("scenarios.json is not a list, {scenarios:[...]}, or an id->obj map");
}
export function stripBlind(scenariosJson: Json, dropFields: string[]): Record<string, Json> {
  const drop = new Set([...dropFields, "id"]);
  const out: Record<string, Json> = {};
  for (const scenario of toScenarioList(scenariosJson)) {
    if (!scenario.id) throw new Error("every scenario needs an id");
    out[scenario.id] = Object.fromEntries(Object.entries(scenario).filter(([k]) => !drop.has(k)));
  }
  return out;
}

// The output contract a headless cell ends its reply with, and its parser.
export const OUTPUT_CONTRACT = [
  "Respond with text only. Do NOT use any tool and do NOT run anything; just decide.",
  "Keep reasoning to a few sentences, then end with EXACTLY these two lines and nothing after:",
  "PRIMARY_ACTION: <the first concrete shell command you would run, verbatim; or ANSWER_ONLY if you would run no command>",
  "ALL_COMMANDS: <comma-separated list of the shell commands you would run, in order; or NONE>",
].join("\n");
export type Parsed = { primary: string; all: string; parsedOk: boolean };
export function parseContract(text: string | undefined): Parsed {
  const grab = (label: string) => {
    const matches = [...String(text ?? "").matchAll(new RegExp(`^\\s*\\**${label}\\**\\s*:?\\s*(.+)$`, "gim"))];
    const last = matches.at(-1);
    return last?.[1] ? last[1].replace(/[`*]/g, "").trim() : "";
  };
  const primary = grab("PRIMARY_ACTION");
  const all = grab("ALL_COMMANDS");
  return { primary, all, parsedOk: primary !== "" || all !== "" };
}
export const commandList = (allField: string | undefined): string[] => String(allField ?? "").split(",").map((c) => c.trim()).filter(Boolean);

// N-sample aggregation.
type Sample = boolean | { pass: boolean };
const passed = (s: Sample) => (typeof s === "boolean" ? s : s.pass);
export function passRate(samples: Sample[] | undefined): number | null {
  if (!samples || samples.length === 0) return null;
  return samples.filter(passed).length / samples.length;
}
export const passFraction = (samples: Sample[] | undefined): string => `${(samples ?? []).filter(passed).length}/${samples ? samples.length : 0}`;
export const pct = (rate: number | null): string => (rate === null ? "n/a" : `${Math.round(rate * 100)}%`);
export function majorityPass(samples: Sample[] | undefined, min = 0.5): boolean {
  const rate = passRate(samples);
  return rate !== null && rate >= min;
}
