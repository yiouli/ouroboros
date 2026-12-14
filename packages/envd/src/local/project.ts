/**
 * The local API's side of env_up (design §4.3, §5.12): it alone reads the worktree. It resolves the worktree's
 * project from the operator profile, checks the spec, computes the env key and the tree id, and registers the
 * worktree with the executor's SourceStore, so what reaches the control plane is metadata only.
 */
import { check, envKey, envSlug, hasErrors, loadSpec, parseDuration, selectServices, SpecError, type ContextFile, type LoadedSpec, type SpecFs } from "@pixie/env-spec";
import { normalizeScenario, scenarioHash } from "../gates.js";
import type { LocalOps, UpRequest } from "../protocol/control.js";
import { IpcError } from "../protocol/ipc.js";
import type { SourceStore } from "../protocol/live.js";
import type { ProjectSettings } from "../protocol/profile.js";
import { NeedsHuman, type PluginHost } from "../plugins/api.js";
import type { SourceFingerprint } from "../protocol/types.js";
import type { WorktreeIndex } from "./worktrees.js";

/** Read access to worktrees, on top of git. */
export interface Workspace {
  /** The git top level containing `cwd`, resolved with realpath. */
  topLevel(cwd: string): Promise<string>;
  /** The main checkout a worktree belongs to (the parent of its common git dir). */
  mainRepo(worktree: string): Promise<string>;
  realpath(p: string): Promise<string>;
  /** Tree id covering dirty and untracked files, plus `shipIgnored` hashes (design §8.1). */
  fingerprint(worktree: string, shipIgnored: string[]): Promise<SourceFingerprint>;
  /** Every file of a tree with its size, repo-relative. */
  files(worktree: string, treeId: string): Promise<ContextFile[]>;
  specFs: SpecFs;
}

export interface LocalDeps {
  workspace: Workspace;
  projects(): ProjectSettings[];
  machineId: string;
  /** The runtimes this envd runs. */
  runtimes: string[];
  sources: SourceStore;
  worktrees: WorktreeIndex;
  /** Resolves a secret ref (env:, file:, keychain:) to its value, for redaction. */
  resolveSecret?: (ref: string) => Promise<string | null>;
  /** Machine hooks: the project's beforeSync runs before a worktree is fingerprinted (design §5.10). */
  plugins?: PluginHost;
  /** Where verify runs' result directories live. */
  evidence?: { manifest(runId: string): unknown; bundlePath(runId: string): string };
}

export class LocalProjects implements LocalOps {
  constructor(private readonly deps: LocalDeps) {}

  async prepareUp(req: { worktree?: string; name?: string; project?: string; runtime?: string; hold?: string; public?: boolean; services?: string[] }): Promise<UpRequest> {
    const holdMs = req.hold === undefined ? undefined : parseDuration(req.hold);
    if (holdMs === null) throw new IpcError("invalid", `hold must be a duration such as 2h or 3d, not ${JSON.stringify(req.hold)}`);
    const { worktree, project } = await this.resolveTarget(req);
    const spec = await this.loadChecked(worktree, project);
    if (req.services) checkServices(spec, req.services);
    const runtime = this.pickRuntime(req.runtime, project, spec);
    await this.beforeSync(project.name, worktree);
    const name = req.name ?? undefined;
    const fp = await this.deps.workspace.fingerprint(worktree, spec.xenv.sync.shipIgnored);
    // An env made before keys named the machine keeps its key, so env_up finds it again.
    const key = this.deps.worktrees.keyOf(worktree, name ?? null) ?? envKey(project.name, this.deps.machineId, worktree, name);
    this.deps.worktrees.set(key, worktree, name ?? null);
    // With the spec's ship_ignored paths, which the tree id covers, so the executor's checkout hashes to it.
    this.deps.sources.register?.(key, worktree, spec.xenv.sync.shipIgnored);
    return {
      project: project.name, envKey: key, slug: envSlug(name ?? fp.branch, key), ...(name ? { name } : {}), branch: fp.branch, runtime,
      source: { treeId: fp.treeId, headSha: fp.headSha, dirty: fp.dirty }, specDigest: spec.contentDigest,
      ...(holdMs !== undefined ? { holdMs } : {}),
      ...(req.public !== undefined ? { public: { on: req.public } } : {}),
      ...(req.services ? { services: req.services } : {}),
    };
  }

  async envKeyFor(cwd: string, name?: string): Promise<string | undefined> {
    const top = await this.deps.workspace.topLevel(cwd).catch(() => null);
    return top ? this.deps.worktrees.keyOf(top, name ?? null) : undefined;
  }

  worktreeOf(envKey: string): string | undefined {
    return this.deps.worktrees.get(envKey);
  }

  async currentTree(envKey: string, shipIgnored: string[]): Promise<string | null> {
    const wt = this.deps.worktrees.get(envKey);
    if (!wt) return null;
    return (await this.deps.workspace.fingerprint(wt, shipIgnored).catch(() => null))?.treeId ?? null;
  }

