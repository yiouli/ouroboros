/**
 * The executor's spec compiler (design §5.3, §5.4): the sync step compiles each generation from the env's tree
 * and the operator profile, and keeps the CompiledEnv beside the env, so later steps and live calls read it from
 * there. A missing one, as on a restarted or replacement executor, is compiled again from the cached tree. The
 * control plane gets only the CompiledSummary, through the sync report.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  check, compile, computeDigests, hasErrors, loadSpec, planBuilds, selectServices, SpecError, type CompiledEnv, type DataSpec, type SpecFs, type TreeReader,
} from "@pixie/env-spec";
import { StepError } from "../protocol/jobs.js";
import type { EnvPayload } from "../protocol/jobs.js";
import { capLifecycle } from "../protocol/lifecycle.js";
import type { ProjectSettings } from "../protocol/profile.js";
import type { WorktreeSourceStore } from "./source-store.js";

export interface CompilerDeps {
  projects(): ProjectSettings[];
  /** Where an env key's source is read from: the worktree self-hosted, a checkout of the object cache hosted. */
  sources: Pick<WorktreeSourceStore, "register" | "path" | "checkout">;
  specFs: SpecFs;
  treeReader(worktree: string): TreeReader;
  /** Where each runtime puts an env's stack root and compiled files on its host. */
  layout(runtime: string, envId: string, worktree: string): { root: string; compiledDir: string };
  /** ~/.pixie-env/envs: each env's compiles go in envs/<id>/generations/<generation>.json. */
  envsDir: string;
  /** registries.ecr.env_prefix (default pixie/), or the prefix of each project, on an executor that gives each organization its own. */
  envImagePrefix?: string | ((project: string) => string);
  /** Data-provider outputs known before provisioning (I8 → I3), by provider kind. */
  plannedData?: (spec: DataSpec, env: { id: string; slug: string; serverEnv?: Record<string, string> }) => Record<string, string>;
}

export class EnvCompiler {
  constructor(private readonly deps: CompilerDeps) {}

  /** The worktree registered for an env key, whatever it holds now. */
  worktreeOf(envKey: string): string | undefined {
    return this.deps.sources.path(envKey);
  }

  /**
   * An env's compile for this generation, and the worktree its local stack runs in. Compiles from the checkout
   * when there is none yet; the sync step passes `fresh`, since it is where a generation's compile happens.
   */
  async get(envId: string, generation: number, p: EnvPayload, opts: { fresh?: boolean } = {}): Promise<{ compiled: CompiledEnv; worktree: string }> {
    const file = join(this.deps.envsDir, envId, "generations", `${generation}.json`);
    if (!opts.fresh) {
      const cached = readCompiled(file);
      if (cached) {
        // Which directory holds the env's tree is known only in memory: after a restart, as a self-update makes, an
        // executor checks the tree out again rather than handing later steps no worktree at all.
        let worktree = this.deps.sources.path(p.envKey);
        if (!worktree && p.source) worktree = (await this.deps.sources.checkout(p.project, p.envKey, p.source.treeId)).dir;
        this.deps.sources.register(p.envKey, worktree ?? "", cached.sync.shipIgnored);
        // The operator's allow list as it is now, also for a compile made before it changed or before it was kept.
        const allow = this.deps.projects().find((x) => x.name === p.project)?.allow ?? [];
        return { compiled: { ...cached, policy: { allow: [...allow] } }, worktree: worktree ?? "" };
      }
    }
    if (!p.source) throw new StepError({ code: "internal", message: `env ${envId} has no tree to compile`, retryable: false });
    const { dir } = await this.deps.sources.checkout(p.project, p.envKey, p.source.treeId);
    const compiled = await this.compileFrom(envId, generation, p, dir);
    mkdirSync(join(this.deps.envsDir, envId, "generations"), { recursive: true, mode: 0o700 });
    writeFileSync(`${file}.tmp`, JSON.stringify(compiled), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
    return { compiled, worktree: dir };
  }

  private async compileFrom(envId: string, generation: number, p: EnvPayload, worktree: string): Promise<CompiledEnv> {
    const project = this.deps.projects().find((x) => x.name === p.project);
    if (!project) throw new StepError({ code: "policy", message: `project ${p.project} is not in the operator profile`, retryable: false });
    let spec = await loadSpec({ repoRoot: worktree, ...(project.spec ? { externalSpec: project.spec } : {}) }, this.deps.specFs).catch((err) => {
      throw new StepError({ code: "policy", message: err instanceof SpecError ? err.message : `can't read the environment spec: ${(err as Error).message}`, retryable: false });
    });
    const findings = check(spec, { allow: project.allow });
    if (hasErrors(findings)) {
      const list = findings.filter((f) => f.level === "error").map((f) => `${spec.specPath}: ${f.path}: ${f.message}`).join("\n");
      throw new StepError({ code: "policy", message: `the environment spec has errors:\n${list}`, retryable: false });
    }
    // env_up's --services: every later step reads the narrowed spec (GH-1149).
    if (p.select) {
      try {
        spec = selectServices(spec, p.select);
      } catch (err) {
        throw new StepError({ code: "policy", message: (err as Error).message, retryable: false });
      }
    }
    const dataOutputs: Record<string, Record<string, string>> = {};
    for (const d of Object.values(spec.xenv.data)) {
      const server = d.server ? spec.services[d.server] : undefined;
      const planned = this.deps.plannedData?.(d, { id: envId, slug: p.slug, serverEnv: composeEnv(server?.def.environment) }) ?? {};
      if (Object.keys(planned).length) dataOutputs[d.name] = planned;
    }
    for (const [name, outputs] of Object.entries(p.dataOutputs ?? {})) dataOutputs[name] = { ...dataOutputs[name], ...outputs };
    const tokens = { slug: p.slug, gateway: p.gateway, dataOutputs, ...(p.public ? { public: p.public } : {}) };
    const digests = await computeDigests(planBuilds(spec, tokens), this.deps.treeReader(worktree), p.source!.treeId);
    const compiled = compile(spec, {
      ...tokens, envId, generation, runtime: p.runtime === "ec2" ? "ec2" : "local-compose",
      paths: this.deps.layout(p.runtime, envId, worktree),
      secretNames: Object.keys(project.secrets), digests, imagePrefix: (typeof this.deps.envImagePrefix === "function" ? this.deps.envImagePrefix(project.name) : this.deps.envImagePrefix) ?? "pixie/",
    });
    this.deps.sources.register(p.envKey, worktree, compiled.sync.shipIgnored);
    // Every reader of the lifecycle reads it from here, so the operator's cap holds for deadlines, activity and on_max alike.
    return { ...compiled, lifecycle: capLifecycle(compiled.lifecycle, project.lifecycle), policy: { allow: [...project.allow] } };
  }
}

function readCompiled(file: string): CompiledEnv | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as CompiledEnv;
  } catch {
    return null;
  }
}

/** A Compose service's `environment`, map or `KEY=value` list, as a map. */
export function composeEnv(env: Record<string, unknown> | string[] | undefined): Record<string, string> {
  if (!env) return {};
  if (Array.isArray(env)) return Object.fromEntries(env.map((kv) => { const i = kv.indexOf("="); return i < 0 ? [kv, ""] : [kv.slice(0, i), kv.slice(i + 1)]; }));
  return Object.fromEntries(Object.entries(env).filter(([, v]) => v !== null && v !== undefined).map(([k, v]) => [k, String(v)]));
}
