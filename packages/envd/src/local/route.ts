/**
 * One machine, hosted and local repos (docs/hosted-envd-service, HES-R25). One envd serves each repo in its own place
 * at once: a worktree whose main checkout or remote is a local project's `repo` runs on this machine's controller,
 * any other worktree through the hosted service when the machine is connected. A call that names a project goes to
 * the side that holds that name, and an environment belongs to the side that started it, which the local store
 * answers first. The local API sees one LocalOps, one ControlApi and one AgentRpc, so every session reaches envd the
 * same way whichever place a repo uses.
 */
import { execFile } from "node:child_process";
import type { AuditEntry, ControlApi, EnvRecord, LocalOps, UpRequest } from "../protocol/control.js";
import { IpcError } from "../protocol/ipc.js";
import type { AgentRpc, RpcTarget } from "../protocol/live.js";
import type { Workspace } from "./project.js";

export type Side = "local" | "hosted";

export interface RouteDeps {
  workspace: Pick<Workspace, "topLevel" | "mainRepo" | "realpath">;
  /** The config's local projects, by name with their repo. */
  projects: () => { name: string; repo?: string }[];
  local: { ops: LocalOps; control: ControlApi; rpc: AgentRpc };
  /** The hosted client's parts, when the config has a `hosted` block and the machine signed in. */
  hosted: { ops: LocalOps; control: ControlApi; rpc: AgentRpc } | null;
  /**
   * Set when the config has a `hosted` block but its parts couldn't start, such as before the first login: why, which
   * a call that would go there is refused with.
   */
  hostedDown?: { message: string; needsHuman?: string };
}

const remoteOf = (dir: string): Promise<string | null> =>
  new Promise((r) => execFile("git", ["-C", dir, "remote", "get-url", "origin"], (e, out) => r(e ? null : String(out).trim() || null)));

/** Which side serves a worktree, a project or an environment. */
export class Router {
  constructor(readonly d: RouteDeps) {}

  /** Whether the config has a hosted block at all, started or not. */
  private get connected(): boolean { return !!this.d.hosted || !!this.d.hostedDown; }

  isLocalProject(name: string): boolean { return this.d.projects().some((p) => p.name === name); }

  /** With no local project, a call that names nothing goes to the hosted service, as a `mode: client` machine's did. */
  defaultSide(): Side { return this.connected && this.d.projects().length === 0 ? "hosted" : "local"; }

  /** A named project: local when a local project has the name, else hosted when connected. */
  ofProject(name: string | undefined): Side {
    if (!name) return this.defaultSide();
    return this.isLocalProject(name) || !this.connected ? "local" : "hosted";
  }

  /** A worktree: local when a local project's repo is its main checkout or has its remote, else hosted when connected. */
  async ofWorktree(worktree: string): Promise<Side> {
    if (!this.connected) return "local";
    const top = await this.d.workspace.topLevel(worktree).catch(() => null);
    if (!top) return this.defaultSide();
    const main = await this.d.workspace.mainRepo(top).catch(() => top);
    const repos = this.d.projects().map((p) => p.repo).filter((r): r is string => !!r);
    for (const r of repos) if ((await this.d.workspace.realpath(r).catch(() => r)) === main) return "local";
    const remote = await remoteOf(top);
    if (remote) for (const r of repos) if ((await remoteOf(r)) === remote) return "local";
    return "hosted";
  }

  /** An environment by id or slug: the side whose store holds it, the local store first. */
  async ofEnv(ref: string): Promise<Side> {
    if (!this.connected) return "local";
    return (await this.d.local.control.find(ref)) ? "local" : "hosted";
  }

  /** The parts of a side; a hosted side that couldn't start refuses with why. */
  side(s: Side): { ops: LocalOps; control: ControlApi; rpc: AgentRpc } {
    if (s === "local") return this.d.local;
    if (this.d.hosted) return this.d.hosted;
    const down = this.d.hostedDown ?? { message: "this machine isn't connected to a hosted service" };
    throw new IpcError("invalid", down.message, down.needsHuman);
  }
}

/** The local API's LocalOps, each call on the side that serves it. */
export class RoutedOps implements LocalOps {
  constructor(private readonly r: Router) {}

  async prepareUp(req: { worktree?: string; name?: string; project?: string; runtime?: string; hold?: string; public?: boolean; services?: string[] }): Promise<UpRequest> {
    const side = req.project ? this.r.ofProject(req.project) : req.worktree ? await this.r.ofWorktree(req.worktree) : this.r.defaultSide();
    return this.r.side(side).ops.prepareUp(req);
  }

  // Both sides keep their worktrees in the one index in env.db, so the local side answers for either.
  envKeyFor(cwd: string, name?: string): Promise<string | undefined> { return this.r.d.local.ops.envKeyFor(cwd, name); }
  worktreeOf(envKey: string): string | undefined { return this.r.d.local.ops.worktreeOf(envKey); }
  currentTree(envKey: string, shipIgnored: string[]): Promise<string | null> { return this.r.d.local.ops.currentTree(envKey, shipIgnored); }

