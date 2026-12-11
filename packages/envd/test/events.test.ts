import { describe, expect, it } from "vitest";
import type { ControlEvent } from "../src/protocol/control.js";
import { GatewayRoutes } from "../src/local/events.js";
import { FakeExposer, harness, WT } from "./fakes.js";

/** Reads events from the control plane until `n` have arrived. */
async function take(it: AsyncIterable<ControlEvent>, n: number, ac: AbortController): Promise<ControlEvent[]> {
  const out: ControlEvent[] = [];
  for await (const e of it) {
    out.push(e);
    if (out.length >= n) break;
  }
  ac.abort();
  return out;
}

describe("I12 events (SEAM-11)", () => {
  it("replay every ControlEvent after a cursor, in order, then the ones that follow", async () => {
    const h = harness();
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    const all = h.store.eventsSince(undefined, 1000);
    // Phases in order, the sync's routes before ready, and each job's progress.
    expect(all.filter((e) => e.type === "phase").map((e) => (e as { phase: string }).phase))
      .toEqual(["provisioning", "syncing", "building", "starting", "seeding", "ready"]);
    const routes = all.findIndex((e) => e.type === "routes");
    expect(routes).toBeGreaterThan(-1);
    expect(routes).toBeLessThan(all.findIndex((e) => e.type === "phase" && e.phase === "ready"));
    expect(all.some((e) => e.type === "job" && e.env === st.id && e.kind === "sync")).toBe(true);
    expect(all.map((e) => Number(e.cursor))).toEqual([...all.map((e) => Number(e.cursor))].sort((a, b) => a - b));

    const mid = all[4]!.cursor;
    const ac = new AbortController();
    expect(await take(h.control.events(mid, ac.signal), all.length - 5, ac)).toEqual(all.slice(5));

    // A reader caught up waits for the next event and gets it.
    const live = new AbortController();
    const next = (async () => {
      for await (const e of h.control.events(all.at(-1)!.cursor, live.signal)) if (e.type === "phase") return live.abort(), e;
    })();
    await h.controller.sleep(st.id);
    await h.executor.drain();
    expect(await next).toMatchObject({ type: "phase", env: st.id, phase: "sleeping" });
    expect(Number((await next)!.cursor)).toBeGreaterThan(Number(all.at(-1)!.cursor));
  });
});

describe("the local API's gateway routes (SEAM-11, SEAM-1)", () => {
  it("registers an env's routes when it is ready, marks them sleeping on sleep, and removes them on destroy", async () => {
    const h = harness();
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    expect(h.exposer.routes.get(st.id)?.map((r) => r.hostname)).toEqual([`web.${st.slug}.localhost`, `api.${st.slug}.localhost`]);
    expect(h.exposer.sleeping.get(st.id)).toBe(false);
    await h.controller.sleep(st.id);
    await h.executor.drain();
    expect(h.exposer.sleeping.get(st.id)).toBe(true);
    await h.controller.down(st.id);
    await h.executor.drain();
    expect(h.exposer.routes.has(st.id)).toBe(false);
  });

  it("registers them again from the events alone after a restart, and sends gateway hits back as activity", async () => {
    const h = harness();
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    const exposer = new FakeExposer();
    const fresh = new GatewayRoutes({ control: h.control, exposer, rpc: h.executor, clock: h.clock });
    fresh.start();
    await fresh.until(h.store.eventsSince(undefined, 1000).at(-1)!.cursor);
    expect(exposer.routes.get(st.id)?.map((r) => r.name)).toEqual(["web", "api"]);
    const before = h.store.getEnv(st.id)!.last_activity_at;
    h.clock.advance(60_000);
    exposer.hit(st.id);
    await new Promise((r) => setTimeout(r, 20));
    expect(h.store.getEnv(st.id)!.last_activity_at).toBe(before + 60_000);
    fresh.stop();
  });

  it("RLY-12: looks an env's record up once for many gateway requests, not on each: hosted, every lookup is an I12 call the control plane rate-limits", async () => {
    const h = harness();
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    const upstreams = new Map<string, () => Promise<unknown>>();
    const exposer = Object.assign(new FakeExposer(), { register(id: string, _r: unknown, up: () => Promise<unknown>) { upstreams.set(id, up); } });
    let finds = 0;
    const control = new Proxy(h.control, { get: (t, k) => (k === "find" ? (id: string) => { finds++; return t.find(id); } : (t as never)[k]) });
    const routes = new GatewayRoutes({ control, exposer, rpc: h.executor, clock: h.clock });
    routes.start();
    await routes.until(h.store.eventsSince(undefined, 1000).at(-1)!.cursor);
    for (let i = 0; i < 100; i++) await upstreams.get(st.id)!();
    expect(finds).toBe(1);
    // A while later, or once the env changes, the record is read again.
    h.clock.advance(31_000);
    await upstreams.get(st.id)!();
    expect(finds).toBe(2);
    await h.control.sleep(st.id);
    await h.executor.drain();
    await routes.until(h.store.eventsSince(undefined, 1000).at(-1)!.cursor);
    await upstreams.get(st.id)!().catch(() => {});
    expect(finds).toBe(3);
    routes.stop();
  });
});

describe("the gateway's routes when the event stream closes (#555)", () => {
  it("follows the events again from where it was, so an env that is ready afterwards is served", async () => {
    const exposer = new FakeExposer();
    const asked: (string | undefined)[] = [];
    const later: ControlEvent[] = [
      { type: "routes", env: "env_new", slug: "main-79d9", cursor: "8", routes: [{ name: "web", kind: "http", hostname: "web.main-79d9.localhost" }], wakeOnRequest: true } as unknown as ControlEvent,
      { type: "phase", env: "env_new", phase: "ready", cursor: "9" } as unknown as ControlEvent,
    ];
    const control = {
      // The first stream ends the way a closed websocket ends it: with no error. The next starts after its cursor.
      async *events(since?: string) {
        asked.push(since);
        if (asked.length === 1) { yield { type: "phase", env: "env_old", phase: "destroyed", cursor: "7" } as unknown as ControlEvent; return; }
        for (const e of later) yield e;
        await new Promise(() => {});
      },
      activity: async () => {}, find: async () => null,
    };
    const routes = new GatewayRoutes({ control: control as never, exposer, rpc: { upstream: async () => ({ host: "127.0.0.1", port: 1 }) } as never, clock: { now: () => Date.now() } as never, retryMs: 10 });
    routes.start();
    for (let i = 0; i < 100 && !exposer.routes.has("env_new"); i++) await new Promise((r) => setTimeout(r, 10));
    expect(exposer.routes.get("env_new")?.map((r) => r.hostname)).toEqual(["web.main-79d9.localhost"]);
    expect(asked).toEqual([undefined, "7"]);
    routes.stop();
  });
});
