import { jobError } from "../../protocol/jobs.js";
import type { JobPayloads } from "../../protocol/jobs.js";
import type { HostSpec, ObservedPatch } from "../../protocol/types.js";
import type { StepEnv } from "../executor.js";

/** Refuses a host past the operator profile's limits, counting the hosts the runtime itself reports. */
async function withinLimits(s: StepEnv, host: HostSpec): Promise<void> {
  const limits = s.deps.limits;
  if (!limits || !s.runtime.liveHosts) return;
  const others = (await s.runtime.liveHosts(host, limits.machineId)).filter((id) => id !== host.envId).length;
  const over = others >= limits.maxActiveEnvs ? `${limits.maxActiveEnvs} active envs (limits.max_active_envs)`
    : !s.runtime.caps.remote && others >= limits.maxLocalEnvs ? `${limits.maxLocalEnvs} local envs (limits.local.max_envs)` : null;
  if (over) throw jobError("policy", `the operator profile allows ${over}, and ${others} are running; refusing to provision another`, { retryable: false });
}

/** Host running and bootstrapped, with its self-stop timer armed (design §7.3). */
export async function provision(s: StepEnv): Promise<unknown> {
  const p = s.job.payload as JobPayloads["provision"];
  await withinLimits(s, p.host);
  const h = await s.runtime.ensureHost(p.host, s.ctx);
  s.observe({ handle: h });
  if (Array.isArray(h.resources)) s.observe({ resources: h.resources as NonNullable<ObservedPatch["resources"]> });
  await s.runtime.armExpiry(h, p.host.expiry.idleUntil);
  const obs = await s.runtime.inspectHost(h);
  s.observe({ host: obs });
  if (s.runtime.caps.selfExpiry && obs.expiryArmedUntil === null) {
    throw jobError("policy", "the host's self-stop timer did not arm", { retryable: true });
  }
  return { handle: h };
}
