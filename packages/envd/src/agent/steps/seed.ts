import type { StepPayloads } from "../inputs.js";
import { interpolate, type CompiledEnv } from "@pixie/env-spec";
import { jobError, type JobPayloads } from "../../protocol/jobs.js";
import type { DataState, RuntimeHandle, ServiceObservation } from "../../protocol/types.js";
import type { StepEnv } from "../executor.js";
import { envContext, handleOf, hostPaths } from "./common.js";

/**
 * Data, hooks and the rest of readiness (design §7.4): one-shots exited 0 in this boot, healthy
 * services, data-provider and hook markers for this generation, and probes through the gateway.
 */
export async function seed(s: StepEnv): Promise<unknown> {
  const p = s.job.payload as StepPayloads["seed"];
  const h = handleOf(s);
  const c = p.compiled;
  const deadline = (p.bootStartedAt ?? s.ctx.now()) + c.ready.timeoutMs;

  // 2 and 3: one-shots and health, polled until the boot's readiness deadline.
  await until(s, deadline, "services to become ready", async () => {
    const st = await s.runtime.stackStatus(h, c);
    s.observe({ services: st.services });
    return servicesReady(c, st.services, p.bootStartedAt);
  });

  // Cloud emulators' init commands, once their service is healthy, so seeds can use what they create.
  await runCloudInit(s, h, c, deadline);

  // 4: data providers, then after_up hooks, each recorded with a per-generation marker.
  const data: Record<string, DataState> = {};
  for (const spec of Object.values(c.data)) {
    const provider = s.deps.data[spec.provider];
    if (!provider) throw jobError("policy", `data provider ${spec.provider} is not available`, { retryable: false });
    data[spec.name] = await provider.provision({ envId: s.job.envId, generation: s.job.generation, spec, compiled: c, runtime: s.runtime, handle: h, step: s.ctx, bootStartedAt: p.bootStartedAt });
  }
  if (Object.keys(data).length) s.observe({ data });
  await runHooks(s, h, c);
  s.observe({ seededGeneration: s.job.generation });

  // 5: probes through the gateway, which also proves the edge and tunnel path.
  await until(s, deadline, "ready probes to pass", async () => (await failingProbes(s, c)).length === 0, async () => {
    const failing = await failingProbes(s, c);
    return failing.join("; ");
  });

  const plugin = s.ctx.plugins.get(c.project);
  await plugin?.afterReady?.(envContext(s, h, c));
  return { seededGeneration: s.job.generation };
}

/** Why the stack isn't ready yet, or null when it is. */
export function servicesReady(c: CompiledEnv, services: ServiceObservation[], bootStartedAt: number | null): string | null {
  const by = new Map(services.map((x) => [x.name, x]));
  for (const name of c.ready.completed) {
    const svc = by.get(name);
    if (!svc || svc.state !== "exited") return `${name} has not finished`;
    if (bootStartedAt !== null && svc.startedAt !== undefined && svc.startedAt < bootStartedAt) return `${name} has not run in this boot`;
    if (svc.exitCode !== 0) throw jobError("boot_failed", `${name} exited ${svc.exitCode}`, { retryable: false });
  }
  for (const name of c.ready.healthy) {
    const svc = by.get(name);
    if (!svc) return `${name} is not running`;
    if (svc.health === "unhealthy") return `${name} is unhealthy`;
    if (svc.health ? svc.health !== "healthy" : svc.state !== "running") return `${name} is ${svc.health ?? svc.state}`;
  }
  return null;
}

async function runHooks(s: StepEnv, h: RuntimeHandle, c: CompiledEnv): Promise<void> {
  if (!c.hooks.afterUp.length) return;
  const t = await s.runtime.transport(h);
  const dir = `${hostPaths(c).compiledDir}/markers`;
  for (const [i, hook] of c.hooks.afterUp.entries()) {
    const marker = `${dir}/hook-g${s.job.generation}-${i}`;
    if ((await t.run(["test", "-f", marker])).code === 0) continue;
    const r = await s.runtime.exec(h, c, { service: hook.service, argv: ["sh", "-c", hook.command], timeoutMs: 10 * 60_000 });
    if (r.code !== 0) throw jobError("boot_failed", `after_up hook ${i + 1} on ${hook.service} exited ${r.code}; read its output with env_logs`, { retryable: false });
    await t.writeFile(marker, String(s.ctx.now()));
  }
}

/** x-env.cloud init commands (spec-reference cloud), in their service, each with a per-generation marker. */
async function runCloudInit(s: StepEnv, h: RuntimeHandle, c: CompiledEnv, deadline: number): Promise<void> {
  const clouds = Object.values(c.cloud).filter((x) => x.init.length);
  if (!clouds.length) return;
  const t = await s.runtime.transport(h);
  const dir = `${hostPaths(c).compiledDir}/markers`;
  for (const cloud of clouds) {
    await until(s, deadline, `${cloud.service} to become healthy`, async () => {
      const svc = (await s.runtime.stackStatus(h, c)).services.find((x) => x.name === cloud.service);
      if (!svc) return `${cloud.service} is not running`;
      return (svc.health ? svc.health === "healthy" : svc.state === "running") ? null : `${cloud.service} is ${svc.health ?? svc.state}`;
    });
    for (const [i, raw] of cloud.init.entries()) {
      const marker = `${dir}/cloud-${cloud.name}-g${s.job.generation}-${i}`;
      if ((await t.run(["test", "-f", marker])).code === 0) continue;
      // Tokens as in the compose files; `$$` is compose's escape for a literal `$`, which sh -c must see as one.
      const command = interpolate(raw, c.vars).replace(/\$\$/g, "$");
      const r = await s.runtime.exec(h, c, { service: cloud.service, argv: ["sh", "-c", command], timeoutMs: 10 * 60_000 });
      if (r.code !== 0) throw jobError("boot_failed", `cloud ${cloud.name}'s init on ${cloud.service} exited ${r.code}; read its output with env_logs`, { retryable: false });
      await t.writeFile(marker, String(s.ctx.now()));
    }
  }
}

async function failingProbes(s: StepEnv, c: CompiledEnv): Promise<string[]> {
  const out: string[] = [];
  for (const pr of c.ready.probes) {
    const url = `${c.urls[pr.route]}${pr.path}`;
    const status = await s.deps.probe(url, s.ctx.signal, { tenant: s.job.tenant }).catch(() => 0);
    if (!pr.expect.includes(status)) out.push(`${url} answered ${status || "nothing"}, want ${pr.expect.join(" or ")}`);
  }
  return out;
}

/** Polls `check` until it returns true (or null for "no reason left"), failing with a timeout at `deadline`. */
async function until(s: StepEnv, deadline: number, what: string, check: () => Promise<boolean | string | null>, why?: () => Promise<string>): Promise<void> {
  let last = "";
  for (;;) {
    const r = await check();
    if (r === true || r === null) return;
    last = typeof r === "string" ? r : last;
    if (s.ctx.now() >= deadline) {
      const reason = why ? await why() : last;
      throw jobError("timeout", `timed out waiting for ${what}${reason ? `: ${reason}` : ""}`, { retryable: false });
    }
    await s.ctx.heartbeat();
    await s.deps.clock.sleep(s.deps.pollMs ?? 2_000, s.ctx.signal);
  }
}
