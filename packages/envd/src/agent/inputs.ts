/**
 * What each step works from (design §5.4): the job's payload, which carries only the record's metadata, plus
 * what the executor derives itself: the generation's CompiledEnv, the source checkout, and the operator profile's
 * secret refs and approvals. The control plane never sends any of these.
 */
import type { CompiledEnv, SpecFs } from "@pixie/env-spec";
import { StepError, type EnvJobKind, type JobPayloads, type SecretRefs } from "../protocol/jobs.js";
import type { ProjectSettings } from "../protocol/profile.js";
import type { SourceSnapshot } from "../protocol/types.js";
import { scenarioHash } from "../gates.js";
import type { EnvCompiler } from "./compile.js";

export interface StepPayloads {
  provision: JobPayloads["provision"];
  sync: JobPayloads["sync"] & { compiled: CompiledEnv; source: SourceSnapshot; secrets: SecretRefs; compiledDir: string };
  build: JobPayloads["build"] & {
    compiled: CompiledEnv;
    /** The env's worktree and the tree it serves, which the build contexts are cut from (design §5.7, §9.4). */
    source: { worktree: string; treeId: string };
    /** What the operator profile holds for the project's builds: secret names and whether build_ssh_key is set. */
    held: { secrets: string[]; buildSshKey: boolean };
  };
  start: JobPayloads["start"] & { compiled: CompiledEnv };
  seed: JobPayloads["seed"] & { compiled: CompiledEnv };
  sleep: JobPayloads["sleep"];
  wake: JobPayloads["wake"];
  destroy: JobPayloads["destroy"] & { compiledDir: string | null };
  extend: JobPayloads["extend"];
  reset_data: JobPayloads["reset_data"] & { compiled: CompiledEnv };
  verify: Omit<JobPayloads["verify"], "checks" | "fingerprint"> & {
    compiled: CompiledEnv;
    scenarios: string[];
    specSha256: Record<string, string>;
    approvedSha256: Record<string, string>;
    fingerprint: JobPayloads["verify"]["fingerprint"] & { specDigest: string };
  };
  reap_scan: JobPayloads["reap_scan"];
}

export interface InputDeps {
  compiler: EnvCompiler;
  projects(): ProjectSettings[];
  specFs: SpecFs;
  layout(runtime: string, envId: string, worktree: string): { root: string; compiledDir: string };
}

export class StepInputs {
  constructor(private readonly deps: InputDeps) {}

  get specFs(): SpecFs {
    return this.deps.specFs;
  }

  project(name: string): ProjectSettings | undefined {
    return this.deps.projects().find((p) => p.name === name);
  }

  /** The step's input for a job; the payload itself for kinds that need nothing more. */
  async of<K extends EnvJobKind>(kind: K, envId: string, generation: number, payload: JobPayloads[K]): Promise<StepPayloads[K]> {
    const project = this.deps.projects().find((p) => p.name === (payload as JobPayloads["sync"]).project);
    const compiled = (fresh = false) => this.deps.compiler.get(envId, generation, payload as JobPayloads["sync"], { fresh });
    switch (kind) {
      case "sync": {
        const p = payload as JobPayloads["sync"];
        const { compiled: c, worktree } = await compiled(true);
        const source: SourceSnapshot = {
          worktree, treeId: p.source!.treeId, headSha: p.source!.headSha, dirty: p.source!.dirty, exclude: c.sync.exclude, shipIgnored: c.sync.shipIgnored,
        };
        return { ...p, compiled: c, source, secrets: project?.secrets ?? {}, compiledDir: this.deps.layout(p.runtime, envId, worktree).compiledDir } as unknown as StepPayloads[K];
      }
      case "build": {
        const { compiled: c, worktree } = await compiled();
        const p = payload as JobPayloads["build"];
        return {
          ...p, compiled: c, source: { worktree: worktree || project?.repo || "", treeId: p.source?.treeId ?? "" },
          held: { secrets: Object.keys(project?.secrets ?? {}), buildSshKey: !!project?.buildSshKey },
        } as unknown as StepPayloads[K];
      }
      case "start": case "seed": case "reset_data":
        return { ...payload, compiled: (await compiled()).compiled } as unknown as StepPayloads[K];
      case "verify": {
        const p = payload as JobPayloads["verify"];
        const { compiled: c, worktree } = await compiled();
        const all = c.verify.scenarios;
        const scenarios = p.checks === "gates" ? Object.keys(all).filter((n) => all[n]!.gate) : p.checks;
        const unknown = scenarios.filter((n) => !all[n]);
        if (unknown.length) throw new StepError({ code: "policy", message: `no scenario named ${unknown.join(", ")}`, retryable: false });
        const specSha256: Record<string, string> = {};
        const approvedSha256: Record<string, string> = {};
        for (const n of scenarios) {
          specSha256[n] = await scenarioHash(this.deps.specFs, worktree || project?.repo || "", all[n]!);
          const approved = project?.gates?.[n]?.specSha256;
          if (approved) approvedSha256[n] = approved;
        }
        const { checks: _checks, ...rest } = p;
        return { ...rest, compiled: c, scenarios, specSha256, approvedSha256, fingerprint: { ...p.fingerprint, specDigest: c.specDigest } } as unknown as StepPayloads[K];
      }
      case "destroy":
        return { ...payload, compiledDir: this.deps.layout((payload as JobPayloads["destroy"]).runtime, envId, "").compiledDir } as unknown as StepPayloads[K];
      default:
        return payload as unknown as StepPayloads[K];
    }
  }
}

export { scenarioHash };
