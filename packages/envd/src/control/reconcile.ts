/**
 * The control plane's decision function (design §7.3). Pure: no I/O, no clock reads. The controller
 * calls it after every job report and on a timer, applies the decision, and calls it again until it
 * says to wait. Tested with tables of phase × observed state × generation × clock.
 */
import type { JobKind } from "../protocol/jobs.js";
import type { Phase } from "../protocol/types.js";

export interface Limits {
  maxActiveEnvs: number;
  /** Envs on this machine's own Docker (limits.local.max_envs). */
  maxLocalEnvs: number;
  maxParallelBuilds: number;
  /** Local envs start only while this much memory is free (limits.local.min_free_mem_gb); 0 turns the guard off. */
  minFreeMemGb: number;
  /** Remote hosts stop themselves this long after the idle deadline (design §8.2). */
  expiryGraceMs: number;
  /** Re-arm the host timer when it would fall this far behind the wanted expiry (at most every 15 min). */
  extendMarginMs: number;
}

export const DEFAULT_LIMITS: Limits = {
  maxActiveEnvs: 12,
  maxLocalEnvs: 2,
  maxParallelBuilds: 2,
  minFreeMemGb: 0,
  expiryGraceMs: 30 * 60_000,
  extendMarginMs: 15 * 60_000,
};

/** What admission counts: envs holding a host (or provisioning one), and running builds. */
export interface Load {
  holdingEnvs: number;
  /** The same, on this machine's own Docker. */
  holdingLocalEnvs: number;
  /** Free memory on this machine, in GB. */
  freeMemGb: number;
}

/** How long a queued job over a limit waits before it is offered again. */
export const ADMIT_RETRY_MS = 10_000;

/** The slice of an env record `decide` reads. */
export interface EnvView {
  phase: Phase;
  generation: number;
  servedGeneration: number;
  hasHost: boolean;
  keep: boolean;
  idleDeadline: number | null;
  hardDeadline: number | null;
  onIdle: "sleep" | "destroy";
  onMax: "sleep" | "destroy";
  wantDestroy: boolean;
  wantSleep: boolean;
  /** Tree the worktree had at this generation, and the tree last synced to the host. */
  desiredTreeId: string | null;
  syncedTreeId: string | null;
  /** The host's self-stop timer, when the runtime has one. */
  selfExpiry: boolean;
  expiryArmedUntil: number | null;
  activeJob: { kind: JobKind; generation: number } | null;
  /** A verify run holds off sync and start (design §7.5). */
  verifying?: boolean;
  lastJob: { kind: JobKind; generation: number; state: "succeeded" | "failed" | "cancelled" } | null;
}

export type Decision =
  | { action: "enqueue"; kind: JobKind; phase?: Phase }
  | { action: "transition"; phase: Phase; served?: boolean }
  | { action: "wait"; reason: string };

/** The step that runs while an env is in each pipeline phase. */
export const PHASE_STEP: Partial<Record<Phase, JobKind>> = {
  provisioning: "provision", syncing: "sync", building: "build", starting: "start", seeding: "seed", waking: "wake",
};
export const STEP_PHASE: Partial<Record<JobKind, Phase>> = {
  provision: "provisioning", sync: "syncing", build: "building", start: "starting", seed: "seeding", wake: "waking", destroy: "destroying",
};
const NEXT: Partial<Record<JobKind, JobKind>> = { provision: "sync", sync: "build", build: "start", start: "seed" };

const wait = (reason: string): Decision => ({ action: "wait", reason });
const enqueue = (kind: JobKind): Decision => {
  const phase = STEP_PHASE[kind];
  return phase ? { action: "enqueue", kind, phase } : { action: "enqueue", kind };
};