  gateHash(project: string, scenario: string, worktree?: string): Promise<string> {
    return this.r.side(this.r.ofProject(project)).ops.gateHash(project, scenario, worktree);
  }

  // Both sides keep results in the one evidence directory.
  evidenceManifest(runId: string): unknown { return this.r.d.local.ops.evidenceManifest(runId); }
  bundlePath(runId: string): string { return this.r.d.local.ops.bundlePath(runId); }

  async fetchEvidence(runId: string, env: EnvRecord): Promise<void> {
    await this.r.side(await this.r.ofEnv(env.id)).ops.fetchEvidence?.(runId, env);
  }

  secretValues(project: string): Promise<string[]> {
    return this.r.isLocalProject(project) || !this.r.d.hosted ? this.r.d.local.ops.secretValues(project) : this.r.d.hosted.ops.secretValues(project);
  }
}

/** The control plane the local API calls: each call to the side that holds its project or environment. */
export function routedControl(r: Router): ControlApi {
  const byEnv = async (env: string) => r.side(await r.ofEnv(env)).control;
  const hosted = () => r.d.hosted?.control ?? null;
  const local = r.d.local.control;
  const sideOfCall = (call: object): Promise<ControlApi> => "env" in call && typeof call.env === "string" ? byEnv(call.env) : Promise.resolve(r.side(r.defaultSide()).control);
  return {
    find: async (env) => (await local.find(env)) ?? (await hosted()?.find(env)) ?? null,
    findByKey: async (key) => (await local.findByKey(key)) ?? (await hosted()?.findByKey(key)) ?? null,
    list: async () => [...(await local.list()), ...((await hosted()?.list()) ?? [])],
    up: (principal, req) => r.side(r.ofProject(req.project)).control.up(principal, req),
    status: async (env, tree) => (await byEnv(env)).status(env, tree),
    wait: async (env, until, timeoutMs, progress, served) => (await byEnv(env)).wait(env, until, timeoutMs, progress, served),
    down: async (env) => (await byEnv(env)).down(env),
    sleep: async (env) => (await byEnv(env)).sleep(env),
    extend: async (env, hours) => (await byEnv(env)).extend(env, hours),
    rebuild: async (env, services) => (await byEnv(env)).rebuild(env, services),
    resetData: async (env) => (await byEnv(env)).resetData(env),
    verify: async (req) => (await byEnv(req.env)).verify(req),
    verifyRun: async (runId) => (await local.verifyRun(runId)) ?? (await hosted()?.verifyRun(runId)) ?? null,
    scenarios: async (env) => (await byEnv(env)).scenarios(env),
    activity: async (envIds, at) => {
      const sides = { local: [] as string[], hosted: [] as string[] };
      for (const id of envIds) sides[await r.ofEnv(id)].push(id);
      if (sides.local.length) await local.activity(sides.local, at);
      if (sides.hosted.length) await r.side("hosted").control.activity(sides.hosted, at);
    },
    // Each side's gateway routes follow that side's own events; this stream is the side a call naming nothing reaches.
    events: (since, signal) => r.side(r.defaultSide()).control.events(since, signal),
    resolve: (req) => r.side(req.project ? r.ofProject(req.project) : req.repoRemote && hosted() ? "hosted" : r.defaultSide()).control.resolve(req),
    image: (scope, method, params, progress) =>
      r.side(r.ofProject((params as { project?: unknown } | null)?.project as string | undefined)).control.image(scope, method, params, progress),
    checkIn: (at) => (hosted() ?? local).checkIn(at),
    admin: async (call) => (await sideOfCall(call)).admin(call),
    audit: async (entry: AuditEntry) => (entry.envId ? await byEnv(entry.envId) : r.side(r.defaultSide()).control).audit(entry),
    // A lock is the project's: a hosted project's runs take turns across the account's machines, a local one's here.
    lock: (ask) => r.side(r.ofProject(ask.project)).control.lock(ask),
    unlock: (ask) => r.side(r.ofProject(ask.project)).control.unlock(ask),
    grant: (target, verbs) => {
      const h = r.side("hosted").control;
      if (!h.grant) throw new IpcError("invalid", "the hosted service gives no grants");
      return h.grant(target, verbs);
    },
  };
}

/** The live operations the local API calls: each environment's on the side that started it. */
export function routedRpc(r: Router): AgentRpc {
  const of = async (envId: string) => r.side(await r.ofEnv(envId)).rpc;
  return {
    exec: async (id, t, req) => (await of(id)).exec(id, t, req),
    upstream: async (id, t) => (await of(id)).upstream(id, t),
    scenarios: async (id, t) => (await of(id)).scenarios(id, t),
    forward: async (id, t, route) => (await of(id)).forward(id, t, route),
    sqlDefaults: async (id, t) => (await of(id)).sqlDefaults(id, t),
    logs: (id: string, t: RpcTarget, req) => ({
      async *[Symbol.asyncIterator]() { yield* (await of(id)).logs(id, t, req); },
    }),
  };
}
