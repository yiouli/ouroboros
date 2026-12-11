/**
 * The local API's side of env_up in the client role (design §4.2, §9.4, §13): the operator profile lives in the
 * customer's account, so the project comes from the control plane (matched by the repository's remote, or named),
 * the sync plan from the executor, and before every `up` with a tree the environment isn't serving, the source goes
 * to the executor through the relay: only the objects it lacks, and the ship_ignored files. Verifier results are
 * copied from the executor to ~/.pixie-env/evidence/<run-id>/ when read.
 */
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { claimsOf, envKey, envSlug, loadSpec, parseDuration } from "@pixie/env-spec";
import type { ControlApi, EnvRecord, LocalOps, UpRequest } from "../protocol/control.js";
import { IpcError } from "../protocol/ipc.js";
import { checkServices } from "./project.js";
import type { EvidenceFile, HostedRpc, RpcTarget, SourcePushHeader } from "../protocol/live.js";
import { NeedsHuman, type PluginHost } from "../plugins/api.js";
import type { Workspace } from "./project.js";
import { pushSource } from "./source-push.js";
import type { WorktreeIndex } from "./worktrees.js";

export interface HostedRelay extends Pick<HostedRpc, "syncPlan" | "sourceKnown"> {
  pushSource(project: string, push: SourcePushHeader, pack: Uint8Array): Promise<{ stored: true }>;
  evidence(envId: string, target: RpcTarget, runId: string): Promise<EvidenceFile[]>;
}

export interface HostedDeps {
  workspace: Workspace;
  control: Pick<ControlApi, "resolve" | "findByKey">;
  relay: HostedRelay;
  worktrees: WorktreeIndex;
  /** This machine's id, from its first login. */
  machineId: string;
  evidenceDir: string;
  /** The client config's optional worktree hints: project → repo. */
  projects: Record<string, { repo?: string }>;
  /** Told what each source push sent: how many objects and bytes, never what they hold. */
  onPush?: (p: { project: string; treeId: string; objects: number; bytes: number; pushed: boolean }) => void;
  /**
   * Machine hooks (design §5.10, ACX-17): this machine's own ~/.pixie-env/projects/<project>/plugin.ts, whose secrets
   * resolve env:, keychain: and file: here; `ensure` loads a project's plugin the first time the project is used.
   */
  plugins?: PluginHost & { ensure?(project: string): Promise<void> };
}

const remoteOf = (worktree: string): Promise<string | null> =>
  new Promise((r) => execFile("git", ["-C", worktree, "remote", "get-url", "origin"], (e, out) => r(e ? null : String(out).trim() || null)));

export class HostedProjects implements LocalOps {
  private readonly lastPushed = new Map<string, string>();

  constructor(private readonly d: HostedDeps) {}

  /** The local plugin's beforeSync, before the worktree is fingerprinted; one that throws refuses the up. */
  private async beforeSync(project: string, worktree: string): Promise<void> {
    const host = this.d.plugins;
    if (!host) return;
    await host.ensure?.(project);
    const plugin = host.get(project);
    if (!plugin?.beforeSync) return;
    await plugin.beforeSync({ ...host.context(project), project, worktree }).catch((err: Error) => {
      throw new IpcError("invalid", `beforeSync: ${err.message}`, err instanceof NeedsHuman ? err.message : undefined);
    });
  }

  private async projectOf(worktree: string, named?: string): Promise<string> {
    if (named) return (await this.d.control.resolve({ project: named })).project;
    const main = await this.d.workspace.mainRepo(worktree).catch(() => worktree);
    // Resolved even when the config names the project: the answer says which executor runs it now, which the sync
    // that follows must reach.
    for (const [name, p] of Object.entries(this.d.projects)) if (p.repo && (await this.d.workspace.realpath(p.repo)) === main) return (await this.d.control.resolve({ project: name })).project;
    const remote = await remoteOf(worktree);
    if (!remote) throw new IpcError("invalid", `${worktree} has no origin remote for the control plane to match; pass project`);
    return (await this.d.control.resolve({ repoRemote: remote })).project;
  }