export function decide(env: EnvView, now: number, limits: Limits): Decision {
  if (env.phase === "destroyed") return wait("destroyed");
  if (env.activeJob) return wait(`${env.activeJob.kind} is running`);

  if (env.phase === "destroying") {
    // A destroy that began always finishes: the host is in no state to serve from. An env_up that came meanwhile
    // cleared wantDestroy (every destroy sets it, env_down's and the clock's alike), so the env then starts over on
    // a new host instead of resting in destroyed (GH-612).
    const done = env.lastJob?.kind === "destroy" && env.lastJob.state === "succeeded";
    if (!done) return enqueue("destroy");
    return { action: "transition", phase: env.wantDestroy ? "destroyed" : "requested" };
  }
  if (env.wantDestroy) return enqueue("destroy");

  const hardPassed = env.hardDeadline !== null && env.hardDeadline <= now && !env.keep;
  if (hardPassed && (env.onMax === "destroy" || env.phase === "failed")) return enqueue("destroy");

  if (env.phase === "failed") return wait("failed: run env_up or pixie-env retry");

  if (env.phase === "sleeping") {
    return env.wantSleep ? wait("sleeping") : enqueue("wake");
  }

  if (env.phase === "requested") return enqueue("provision");

  if (env.phase === "ready") {
    // The host is asleep once a sleep succeeds, even if env_up asked for it awake meanwhile: sleeping then wakes it.
    if (env.lastJob?.kind === "sleep" && env.lastJob.state === "succeeded") {
      return { action: "transition", phase: "sleeping" };
    }
    // The VM's own timer follows the idle deadline both ways (design §12.2): later as activity moves it, earlier when
    // the spec's lifecycle replaces the project's default at the first sync (a VM is provisioned before the summary
    // exists, armed for the default 15 minutes). A running verify holds the stack still (design §8.5): nothing but
    // re-arming the timer until it ends.
    const extendDue = env.selfExpiry && env.expiryArmedUntil !== null && env.idleDeadline !== null
      && Math.abs(env.idleDeadline + limits.expiryGraceMs - env.expiryArmedUntil) > limits.extendMarginMs;
    if (env.verifying) return extendDue ? enqueue("extend") : wait("waiting for verify to finish");
    if (env.generation > env.servedGeneration) return enqueue("sync");
    if (env.wantSleep || (hardPassed && env.onMax === "sleep")) return enqueue("sleep");
    if (env.idleDeadline !== null && env.idleDeadline <= now) {
      return env.onIdle === "destroy" ? enqueue("destroy") : enqueue("sleep");
    }
    if (extendDue) return enqueue("extend");
    return wait("ready");
  }

  const step = PHASE_STEP[env.phase];
  if (!step) return wait(`no step for phase ${env.phase}`);
  const last = env.lastJob;
  const stepDone = last?.kind === step && last.state === "succeeded";
  if (!stepDone) return enqueue(step);

  // The step finished, but for an older generation: newer code arrived meanwhile. Start over from sync.
  if (last.generation < env.generation) return enqueue(env.hasHost ? "sync" : "provision");

  if (step === "wake") {
    return enqueue(env.desiredTreeId !== null && env.desiredTreeId !== env.syncedTreeId ? "sync" : "start");
  }
  if (step === "seed") return { action: "transition", phase: "ready", served: true };
  return enqueue(NEXT[step]!);
}

/**
 * Admission (design §8.5): whether a queued job may run now. Jobs are queued whatever the load, and
 * one over a limit stays queued with a not_before time; this is the reason it waits, or null.
 * `local` says the job's env runs on this machine's own Docker.
 */
export function admit(kind: JobKind, local: boolean, limits: Limits, load: Load): string | null {
  if (kind === "provision" || kind === "wake") {
    if (load.holdingEnvs >= limits.maxActiveEnvs) return `waiting for capacity: ${limits.maxActiveEnvs} active envs (limits.max_active_envs)`;
    if (local && load.holdingLocalEnvs >= limits.maxLocalEnvs) return `waiting for capacity: ${limits.maxLocalEnvs} local envs (limits.local.max_envs)`;
    if (local && limits.minFreeMemGb > 0 && load.freeMemGb < limits.minFreeMemGb) {
      return `waiting for memory: ${load.freeMemGb.toFixed(1)} GB free; local envs need ${limits.minFreeMemGb} GB (limits.local.min_free_mem_gb)`;
    }
  }
  // An environment's build step only waits on its image builds, which the image API admits (decideBuild): it holds no slot.
  return null;
}

/** A queued build as admission sees it (design §5.7, Scheduling and idempotency). */
export interface BuildView {
  queuedAt: number;
  memoryGb: number;
  queueTimeoutSeconds: number | null;
  /** The build-time services it names. */
  services: string[];
}

