import { describe, expect, it } from "vitest";
import { harness, WT } from "./fakes.js";

const P = "user:alice";

describe("env_up's services (GH-1149)", () => {
  it("builds, starts and waits on only the named services, with the edge proxy", async () => {
    const h = harness();
    const st = await h.local.up(P, { worktree: WT, services: ["web"] });
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("ready");
    expect(h.runtime.upServices.at(-1)).toEqual(["web", "pixie-edge"]);
    const summary = h.store.getEnv(st.id)!.observed.summary!;
    expect(summary.builds).toEqual(["web"]);
    expect(summary.services).toEqual(["web"]);
    // The api route, its probe, its after_up hook and the migrate job go with the services web doesn't reach.
    expect(summary.routes.map((r) => r.name)).toEqual(["web"]);
  });

  it("returns at once for the same services, and starts a new generation of the same env for others", async () => {
    const h = harness();
    const first = await h.local.up(P, { worktree: WT, services: ["web"] });
    await h.executor.drain();
    const same = await h.local.up(P, { worktree: WT, services: ["web"] });
    expect(same.generation).toBe(first.generation);

    const more = await h.local.up(P, { worktree: WT, services: ["api", "web"] });
    expect(more.id).toBe(first.id);
    expect(more.generation).toBe(first.generation + 1);
    await h.executor.drain();
    expect((await h.controller.status(more.id)).phase).toBe("ready");
    expect(h.runtime.upServices.at(-1)).toEqual(["api", "web", "pixie-edge"]);

    // No list is every service again.
    const all = await h.local.up(P, { worktree: WT });
    expect(all.generation).toBe(more.generation + 1);
    await h.executor.drain();
    expect(h.runtime.upServices.at(-1)).toBeUndefined();
    expect(h.store.getEnv(all.id)!.observed.summary!.builds.sort()).toEqual(["api", "migrate", "web"]);
  });

  it("refuses a service the spec doesn't have before it makes an env", async () => {
    const h = harness();
    await expect(h.local.up(P, { worktree: WT, services: ["nope"] })).rejects.toThrow(/no service named nope; the services are api, migrate, postgres, web/);
    expect(await h.controller.list()).toEqual([]);
  });
});