  async prepareUp(req: { worktree?: string; name?: string; project?: string; runtime?: string; hold?: string; public?: boolean; services?: string[] }): Promise<UpRequest> {
    const holdMs = req.hold === undefined ? undefined : parseDuration(req.hold);
    if (holdMs === null) throw new IpcError("invalid", `hold must be a duration such as 2h or 3d, not ${JSON.stringify(req.hold)}`);
    if (!req.worktree) throw new IpcError("invalid", "env.up needs a worktree in the hosted mode");
    const worktree = await this.d.workspace.topLevel(req.worktree).catch(() => { throw new IpcError("invalid", `${req.worktree} is not inside a git worktree`); });
    const project = await this.projectOf(worktree, req.project);
    await this.beforeSync(project, worktree);
    const plan = await this.d.relay.syncPlan(project);
    const runtime = req.runtime ?? plan.runtimes.default ?? plan.runtimes.allowed[0] ?? "ec2";
    if (!plan.runtimes.allowed.includes(runtime)) throw new IpcError("forbidden", `runtime ${runtime} is not allowed for project ${project} (allowed: ${plan.runtimes.allowed.join(", ")})`);
    const name = req.name ?? undefined;
    const fp = await this.d.workspace.fingerprint(worktree, plan.shipIgnored);
    const key = this.d.worktrees.keyOf(worktree, name ?? null) ?? envKey(project, this.d.machineId, worktree, name);
    this.d.worktrees.set(key, worktree, name ?? null);
    // The spec's digest: the profile's external spec when the project has one, else the repository's own. Only the
    // repository's own spec is here to read the VMs' claims from.
    const spec = plan.specDigest ? null : await loadSpec({ repoRoot: worktree }, this.d.workspace.specFs).catch(() => null);
    const specDigest = plan.specDigest ?? spec?.contentDigest ?? fp.treeId;
    const claims = spec ? claimsOf(spec.xenv) : undefined;
    // An external spec isn't here to check against: the executor's compile refuses an unknown name there.
    if (spec && req.services) checkServices(spec, req.services);
    const existing = await this.d.control.findByKey(key).catch(() => null);
    const pushed = await pushSource(this.d.relay, {
      project, worktree, treeId: fp.treeId, gitTree: fp.gitTree ?? fp.treeId, shipIgnored: plan.shipIgnored,
      served: existing?.target.source?.treeId ?? null, lastPushed: this.lastPushed.get(project) ?? null,
    });
    if (pushed.pushed) this.lastPushed.set(project, fp.treeId);
    this.d.onPush?.({ project, treeId: fp.treeId, objects: pushed.objects, bytes: pushed.bytes, pushed: pushed.pushed });
    return {
      project, envKey: key, slug: envSlug(name ?? fp.branch, key), ...(name ? { name } : {}), branch: fp.branch, runtime,
      source: { treeId: fp.treeId, headSha: fp.headSha, dirty: fp.dirty }, specDigest, ...(holdMs !== undefined ? { holdMs } : {}), ...(claims && (claims.runner || claims.builds) ? { claims } : {}),
      ...(req.public !== undefined ? { public: { on: req.public } } : {}),
      ...(req.services ? { services: req.services } : {}),
    };
  }

  async envKeyFor(cwd: string, name?: string): Promise<string | undefined> {
    const top = await this.d.workspace.topLevel(cwd).catch(() => null);
    return top ? this.d.worktrees.keyOf(top, name ?? null) : undefined;
  }

  worktreeOf(key: string): string | undefined { return this.d.worktrees.get(key); }

  async currentTree(key: string, shipIgnored: string[]): Promise<string | null> {
    const wt = this.d.worktrees.get(key);
    return wt ? ((await this.d.workspace.fingerprint(wt, shipIgnored).catch(() => null))?.treeId ?? null) : null;
  }

  async gateHash(): Promise<string> {
    throw new IpcError("invalid", "a hosted service has no gate approvals: verify approve pins a gate's hash on a self-hosted envd only");
  }

  /** RLY-13: a run's result files, copied from the executor into ~/.pixie-env/evidence/<run-id>/ through I5 evidence. */
  async fetchEvidence(runId: string, env: EnvRecord): Promise<void> {
    const files = await this.d.relay.evidence(env.id, env.target, runId);
    const root = resolve(this.bundlePath(runId));
    for (const f of files) {
      const out = resolve(root, f.path);
      if (relative(root, out).startsWith("..")) continue;
      mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
      writeFileSync(out, Buffer.from(f.content, "base64"), { mode: 0o600 });
    }
  }

  evidenceManifest(runId: string): unknown {
    try { return JSON.parse(readFileSync(join(this.bundlePath(runId), "manifest.json"), "utf8")); } catch { return null; }
  }

  bundlePath(runId: string): string { return join(this.d.evidenceDir, runId); }

  /** Secrets resolve in the customer's account; nothing on this machine holds their values. */
  async secretValues(): Promise<string[]> { return []; }
}