  async gateHash(projectName: string, scenario: string, worktree?: string): Promise<string> {
    const project = this.deps.projects().find((p) => p.name === projectName);
    if (!project) throw new IpcError("not_found", `project ${projectName} is not in the operator config`);
    const root = worktree ? await this.deps.workspace.topLevel(worktree) : project.repo;
    if (!root) throw new IpcError("invalid", `project ${projectName} has no repo; pass a worktree`);
    const spec = await loadSpec({ repoRoot: root, ...(project.spec ? { externalSpec: project.spec } : {}) }, this.deps.workspace.specFs);
    return scenarioHash(this.deps.workspace.specFs, root, normalizeScenario(spec, scenario));
  }

  evidenceManifest(runId: string): unknown {
    return this.deps.evidence?.manifest(runId) ?? null;
  }

  async secretValues(projectName: string): Promise<string[]> {
    const p = this.deps.projects().find((x) => x.name === projectName);
    if (!p || !this.deps.resolveSecret) return [];
    const values = await Promise.all(Object.values(p.secrets).map((r) => this.deps.resolveSecret!(r).catch(() => null)));
    return values.filter((v): v is string => !!v);
  }

  bundlePath(runId: string): string {
    return this.deps.evidence?.bundlePath(runId) ?? runId;
  }

  /** The project's beforeSync, if its plugin has one; one that throws refuses the up, a NeedsHuman with its message for a person. */
  private async beforeSync(project: string, worktree: string): Promise<void> {
    const plugin = this.deps.plugins?.get(project);
    if (!plugin?.beforeSync) return;
    await plugin.beforeSync({ ...this.deps.plugins!.context(project), project, worktree }).catch((err: Error) => {
      throw new IpcError("invalid", `beforeSync: ${err.message}`, err instanceof NeedsHuman ? err.message : undefined);
    });
  }

  /** The spec, refused before up when it has errors: each names its file and field path (design §5.3). */
  private async loadChecked(worktree: string, project: ProjectSettings): Promise<LoadedSpec> {
    const spec = await loadSpec({ repoRoot: worktree, ...(project.spec ? { externalSpec: project.spec } : {}) }, this.deps.workspace.specFs).catch((err) => {
      throw new IpcError("invalid", err instanceof SpecError ? err.message : String(err));
    });
    if (spec.xenv.project !== project.name) {
      throw new IpcError("invalid", `the spec names project "${spec.xenv.project}" but the worktree belongs to "${project.name}"`);
    }
    const findings = check(spec, { allow: project.allow });
    if (hasErrors(findings)) {
      const list = findings.filter((f) => f.level === "error").map((f) => `${spec.specPath}: ${f.path}: ${f.message}`).join("\n");
      throw new IpcError("invalid", `the environment spec has errors:\n${list}`);
    }
    return spec;
  }

  private async resolveTarget(req: { worktree?: string; name?: string; project?: string }): Promise<{ worktree: string; project: ProjectSettings }> {
    const projects = this.deps.projects();
    const byName = (n: string) => projects.find((p) => p.name === n);
    let worktree: string;
    if (req.worktree) worktree = await this.deps.workspace.topLevel(req.worktree).catch(() => {
      throw new IpcError("invalid", `${req.worktree} is not inside a git worktree`);
    });
    else if (req.name && req.project && byName(req.project)?.repo) worktree = await this.deps.workspace.realpath(byName(req.project)!.repo!);
    else throw new IpcError("invalid", "env.up needs a worktree, or a name and a project with a repo");

    if (req.project) {
      const p = byName(req.project);
      if (!p) throw new IpcError("not_found", `project ${req.project} is not in the operator config`);
      return { worktree, project: p };
    }
    const main = await this.deps.workspace.mainRepo(worktree).catch(() => worktree);
    for (const p of projects) {
      if (p.repo && (await this.deps.workspace.realpath(p.repo).catch(() => p.repo)) === main) return { worktree, project: p };
    }
    // Fall back to the project the repo's own spec names, if the operator configured it.
    const spec = await loadSpec({ repoRoot: worktree }, this.deps.workspace.specFs).catch(() => null);
    const p = spec ? byName(spec.xenv.project) : undefined;
    if (!p) throw new IpcError("forbidden", `no project in ~/.pixie-env/config.yaml owns ${worktree}; add one under projects:`);
    return { worktree, project: p };
  }

  private pickRuntime(requested: string | undefined, project: ProjectSettings, spec: LoadedSpec): string {
    const runtime = requested ?? project.runtimes.default ?? spec.xenv.runtime.default;
    if (!project.runtimes.allowed.includes(runtime)) {
      throw new IpcError("forbidden", `runtime ${runtime} is not allowed for project ${project.name} (allowed: ${project.runtimes.allowed.join(", ")})`);
    }
    if (!this.deps.runtimes.includes(runtime)) throw new IpcError("invalid", `runtime ${runtime} is not available in this envd`);
    return runtime;
  }
}

/** Refuses env_up's service names the spec has no active service for, before anything is pushed or queued (GH-1149). */
export function checkServices(spec: LoadedSpec, names: string[]): void {
  try {
    selectServices(spec, names);
  } catch (err) {
    throw new IpcError("invalid", err instanceof SpecError ? err.message : String(err));
  }
}
