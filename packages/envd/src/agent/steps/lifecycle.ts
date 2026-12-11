import type { StepPayloads } from "../inputs.js";
import { jobError, type HoldRenewal, type JobPayloads } from "../../protocol/jobs.js";
import type { ObservedPatch, SweeperState } from "../../protocol/types.js";
import type { ManagedSnapshot, ManagedVolume, RuntimeReaper } from "../../runtime/types.js";
import type { StepEnv } from "../executor.js";
import { handleOf } from "./common.js";

/** EC2: stop the instance (disk kept), after reading what it used. Local: compose stop. */
export async function sleep(s: StepEnv): Promise<unknown> {
  const h = handleOf(s);
  // A VM that can't say what it used still sleeps: the reading only informs a warning.
  const peak = await s.runtime.peak?.(h).catch((e: Error) => void s.ctx.log({ level: "warn", msg: `reading what the VM used failed: ${e.message}` }));
  await s.runtime.sleepHost(h, s.ctx);
  s.observe({ host: await s.runtime.inspectHost(h), services: [], ...(peak ? { peak } : {}) });
  return {};
}

/** Host started and its expiry armed again. */
export async function wake(s: StepEnv): Promise<unknown> {
  const p = s.job.payload as JobPayloads["wake"];
  const h = handleOf(s);
  if (p.restore) {
    // The sweeper removed the VM: a new one is made from its snapshot, then it carries on as a warm wake.
    const restored = await s.runtime.ensureHost(p.restore, s.ctx);
    s.observe({ handle: restored });
    await s.runtime.armExpiry(restored, p.expiryUntil);
    s.observe({ host: await s.runtime.inspectHost(restored) });
    return { restoredFrom: p.restore.restoreFrom };
  }
  await s.runtime.wakeHost(h, s.ctx);
  await s.runtime.armExpiry(h, p.expiryUntil);
  s.observe({ host: await s.runtime.inspectHost(h) });
  return {};
}

/** Host and resources gone. Idempotent: a missing host counts as destroyed. */
export async function destroy(s: StepEnv): Promise<unknown> {
  const p = s.job.payload as StepPayloads["destroy"];
  // The env stops waiting on its image builds first; one no other env or caller waits on is cancelled.
  await s.deps.builder.release(s.job.envId);
  if (!p.handle) return {};
  await s.runtime.down(p.handle, null, { volumes: true }, s.ctx).catch((err) => {
    s.ctx.log({ level: "warn", msg: `compose down failed: ${err instanceof Error ? err.message : String(err)}` });
  });
  await s.runtime.destroyHost(p.handle, s.ctx);
  s.observe({ handle: null, services: [], host: { state: "terminated", bootstrapped: false, expiryArmedUntil: null } });
  if (Array.isArray(p.handle.resources)) {
    s.observe({ resources: (p.handle.resources as NonNullable<ObservedPatch["resources"]>).map((r) => ({ ...r, deleted: true })) });
  }
  return {};
}

/**
 * Re-arms the host's self-stop timer. A host that isn't running, such as a VM whose own timer already stopped it,
 * has nothing to stop and can't be reached to arm (GH-603): its state is recorded, which ends the re-arming, and the
 * job succeeds, so a sleep queued behind it goes ahead.
 */
export async function extend(s: StepEnv): Promise<unknown> {
  const p = s.job.payload as JobPayloads["extend"];
  const h = handleOf(s);
  const host = await s.runtime.inspectHost(h);
  if (host.state !== "running") {
    s.observe({ host });
    s.ctx.log({ level: "info", msg: `the host is ${host.state}: its self-stop timer has nothing left to stop, so it isn't armed` });
    return { armedUntil: null };
  }
  const armed = await s.runtime.armExpiry(h, p.until);
  s.observe({ host: { ...host, expiryArmedUntil: armed } });
  return { armedUntil: armed };
}

/** Back to the post-seed data state (design §10). */
export async function resetData(s: StepEnv): Promise<unknown> {
  const p = s.job.payload as StepPayloads["reset_data"];
  const h = handleOf(s);
  const out: Record<string, unknown> = {};
  for (const spec of Object.values(p.compiled.data)) {
    const provider = s.deps.data[spec.provider];
    if (!provider) continue;
    out[spec.name] = await provider.reset({ envId: s.job.envId, generation: s.job.generation, spec, compiled: p.compiled, runtime: s.runtime, handle: h, step: s.ctx });
  }
  return out;
}

