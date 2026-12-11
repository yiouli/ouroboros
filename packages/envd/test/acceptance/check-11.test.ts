/**
 * Acceptance check 11 (design §16): with `idle_ttl` set to 30 minutes and the hosted control plane stopped for 90
 * minutes, every VM is `stopped` by the end; after it restarts, `env_list` returns each environment exactly once, and
 * `describe-instances` with `Name=instance-state-name,Values=pending,running,stopping,stopped` shows one instance per
 * environment (G5, G6).
 *
 * The session's environment runs the large stack's spec with `idle_ttl: 30m` (hosted.ts). With the control plane down
 * nobody re-arms a VM's own timer (idle_ttl + 30 minutes): the VMs are every instance tagged with the account
 * executor's id, its environments'; each build's VM is gone once its build ends (GH-983). The executor's own instance is
 * the account's executor, not a VM of its environments, and keeps running.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { MIN } from "./harness.js";
import { HOSTED, api, closeApi, executorInstances, log, ready, sleep, staging, tagOf, taggedInstances, update, type Session } from "./hosted.js";

const DOWN_MS = 90 * MIN;

describe.skipIf(!HOSTED)("check 11: the control plane down 90 minutes; every VM stops, and on restart nothing is doubled (PIXIE_ENV_E2E_BYOC=1)", () => {
  let s: Session;
  let envs: string[] = [];
  const seen: { at: number; states: Record<string, string> }[] = [];

  beforeAll(async () => {
    s = await ready();
    envs = (await (await api(s)).call("env.list", {})).map((e) => e.id);
  }, 3 * 60 * MIN);

  it("with idle_ttl 30m and the control plane stopped for 90 minutes, every VM is stopped by the end", async () => {
    expect(envs).toContain(s.envId);
    const vms = () => taggedInstances("pixie:machine", s.executorId!, "pending,running,stopping,stopped");
    const before = vms();
    expect(before.some((i) => tagOf(i, "pixie:env") === s.envId && i.State.Name === "running"), JSON.stringify(before.map((i) => i.InstanceId))).toBe(true);
    closeApi();
    const asked = Date.now();
    expect(staging(s, "stop")).toBe("stopped");
    const stoppedAt = Date.now();
    // systemctl stop returns once the control plane has exited on SIGTERM: within seconds, plus the SSM round trip
    // (it used to wait out systemd's 90 s and be killed).
    console.log(`the control plane stopped ${Math.round((stoppedAt - asked) / 1000)} s after staging.sh stop`);
    expect(stoppedAt - asked).toBeLessThan(60_000);
    update(s, { controlStoppedAt: stoppedAt });
    log("control plane stopped; waiting 90 minutes");
    try {
      while (Date.now() - stoppedAt < DOWN_MS) {
        await sleep(Math.min(5 * MIN, DOWN_MS - (Date.now() - stoppedAt)));
        const states = Object.fromEntries(vms().map((i) => [`${i.InstanceId} ${tagOf(i, "pixie:role") ?? tagOf(i, "pixie:env") ?? "?"}`, i.State.Name]));
        seen.push({ at: Date.now() - stoppedAt, states });
        log(`${Math.round((Date.now() - stoppedAt) / MIN)} min: ${JSON.stringify(states)}`);
      }
    } finally {
      expect(staging(s, "start")).toBe("started");
      update(s, { controlStartedAt: Date.now() });
    }
    const end = seen.at(-1)!.states;
    console.log(`every VM by the end of the 90 minutes: ${JSON.stringify(end)}; first all stopped at ${Math.round((seen.find((x) => Object.values(x.states).every((v) => v === "stopped"))?.at ?? NaN) / MIN)} min`);
    // The environment's VM at least; no builder is kept (GH-983).
    expect(Object.keys(end).length).toBeGreaterThanOrEqual(1);
    expect(Object.values(end).every((v) => v === "stopped"), JSON.stringify(end)).toBe(true);
    // The account's executor itself ran on through the outage.
    expect(executorInstances(s).length).toBe(1);
  }, DOWN_MS + 30 * MIN);

  it("after the restart, env_list returns each environment exactly once, and describe-instances shows one instance per environment", async () => {
    // The control plane answers again: the client role's calls go through once it does.
    let list: { id: string; phase: string }[] = [];
    for (let i = 0; i < 60; i++) {
      try { list = await (await api(s)).call("env.list", {}); break; } catch (e) { closeApi(); log(`env_list: ${(e as Error).message.slice(0, 120)}`); await sleep(10_000); }
    }
    const ids = list.map((e) => e.id);
    expect(ids.sort()).toEqual([...envs].sort());
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of envs) {
      const instances = taggedInstances("pixie:env", id, "pending,running,stopping,stopped");
      expect(instances.map((i) => i.InstanceId), id).toHaveLength(1);
    }
    console.log(`after the restart: ${JSON.stringify(list.map((e) => [e.id, e.phase]))}`);
  }, 20 * MIN);
});
