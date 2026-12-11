/**
 * A target's manifest.json: its schema, loader, validator and the effective configuration layered
 * from engine defaults, the manifest and explicit overrides. Ported from eval-kit's manifest.mjs.
 *
 *   name        string   human name of the target
 *   kind        enum     instruction-adherence | skill-activation | skill-behavior | code-deterministic
 *   artifact    string?  the thing under test: @skills/<name>/FILE.md, or a path from the target dir
 *   samples     int?     samples per (scenario, condition)
 *   driver      enum     in-process | headless | deterministic
 *   scenarios   string?  scenarios file (default scenarios.json)
 *   grader      string?  grader module (default grade.mjs)
 *   model       string?  headless model override
 *   outputContract "standard"|"none"?  "none" when the scenarios define their own contract
 *   fixture, artifactInstall  (in-process) the fixture builder script and where the artifact goes
 *   blindDropFields string[]?  extra answer-key fields to strip
 *   teeth       { source: pre-change-file | mutant-cmd | baseline-vs-treatment | broken-flag,
 *                 baselineMax?, treatmentMin?, preChangeArtifact?, mutants? }
 */
import { join } from "node:path";
import { type CoreEnv, fileExists, readJson } from "./util.js";

export const KINDS = ["instruction-adherence", "skill-activation", "skill-behavior", "code-deterministic"] as const;
export const DRIVERS = ["in-process", "headless", "deterministic"] as const;
export const TEETH_SOURCES = ["pre-change-file", "mutant-cmd", "baseline-vs-treatment", "broken-flag"] as const;

export interface Manifest {
  name: string;
  kind: (typeof KINDS)[number];
  driver: (typeof DRIVERS)[number];
  artifact?: string;
  samples?: number;
  scenarios?: string;
  grader?: string;
  model?: string;
  outputContract?: "standard" | "none";
  fixture?: string;
  artifactInstall?: string;
  blindDropFields?: string[];
  teeth: { source: (typeof TEETH_SOURCES)[number]; baselineMax?: number; treatmentMin?: number; preChangeArtifact?: string; mutants?: string[] };
}

export function loadManifest(targetDir: string): Manifest {
  const path = join(targetDir, "manifest.json");
  if (!fileExists(path)) throw new Error(`no manifest.json in ${targetDir}`);
  const m = readJson(path);
  validateManifest(m, targetDir);
  return m as Manifest;
}

export function validateManifest(m: Partial<Manifest> & Record<string, unknown>, targetDir = "<target>"): true {
  const errs: string[] = [];
  if (!m.name || typeof m.name !== "string") errs.push("name must be a non-empty string");
  if (!KINDS.includes(m.kind as never)) errs.push(`kind must be one of ${KINDS.join(", ")}`);
  if (!DRIVERS.includes(m.driver as never)) errs.push(`driver must be one of ${DRIVERS.join(", ")}`);
  if (m.samples !== undefined && !(Number.isInteger(m.samples) && (m.samples as number) > 0)) errs.push("samples must be a positive integer when set");
  if (m.outputContract !== undefined && !["standard", "none"].includes(m.outputContract)) errs.push('outputContract must be "standard" or "none" when set');
  if (!m.teeth || typeof m.teeth !== "object") errs.push("teeth object is required");
  else if (!TEETH_SOURCES.includes(m.teeth.source)) errs.push(`teeth.source must be one of ${TEETH_SOURCES.join(", ")}`);
  if (m.teeth?.source === "baseline-vs-treatment" && m.driver !== "headless") errs.push("baseline-vs-treatment teeth needs the headless driver");
  if (m.teeth?.source === "pre-change-file" && !m.teeth.preChangeArtifact) errs.push("pre-change-file teeth needs teeth.preChangeArtifact");
  if (m.teeth?.source === "broken-flag" && m.kind !== "code-deterministic") errs.push("broken-flag teeth is only defined for code-deterministic targets");
  if (errs.length) throw new Error(`invalid manifest.json in ${targetDir}:\n  - ${errs.join("\n  - ")}`);
  return true;
}

export interface Config {
  samples: number;
  model: string;
  scenariosFile: string;
  graderFile: string;
  baselineMax: number;
  treatmentMin: number;
  blindDropFields: string[];
  timeoutSeconds: number;
  maxParallel: number;
  hangRetries: number;
  outputContract: "standard" | "none";
}

/** Engine defaults < manifest < explicit overrides (a --samples flag, say). */
export function effectiveConfig(manifest: Manifest, core: CoreEnv, overrides: { samples?: number | undefined; model?: string | undefined } = {}): Config {
  const num = (v: unknown, d: number) => { const n = Number(v); return v !== undefined && v !== "" && Number.isFinite(n) ? n : d; };
  return {
    samples: overrides.samples ?? manifest.samples ?? num(core.SAMPLES, 3),
    model: overrides.model ?? manifest.model ?? core.MODEL,
    scenariosFile: manifest.scenarios ?? "scenarios.json",
    graderFile: manifest.grader ?? "grade.mjs",
    baselineMax: num(manifest.teeth?.baselineMax, num(core.TEETH_BASELINE_MAX, 0.34)),
    treatmentMin: num(manifest.teeth?.treatmentMin, num(core.TEETH_TREATMENT_MIN, 0.67)),
    blindDropFields: [...String(core.BLIND_DROP_FIELDS ?? "").split(/\s+/).filter(Boolean), ...(manifest.blindDropFields ?? [])],
    timeoutSeconds: num(core.AGENT_TIMEOUT_SECONDS, 180),
    maxParallel: num(core.MAX_PARALLEL, 6),
    hangRetries: num(core.HANG_RETRIES, 1),
    outputContract: manifest.outputContract ?? "standard",
  };
}