/** Lists this machine's managed cloud resources, or carries out a reap plan (design §8.3). */
export async function reapScan(s: StepEnv): Promise<unknown> {
  const p = s.job.payload as JobPayloads["reap_scan"];
  const reaper = s.runtime.reaper;
  if (!reaper) throw jobError("policy", `runtime ${p.runtime} has no cloud resources to reap`, { retryable: false });
  if (p.purge) {
    // An organization's account is being deleted: what it kept here goes, and the control plane is told how much.
    const tenant = (p.scope as { tenant?: string }).tenant;
    if (!s.deps.purgeTenant || !tenant) throw jobError("policy", "this executor keeps nothing by organization to delete", { retryable: false });
    const purged = await s.deps.purgeTenant(tenant, s.ctx);
    s.ctx.log({ level: "warn", msg: `deleted what ${tenant} kept on this executor: ${Object.entries(purged).map(([k, n]) => `${n} ${k}`).join(", ")}` });
    return { purged };
  }
  if (p.actions) {
    for (const id of p.actions.stop) {
      await reaper.stop(p.scope, id);
      s.ctx.log({ level: "warn", msg: `reaper stopped orphan ${id}` });
    }
    for (const id of p.actions.terminate) {
      await reaper.terminate(p.scope, id);
      s.ctx.log({ level: "warn", msg: `reaper terminated orphan ${id}` });
    }
    return { done: p.actions };
  }
  const scope = { ...p.scope, machineId: p.machineId };
  // The sweeper's last run is read beside the renewal, so a scan takes no longer for it.
  const renewAndRead = async () => Object.assign({}, ...(await Promise.all([renewHolds(s, reaper, scope, p.holds), sweeper(s, reaper, scope)])));
  if (p.renewOnly) return renewAndRead();
  const instances = await reaper.managed(scope);
  return { instances, ...(await builderVolumes(s, reaper, scope)), ...(await snapshots(s, reaper, scope)), ...(await renewAndRead()) };
}

/**
 * This machine's snapshots, so the control plane can tell an env the sweeper removed (design §12.5, Restore).
 * Without them the scan says nothing about envs whose VM is gone: a failed lookup must never read as "no snapshot".
 */
async function snapshots(s: StepEnv, reaper: RuntimeReaper, scope: { region: string; machineId: string; tenant?: string }): Promise<{ snapshots?: ManagedSnapshot[] }> {
  if (!reaper.snapshots) return {};
  try {
    const found = await reaper.snapshots(scope);
    return found ? { snapshots: found } : {};
  } catch (e) {
    s.ctx.log({ level: "warn", msg: `reaper skipped the snapshot lookup, so it decides nothing about envs whose VM is gone: ${e instanceof Error ? e.message : String(e)}` });
    return {};
  }
}

/** The region's account sweeper, for env_status (design §12.5). A failed read leaves it out of the result. */
async function sweeper(s: StepEnv, reaper: RuntimeReaper, scope: { region: string }): Promise<{ sweeper?: SweeperState }> {
  if (!reaper.sweeper) return {};
  try {
    const state = await reaper.sweeper(scope);
    return state ? { sweeper: state } : {};
  } catch (e) {
    s.ctx.log({ level: "warn", msg: `reading the account sweeper's last run failed: ${e instanceof Error ? e.message : String(e)}` });
    return {};
  }
}

/**
 * Renews the holds the control plane sent (design §12.5). A renewal that fails leaves the old tags, and the scan
 * still reports what it found; the result then carries no renewal, which env_status shows as `renewing: false`.
 */
async function renewHolds(s: StepEnv, reaper: RuntimeReaper, scope: { region: string; machineId: string; tenant?: string }, holds: JobPayloads["reap_scan"]["holds"]): Promise<{ renewal?: HoldRenewal }> {
  if (!holds || !reaper.renew) return {};
  try {
    return { renewal: await reaper.renew(scope, holds) };
  } catch (e) {
    s.ctx.log({ level: "error", msg: `renewing holds failed: ${e instanceof Error ? e.message : String(e)}` });
    return {};
  }
}

/**
 * The builder's data volumes, for the control plane to report any that no builders row names; never deleted.
 * The report is advisory, so a failed lookup, such as a role set up without `--builder` that can't call
 * DescribeVolumes, leaves it out rather than stopping the scan from reaping instances.
 */
async function builderVolumes(s: StepEnv, reaper: RuntimeReaper, scope: { region: string; machineId: string; tenant?: string }): Promise<{ volumes?: ManagedVolume[] }> {
  if (!reaper.builderVolumes) return {};
  try {
    return { volumes: await reaper.builderVolumes(scope) };
  } catch (e) {
    s.ctx.log({ level: "warn", msg: `reaper skipped the builder volume report: ${e instanceof Error ? e.message : String(e)}` });
    return {};
  }
}
