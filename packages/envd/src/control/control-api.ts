/**
 * I12 in process (design §5.12): the self-hosted control plane behind the ControlApi the local API calls. It
 * answers from the controller and its store, and never sees a worktree or a result directory.
 */
import { LOCK_TTL_MS, type AdminCall, type AuditEntry, type ControlApi, type ControlEvent, type EnvRecord, type HostedAdminCall, type LockAsk, type LockTurn, type ProgressFn, type Resolution, type UpRequest, type VerifyView } from "../protocol/control.js";
import { IpcError, type Method, type Params } from "../protocol/ipc.js";
import type { JobPayloads } from "../protocol/jobs.js";
import type { ProjectSettings } from "../protocol/profile.js";
import { redactValue } from "../protocol/redact.js";
import type { TokenScope } from "../protocol/tokens.js";
import type { Clock, EnvStatus, Phase } from "../protocol/types.js";
import type { Controller } from "./controller.js";
import type { ImageService } from "./images.js";
import { usageReport } from "./metering.js";
import type { EnvRow, Store, Verdicts } from "./store.js";

export interface InProcessControlDeps {
  controller: Controller;
  store: Store;
  clock: Clock;
  images?: ImageService;
  /** USD per hour by project, then instance type (`projects.<p>.pricing`). */
  pricing?: Record<string, Record<string, number>>;
  gateway?: { port: number; domain: string };
  /** The operator config's projects and this envd's executor, which resolve answers from. */
  projects?: () => ProjectSettings[];
  executorId?: string;
}

export class InProcessControl implements ControlApi {
  constructor(private readonly deps: InProcessControlDeps) {}

  async find(env: string): Promise<EnvRecord | null> {
    const e = await this.deps.store.getEnv(env);
    return e ? this.record(e) : null;
  }

  async findByKey(envKey: string): Promise<EnvRecord | null> {
    const e = await this.deps.controller.findByKey(envKey);
    return e ? this.record(e) : null;
  }

  async list(): Promise<EnvRecord[]> {
    return (await this.deps.store.listEnvs()).map((e) => this.record(e));
  }

  up(principal: string, req: UpRequest): Promise<EnvStatus> {
    return this.deps.controller.up(principal, req);
  }

  status(env: string, worktreeTreeId?: string): Promise<EnvStatus> {
    return this.deps.controller.status(env, worktreeTreeId);
  }

  down(env: string): Promise<EnvStatus> {
    return this.deps.controller.down(env);
  }

  sleep(env: string): Promise<EnvStatus> {
    return this.deps.controller.sleep(env);
  }

  extend(env: string, hours?: number): Promise<EnvStatus> {
    return this.deps.controller.extend(env, hours);
  }

  rebuild(env: string, services: string[]): Promise<EnvStatus> {
    return this.deps.controller.rebuild(env, services);
  }

  async resetData(env: string): Promise<unknown> {
    const c = this.deps.controller;
    const job = await c.waitJob(await c.resetData(env), 30 * 60_000);
    if (job.state !== "succeeded") throw new IpcError("internal", job.error?.message ?? `reset ${job.state}`, job.error?.needsHuman);
    return job.result;
  }

  async verify(req: Parameters<ControlApi["verify"]>[0]): Promise<VerifyView> {
    const c = this.deps.controller;
    const { env, ...run } = req;
    const jobId = await c.verify(env, run);
    const job = await c.waitJob(jobId, 2 * 3_600_000);
    if (job.state !== "succeeded") throw new IpcError("internal", job.error?.message ?? `verify ${job.state}`, job.error?.needsHuman);
    // The run's verdicts are recorded once its commit statuses are posted, which may take a moment longer.
    await new Promise<void>((resolve) => {
      const on = (id: string) => id === jobId && (c.off("verified", on), resolve());
      c.on("verified", on);
      void this.deps.store.getJob(jobId).then((j) => j?.result && "statuses" in (j.result as object) && (c.off("verified", on), resolve()));
      setTimeout(() => (c.off("verified", on), resolve()), 120_000);
    });
    const r = (await this.deps.store.getJob(jobId))!.result as { runId: string; verdicts: Verdicts; statuses?: string[] };
    return { runId: r.runId, verdicts: Object.fromEntries(Object.entries(r.verdicts).map(([k, v]) => [k, v.verdict])), statuses: r.statuses ?? [] };
  }

