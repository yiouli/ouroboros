import { describe, expect, it } from "vitest";
import { admit, decide, DEFAULT_LIMITS, type EnvView } from "../src/control/reconcile.js";
import type { JobKind } from "../src/protocol/jobs.js";

const NOW = 1_000_000_000;
const base: EnvView = {
  phase: "ready", generation: 1, servedGeneration: 1, hasHost: true, keep: false,
  idleDeadline: NOW + 1, hardDeadline: NOW + 10, onIdle: "sleep", onMax: "destroy",
  wantDestroy: false, wantSleep: false, desiredTreeId: "t1", syncedTreeId: "t1",
  selfExpiry: false, expiryArmedUntil: null, activeJob: null, lastJob: { kind: "seed", generation: 1, state: "succeeded" },
};
const v = (o: Partial<EnvView>): EnvView => ({ ...base, ...o });
const done = (kind: JobKind, generation = 1) => ({ kind, generation, state: "succeeded" as const });

describe("decide: phase × observed state × generation × clock", () => {
  it.each<[string, Partial<EnvView>, unknown]>([
    ["a new env provisions", { phase: "requested", hasHost: false, lastJob: null }, { action: "enqueue", kind: "provision", phase: "provisioning" }],
    ["provisioned → sync", { phase: "provisioning", lastJob: done("provision") }, { action: "enqueue", kind: "sync", phase: "syncing" }],
    ["synced → build", { phase: "syncing", lastJob: done("sync") }, { action: "enqueue", kind: "build", phase: "building" }],
    ["built → start", { phase: "building", lastJob: done("build") }, { action: "enqueue", kind: "start", phase: "starting" }],
    ["started → seed", { phase: "starting", lastJob: done("start") }, { action: "enqueue", kind: "seed", phase: "seeding" }],
    ["seeded → ready, serving this generation", { phase: "seeding", lastJob: done("seed") }, { action: "transition", phase: "ready", served: true }],
    ["ready and current waits", {}, { action: "wait", reason: "ready" }],
    ["ready with a newer generation syncs (no provision)", { generation: 2 }, { action: "enqueue", kind: "sync", phase: "syncing" }],
    ["a running job blocks every decision", { generation: 2, activeJob: { kind: "build", generation: 1 } }, { action: "wait", reason: "build is running" }],
    ["a step done for an older generation restarts at sync", { phase: "building", generation: 3, lastJob: done("build", 2) }, { action: "enqueue", kind: "sync", phase: "syncing" }],
    ["…or at provision when there is no host yet", { phase: "provisioning", generation: 2, hasHost: false, lastJob: done("provision", 1) }, { action: "enqueue", kind: "provision", phase: "provisioning" }],
    ["a phase whose step failed or never ran re-runs it (retry, crash recovery)", { phase: "starting", lastJob: { kind: "start", generation: 1, state: "failed" } }, { action: "enqueue", kind: "start", phase: "starting" }],
    ["a phase whose step never ran (the last job is an earlier step's) runs it", { phase: "starting", lastJob: done("build") }, { action: "enqueue", kind: "start", phase: "starting" }],
    ["…and so does seeding after a start", { phase: "seeding", lastJob: done("start") }, { action: "enqueue", kind: "seed", phase: "seeding" }],
    ["failed waits for a person or env_up", { phase: "failed", lastJob: { kind: "start", generation: 1, state: "failed" } }, { action: "wait", reason: "failed: run env_up or pixie-env retry" }],
    ["env_down destroys from any live phase", { phase: "building", wantDestroy: true }, { action: "enqueue", kind: "destroy", phase: "destroying" }],
    ["destroying finishes", { phase: "destroying", wantDestroy: true, lastJob: done("destroy") }, { action: "transition", phase: "destroyed" }],
    ["a destroy env_up took back comes back from the start once it finishes (GH-612)", { phase: "destroying", generation: 2, hasHost: false, lastJob: done("destroy", 1) }, { action: "transition", phase: "requested" }],
    ["…but not while env_down still wants it gone", { phase: "destroying", generation: 2, wantDestroy: true, lastJob: done("destroy", 1) }, { action: "transition", phase: "destroyed" }],
    ["a destroy taken back still finishes first", { phase: "destroying", generation: 2, lastJob: done("seed", 1) }, { action: "enqueue", kind: "destroy", phase: "destroying" }],
    ["destroyed is terminal", { phase: "destroyed", wantDestroy: true }, { action: "wait", reason: "destroyed" }],
    ["env_sleep sleeps a ready env", { wantSleep: true }, { action: "enqueue", kind: "sleep" }],
    ["a finished sleep moves to sleeping", { wantSleep: true, lastJob: done("sleep") }, { action: "transition", phase: "sleeping" }],
    ["a finished sleep moves to sleeping after env_up cleared the request", { wantSleep: false, lastJob: done("sleep") }, { action: "transition", phase: "sleeping" }],
    ["sleeping stays asleep", { phase: "sleeping", wantSleep: true }, { action: "wait", reason: "sleeping" }],
    ["env_up wakes a sleeper", { phase: "sleeping", wantSleep: false }, { action: "enqueue", kind: "wake", phase: "waking" }],
    ["woken with the same code starts warm", { phase: "waking", lastJob: done("wake") }, { action: "enqueue", kind: "start", phase: "starting" }],
    ["woken with new code syncs first", { phase: "waking", lastJob: done("wake"), desiredTreeId: "t2" }, { action: "enqueue", kind: "sync", phase: "syncing" }],
  ])("%s", (_, o, want) => {
    expect(decide(v(o), NOW, DEFAULT_LIMITS)).toEqual(want);
  });
});