/** The builder a build would run on. */
export interface BuilderView {
  /** The builder's own idle timer; no build starts until it is armed (section 12.2). */
  armed: boolean;
  /** The VM's memory, or this machine's for the local builder. */
  memoryGb: number;
  /** memoryGb of each build running on it. */
  running: number[];
  /** Services whose ready check failed. */
  unready: string[];
  /** What memory admission leaves for Docker, BuildKit and the services: BUILDER_RESERVE_GB on a builder VM. */
  reserveGb: number;
  /** Each build gets a VM of its own (GH-983), so the builds running take none of its memory. */
  perBuild?: boolean;
}

/**
 * Memory admission leaves this much of a builder VM for Docker, BuildKit and the build-time services. A VM runs one
 * build (GH-983), so an 8 GB one, the Free plan's, still takes a build that asks for memory.
 */
export const BUILDER_RESERVE_GB = 2;
/**
 * The local builder is the operator's own machine, which may have 8 GB or less in all. It keeps this
 * much back instead, and the free-memory guard keeps local environments from crowding it.
 */
export const LOCAL_BUILDER_RESERVE_GB = 2;

/**
 * An EC2 type's memory in GB, from its name, for admission before the builder has said: GB per vCPU by
 * family (c 2, m and t 4, r 8) times the size's vCPUs (large 2, xlarge 4, Nxlarge 4N). 0 when unknown.
 */
export function typeMemoryGb(type: string): number {
  const m = /^([a-z]+)\d+[a-z-]*\.(medium|large|(\d*)xlarge)$/.exec(type);
  if (!m) return 0;
  const perVcpu = ({ c: 2, m: 4, t: 4, r: 8 } as Record<string, number>)[m[1]![0]!] ?? 0;
  const vcpus = m[2] === "medium" ? 1 : m[2] === "large" ? 2 : 4 * Number(m[3] || 1);
  return perVcpu * vcpus;
}

export type BuildDecision =
  | { action: "start" }
  | { action: "wait"; reason: string }
  | { action: "end"; reason: "builder_unavailable" | "service_unavailable"; detail: string };

/**
 * Whether a queued build may start now. Pure, like decide(). A build waits for a slot under
 * max_parallel_builds, for memory when it names memoryGb (the running builds' memoryGb plus its own at
 * most the builder's memory minus its reserve, 8 GB on a VM; on a VM of its own, its own memoryGb alone) and for an armed idle timer; it ends as builder_unavailable once it waited past
 * queueTimeoutSeconds, and as service_unavailable when a service it names fails its ready check.
 */
export function decideBuild(build: BuildView, builder: BuilderView, now: number, limits: Pick<Limits, "maxParallelBuilds">): BuildDecision {
  const down = build.services.filter((s) => builder.unready.includes(s));
  if (down.length) return { action: "end", reason: "service_unavailable", detail: `build-time service ${down.join(", ")} failed its ready check` };
  const waitedS = (now - build.queuedAt) / 1000;
  const wait = (reason: string): BuildDecision =>
    build.queueTimeoutSeconds !== null && waitedS >= build.queueTimeoutSeconds
      ? { action: "end", reason: "builder_unavailable", detail: `queued ${Math.round(waitedS)}s, past queueTimeoutSeconds ${build.queueTimeoutSeconds}: ${reason}` }
      : { action: "wait", reason };
  if (!builder.armed) return wait("waiting for the builder's idle timer to be armed");
  if (builder.running.length >= limits.maxParallelBuilds) {
    return wait(`waiting for a build slot (${builder.running.length} running, max_parallel_builds ${limits.maxParallelBuilds})`);
  }
  const free = builder.memoryGb - builder.reserveGb - (builder.perBuild ? 0 : builder.running.reduce((a, b) => a + b, 0));
  // A build that names no memoryGb is held only by slots: it asks for no share of memory.
  if (build.memoryGb > 0 && build.memoryGb > free) return wait(`waiting for memory: the build needs ${build.memoryGb} GB, ${Math.max(0, free).toFixed(1)} GB is free on the builder`);
  return { action: "start" };
}