  async verifyRun(runId: string) {
    const r = await this.deps.store.getVerifyRun(runId);
    return r ? { runId: r.runId, envId: r.envId, verdicts: Object.fromEntries(Object.entries(r.verdicts).map(([k, v]) => [k, v.verdict])) } : null;
  }

  scenarios(env: string) {
    return this.deps.controller.listScenarios(env);
  }

  async activity(envIds: string[]): Promise<void> {
    for (const id of envIds) await this.deps.controller.touch(id);
  }

  /** Waits until the env reaches `until`, fails, or the timeout passes. Returns the status either way. */
  wait(env: string, until: Phase, timeoutMs: number, progress: ProgressFn = () => {}, served = 0): Promise<EnvStatus & { events: { at: number; msg: string }[] }> {
    const c = this.deps.controller;
    return new Promise((resolve) => {
      let lastPhase: Phase | null = null;
      let ended = false;
      let envId = env;
      const finish = async () => {
        if (ended) return;
        ended = true;
        clearTimeout(t);
        c.off("env", onEnv);
        const st = await c.status(envId);
        const events = await this.deps.store.recentEnvEvents(st.id, 20).then((es) => es.map((e) => ({ at: e.at, msg: e.msg })), () => []);
        resolve({ ...st, events });
      };
      const onEnv = async (id: string) => {
        if (id !== envId || ended) return;
        const st = await c.status(envId);
        if (st.phase !== lastPhase) {
          lastPhase = st.phase;
          progress(st.phase, st.waiting ?? st.phase);
        }
        // An env still recorded ready while its sleep runs isn't ready: env_up waits for the wake after it.
        const sleeping = until === "ready" && (await this.deps.store.activeJob(envId))?.kind === "sleep";
        if ((st.phase === until && !sleeping && st.servedGeneration >= served) || st.phase === "failed" || (st.phase === "destroyed" && until !== "destroyed")) await finish();
      };
      const t = setTimeout(() => void finish(), timeoutMs);
      void c.mustGet(env).then((e) => {
        envId = e.id;
        c.on("env", onEnv);
        return onEnv(envId);
      }, () => finish());
    });
  }