describe("decide: clock and limits", () => {
  it.each<[string, Partial<EnvView>, unknown]>([
    ["idle deadline passed → sleep", { idleDeadline: NOW }, { action: "enqueue", kind: "sleep" }],
    ["idle with on_idle destroy → destroy", { idleDeadline: NOW, onIdle: "destroy" }, { action: "enqueue", kind: "destroy", phase: "destroying" }],
    ["max age passed → destroy", { hardDeadline: NOW }, { action: "enqueue", kind: "destroy", phase: "destroying" }],
    ["max age passed on a sleeper → destroy", { phase: "sleeping", wantSleep: true, hardDeadline: NOW }, { action: "enqueue", kind: "destroy", phase: "destroying" }],
    ["max age with keep → nothing", { hardDeadline: NOW, keep: true }, { action: "wait", reason: "ready" }],
    ["max age with on_max sleep → sleep", { hardDeadline: NOW, onMax: "sleep" }, { action: "enqueue", kind: "sleep" }],
    ["a failed env past max age is destroyed", { phase: "failed", hardDeadline: NOW }, { action: "enqueue", kind: "destroy", phase: "destroying" }],
    ["remote timer behind the wanted expiry → extend", { selfExpiry: true, idleDeadline: NOW + 3_600_000, expiryArmedUntil: NOW + 30 * 60_000 }, { action: "enqueue", kind: "extend" }],
    ["remote timer within the margin → nothing", { selfExpiry: true, idleDeadline: NOW + 3_600_000, expiryArmedUntil: NOW + 80 * 60_000 }, { action: "wait", reason: "ready" }],
    ["remote timer far past the wanted expiry (the spec shortened idle_ttl) → extend, earlier", { selfExpiry: true, idleDeadline: NOW + 30 * 60_000, expiryArmedUntil: NOW + 270 * 60_000 }, { action: "enqueue", kind: "extend" }],
    ["remote timer past the wanted expiry within the margin → nothing", { selfExpiry: true, idleDeadline: NOW + 30 * 60_000, expiryArmedUntil: NOW + 70 * 60_000 }, { action: "wait", reason: "ready" }],
  ])("%s", (_, o, want) => {
    expect(decide(v(o), NOW, DEFAULT_LIMITS)).toEqual(want);
  });

  it("leaves limits to admission: a requested env over max_active_envs still queues its provision", () => {
    expect(decide(v({ phase: "requested", hasHost: false, lastJob: null }), NOW, { ...DEFAULT_LIMITS, maxActiveEnvs: 2 }))
      .toEqual({ action: "enqueue", kind: "provision", phase: "provisioning" });
  });
});

describe("admit: a queued job over a limit waits (design §8.5)", () => {
  const free = { holdingEnvs: 0, holdingLocalEnvs: 0, freeMemGb: 64 };
  it.each<[string, Parameters<typeof admit>[0], boolean, Partial<typeof free>, string | null]>([
    ["a provision under max_active_envs runs", "provision", false, { holdingEnvs: 11 }, null],
    ["a provision at max_active_envs waits", "provision", false, { holdingEnvs: 12 }, "waiting for capacity: 12 active envs (limits.max_active_envs)"],
    ["a local provision at limits.local.max_envs waits", "provision", true, { holdingEnvs: 2, holdingLocalEnvs: 2 }, "waiting for capacity: 2 local envs (limits.local.max_envs)"],
    ["a remote provision ignores the local limit", "provision", false, { holdingEnvs: 2, holdingLocalEnvs: 2 }, null],
    ["a wake at max_active_envs waits, since it takes a slot back", "wake", false, { holdingEnvs: 12 }, "waiting for capacity: 12 active envs (limits.max_active_envs)"],
    ["an env's build step holds no build slot: the image API admits its image builds", "build", false, {}, null],
    ["a local provision under limits.local.min_free_mem_gb free waits", "provision", true, { freeMemGb: 7.94 }, "waiting for memory: 7.9 GB free; local envs need 8 GB (limits.local.min_free_mem_gb)"],
    ["a local wake under it waits too", "wake", true, { freeMemGb: 2 }, "waiting for memory: 2.0 GB free; local envs need 8 GB (limits.local.min_free_mem_gb)"],
    ["a local provision with that much free runs", "provision", true, { freeMemGb: 8 }, null],
    ["a remote provision ignores this machine's memory", "provision", false, { freeMemGb: 1 }, null],
    ["other steps are never held", "sync", false, { holdingEnvs: 99, freeMemGb: 0 }, null],
  ])("%s", (_, kind, local, load, want) => {
    expect(admit(kind, local, { ...DEFAULT_LIMITS, minFreeMemGb: 8 }, { ...free, ...load })).toBe(want);
  });
});
