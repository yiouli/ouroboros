import { describe, expect, it } from "vitest";
import { compile, computeDigests, loadSpec, planBuilds, selectServices, SpecError, type CompileContext } from "../src/index.js";
import { FakeTree, fixtureFiles, memFs, ROOT } from "./helpers.js";

const load = () => loadSpec({ repoRoot: ROOT }, memFs(fixtureFiles("generic")));

describe("selectServices (GH-1149)", () => {
  it("keeps the named services and what they reach through depends_on", async () => {
    const s = selectServices(await load(), ["web"]);
    expect(s.selected).toEqual(["api", "web"]);
    expect(Object.keys(s.services).sort()).toEqual(["api", "web"]);
  });

  it("keeps only the routes, builds, gate entries, hooks, data and cloud of the kept services", async () => {
    const x = selectServices(await load(), ["web"]).xenv;
    expect(Object.keys(x.expose).sort()).toEqual(["api", "web"]);
    expect(Object.keys(x.build).sort()).toEqual(["api", "web"]);
    expect(x.ready.completed).toEqual([]);
    expect(x.ready.healthy).toEqual(["api", "web"]);
    expect(x.ready.probes.map((p) => p.route)).toEqual(["api", "web"]);
    expect(x.hooks.afterUp.map((h) => h.service)).toEqual(["api"]);
    // The data provider runs migrate, which web doesn't reach; localstack's cloud init goes with localstack.
    expect(x.data).toEqual({});
    expect(x.cloud).toEqual({});
  });

  it("drops a probe whose route goes with a dropped service", async () => {
    const x = selectServices(await load(), ["postgres"]).xenv;
    expect(Object.keys(x.expose)).toEqual(["db"]);
    expect(x.ready.probes).toEqual([]);
    expect(x.ready.healthy).toEqual([]);
  });

  it("refuses a name that isn't an active service, listing the ones there are", async () => {
    const spec = await load();
    expect(() => selectServices(spec, ["nope"])).toThrow(SpecError);
    // storybook is only in the tools profile, which the spec doesn't turn on.
    expect(() => selectServices(spec, ["web", "storybook"])).toThrow(/storybook.*api, localstack, migrate, postgres, realtime, web/);
  });

  it("compiles only the selection's builds and records it", async () => {
    const spec = selectServices(await load(), ["web"]);
    const base = { slug: "feat-login-3f9a", gateway: { port: 7480, domain: "localhost" }, dataOutputs: {} };
    const tree = new FakeTree({ "services/api/Dockerfile": "1", "apps/web/Dockerfile": "2" });
    const ctx: CompileContext = {
      envId: "env_01", generation: 1, runtime: "local-compose",
      paths: { root: "/work/repo", compiledDir: "/state/envs/env_01/compiled" },
      secretNames: [], digests: await computeDigests(planBuilds(spec, base), tree, "tree"), ...base,
    };
    const out = compile(spec, ctx);
    expect(out.builds.map((b) => b.service).sort()).toEqual(["api", "web"]);
    expect(out.services).toEqual(["api", "web"]);
    expect(out.selected).toEqual(["api", "web"]);
    expect(out.files["edge.Caddyfile"]).not.toContain("rt--");
  });

  it("leaves a compile without a selection as it was", async () => {
    const spec = await load();
    expect(spec.selected).toBeUndefined();
  });
});