  /** Replays the store's events after `since`, then waits for the controller to append more. */
  async *events(since?: string, signal?: AbortSignal): AsyncIterable<ControlEvent> {
    const c = this.deps.controller;
    let cursor = since;
    let appended = 0;
    let wake: (() => void) | null = null;
    const onEvent = () => {
      appended++;
      wake?.();
    };
    const onAbort = () => wake?.();
    c.on("event", onEvent);
    signal?.addEventListener("abort", onAbort);
    try {
      while (!signal?.aborted) {
        const seen = appended;
        const batch = await this.deps.store.eventsSince(cursor, 500);
        for (const e of batch) {
          cursor = e.cursor;
          yield e;
        }
        // An event appended while the batch was read is fetched at once; otherwise wait for the next one.
        if (batch.length === 500 || appended !== seen) continue;
        await new Promise<void>((resolve) => (wake = resolve));
        wake = null;
      }
    } finally {
      c.off("event", onEvent);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async resolve(req: { project?: string; repoRemote?: string }): Promise<Resolution> {
    const projects = this.deps.projects?.() ?? [];
    const p = req.project !== undefined ? projects.find((x) => x.name === req.project) : undefined;
    if (!p) throw new IpcError("not_found", `no project ${req.project ?? `with the remote ${req.repoRemote}`} in the operator config`);
    // Self-hosted the executor runs inside this envd, so there is no relay key or broker to reach it by.
    return { project: p.name, executor: { id: this.deps.executorId ?? "local", relayKey: "", brokerUrl: "" } };
  }

  image(scope: TokenScope, method: Method, params: unknown, say: (message: string) => void): Promise<unknown> {
    const im = this.deps.images;
    if (!im) throw new IpcError("invalid", "this envd has no image builder");
    switch (method) {
      case "image.resolve": return im.resolve(scope, params as Params["image.resolve"]);
      case "image.build": return im.build(scope, params as Params["image.build"], say);
      case "image.wait": { const p = params as Params["image.wait"]; return im.wait(scope, p.buildId, p.timeoutSeconds, say); }
      case "image.status": return im.status(scope, (params as Params["image.status"]).buildId);
      case "image.logs": return im.logs(scope, params as Params["image.logs"]);
      case "image.cancel": return im.cancel(scope, (params as Params["image.cancel"]).buildId);
      case "image.list": return im.list(scope, params as Params["image.list"]);
      case "builder.status": return im.builderStatus((params as Params["builder.status"]).region);
      case "admin.builderStop": return im.builderStop(params as Params["admin.builderStop"]);
      case "admin.builderServiceStop": return im.serviceStop(params as Params["admin.builderServiceStop"]);
      default: return im.adopt(scope, params as Params["admin.imageAdopt"]);
    }
  }

  /** Self-hosted, envd owns its environments, so a scan's own time is their check-in (design §12.5). */
  async checkIn(_at?: number): Promise<void> {}

  async admin(call: AdminCall | HostedAdminCall): Promise<unknown> {
    const c = this.deps.controller;
    const s = this.deps.store;
    switch (call.op) {
      case "release": return { slept: await c.release(call.principal) };
      case "retry": return c.retry(call.env);
      case "keep": return c.keep(call.env, call.keep);
      case "audit": {
        const id = call.env ? (await s.getEnv(call.env))?.id : undefined;
        return s.audit({ ...(call.limit ? { limit: call.limit } : {}), ...(id ? { envId: id } : {}) });
      }
      case "usage": {
        const now = this.deps.clock.now();
        const since = now - call.sinceMs;
        return usageReport(await s.usageSince(since), since, now, this.deps.pricing ?? {}, await s.countPassingVerifyRuns(since));
      }
      case "reap": {
        const ids = await c.scheduleReap();
        if (!ids.length) return { scans: [], note: "no project allows a remote runtime with a reaper, and no builder is configured" };
        const jobs = await Promise.all(ids.map((id) => c.waitJob(id, 10 * 60_000)));
        return {
          scans: jobs.map((j) => {
            const p = j.payload as JobPayloads["reap_scan"];
            return { ...(p.renewOnly ? { builder: p.scope.region } : { project: p.project }), state: j.state, plan: (j.result as { plan?: unknown } | null)?.plan ?? null, error: j.error };
          }),
        };
      }
      default: throw new IpcError("invalid", `admin ${call.op} is answered by the hosted control plane only`);
    }
  }

  async audit(a: AuditEntry): Promise<void> {
    await this.deps.store.addAudit({ ...a, detail: a.detail === undefined ? undefined : redactValue(a.detail) });
  }

  lock(a: LockAsk): Promise<LockTurn> {
    return this.deps.store.askLock(a.project, a.name, a.holder, a.machine, this.deps.clock.now(), LOCK_TTL_MS);
  }

  unlock(a: Omit<LockAsk, "machine">): Promise<void> {
    return this.deps.store.releaseLock(a.project, a.name, a.holder);
  }

  private record(e: EnvRow): EnvRecord {
    const src = e.desired.source;
    return {
      id: e.id, slug: e.slug, project: e.project, principal: e.principal, envKey: e.env_key, phase: e.phase,
      shipIgnored: e.observed.summary?.shipIgnored ?? [],
      target: {
        runtime: e.runtime, handle: e.handle, project: e.project, envKey: e.env_key, slug: e.slug,
        source: src ? { treeId: src.treeId, headSha: src.headSha, dirty: src.dirty } : null,
        gateway: this.deps.gateway ?? DEFAULT_GATEWAY, generation: e.served_generation || e.generation,
      },
    };
  }
}

const DEFAULT_GATEWAY = { port: 7480, domain: "localhost" };
