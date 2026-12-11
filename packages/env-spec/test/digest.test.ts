import { describe, expect, it } from "vitest";
import { buildDigest, computeDigests, loadSpec, planBuilds, type BuildInput } from "../src/index.js";
import { FakeTree, fixtureFiles, memFs, ROOT } from "./helpers.js";

const TREE = {
  "services/api/src/index.ts": "a1",
  "services/api/Dockerfile": "d1",
  "packages/shared/index.ts": "s1",
  "apps/web/page.tsx": "w1",
  "apps/web/Dockerfile": "wd",
  "pnpm-lock.yaml": "l1",
  "README.md": "r1",
};
const api: BuildInput = {
  service: "api", context: "services/api", dockerfile: "services/api/Dockerfile", args: {},
  pathspecs: [":(glob)services/api/**", ":(glob)packages/**", "pnpm-lock.yaml", "services/api/Dockerfile"],
};

describe("build digests (design §5.7)", () => {
  it("is stable for the same tree", async () => {
    expect(await buildDigest(api, new FakeTree(TREE), "t")).toBe(await buildDigest(api, new FakeTree({ ...TREE }), "t"));
  });

  it.each([
    ["the service's own source", "services/api/src/index.ts"],
    ["a shared package", "packages/shared/index.ts"],
    ["the lockfile", "pnpm-lock.yaml"],
    ["the Dockerfile", "services/api/Dockerfile"],
  ])("changes when %s changes", async (_, path) => {
    const before = await buildDigest(api, new FakeTree(TREE), "t");
    expect(await buildDigest(api, new FakeTree({ ...TREE, [path]: "changed" }), "t")).not.toBe(before);
  });

  it.each([["another service's source", "apps/web/page.tsx"], ["an unrelated file", "README.md"]])(
    "ignores %s", async (_, path) => {
      const before = await buildDigest(api, new FakeTree(TREE), "t");
      expect(await buildDigest(api, new FakeTree({ ...TREE, [path]: "changed" }), "t")).toBe(before);
    },
  );

  it("ignores an added file outside the pathspecs, counts one inside", async () => {
    const before = await buildDigest(api, new FakeTree(TREE), "t");
    expect(await buildDigest(api, new FakeTree({ ...TREE, "docs/new.md": "n" }), "t")).toBe(before);
    expect(await buildDigest(api, new FakeTree({ ...TREE, "services/api/src/new.ts": "n" }), "t")).not.toBe(before);
  });

  it("counts resolved build args and the target", async () => {
    const t = new FakeTree(TREE);
    const base = await buildDigest(api, t, "t");
    expect(await buildDigest({ ...api, args: { X: "1" } }, t, "t")).not.toBe(base);
    expect(await buildDigest({ ...api, args: { X: "1" } }, t, "t")).not.toBe(await buildDigest({ ...api, args: { X: "2" } }, t, "t"));
    expect(await buildDigest({ ...api, target: "worker" }, t, "t")).not.toBe(base);
  });
});

describe("planBuilds and computeDigests on the generic fixture", () => {
  const ctx = (port: number) => ({ slug: "feat-1234", gateway: { port, domain: "localhost" }, dataOutputs: {} });

  it("substitutes URL tokens into build args, so a URL change rebuilds the web image", async () => {
    const spec = await loadSpec({ repoRoot: ROOT }, memFs(fixtureFiles("generic")));
    const tree = new FakeTree(TREE);
    const a = planBuilds(spec, ctx(7480));
    const b = planBuilds(spec, ctx(7481));
    const web = a.find((x) => x.service === "web")!;
    expect(web.args).toEqual({ NODE_ENV: "production", NEXT_PUBLIC_API_URL: "http://api.feat-1234.localhost:7480", NEXT_PUBLIC_RT_URL: "http://rt.feat-1234.localhost:7480" });
    const da = await computeDigests(a, tree, "t");
    const db = await computeDigests(b, tree, "t");
    expect(da.web).not.toBe(db.web);
    expect(da.api).toBe(db.api);
  });

  it("builds only services in the active profiles", async () => {
    const spec = await loadSpec({ repoRoot: ROOT }, memFs(fixtureFiles("generic")));
    expect(planBuilds(spec, ctx(7480)).map((b) => b.service)).toEqual(["api", "migrate", "web"]);
  });

  it("share_with reuses the source service's digest", async () => {
    const spec = await loadSpec({ repoRoot: ROOT }, memFs(fixtureFiles("large")));
    const builds = planBuilds(spec, ctx(7480));
    expect(builds.find((b) => b.service === "scheduler")!.shareWith).toBe("worker");
    const d = await computeDigests(builds, new FakeTree(TREE), "t");
    expect(d.scheduler).toBe(d.worker);
    expect(d.migrate).not.toBe(d.api);
  });

  it("defaults a service's paths to its build context", async () => {
    const text = "x-env: { version: 1, project: p }\nservices: { a: { build: { context: svc/a, dockerfile: build/Dockerfile } } }\n";
    const spec = await loadSpec({ repoRoot: ROOT }, memFs({ [`${ROOT}/compose.env.yaml`]: text }));
    expect(planBuilds(spec, ctx(7480))[0]!.pathspecs).toEqual([":(glob)svc/a/**", "svc/a/build/Dockerfile"]);
  });
});

describe("Compose build fields (design §5.7 Compose translation)", () => {
  const ctx = { slug: "feat-1234", gateway: { port: 7480, domain: "localhost" }, dataOutputs: {} };
  const load = (build: string) => loadSpec({ repoRoot: ROOT }, memFs({ [`${ROOT}/compose.env.yaml`]: `x-env: { version: 1, project: p }\nservices:\n  a:\n    build:\n${build}` }));

  it("reads secrets, ssh, extra_hosts, network and additional_contexts, in list and map forms", async () => {
    const spec = await load([
      "      context: svc/a",
      "      secrets: [npm, { source: gh, target: github }]",
      "      ssh: [default]",
      "      extra_hosts: [\"proxy:10.0.0.5\", \"cache=10.0.0.6\"]",
      "      network: none",
      "      additional_contexts: { shared: ./packages/shared, base: \"docker-image://alpine:3.20\" }",
      "",
    ].join("\n"));
    const [a] = planBuilds(spec, ctx);
    expect(a).toMatchObject({
      secrets: [{ id: "npm", source: "npm" }, { id: "github", source: "gh" }],
      ssh: ["default"], extraHosts: { proxy: "10.0.0.5", cache: "10.0.0.6" }, network: "none",
      namedContexts: { shared: "packages/shared", base: "docker-image://alpine:3.20" },
    });
    // A named context's content feeds the digest; an image context has no tree entries.
    expect(a!.pathspecs).toContain(":(glob)packages/shared/**");
  });

  it("reads ssh and extra_hosts in map form", async () => {
    const [a] = planBuilds(await load("      context: .\n      ssh: { default: /keys/id }\n      extra_hosts: { proxy: 10.0.0.5 }\n"), ctx);
    expect(a).toMatchObject({ ssh: ["default"], extraHosts: { proxy: "10.0.0.5" } });
  });

  it("changes the digest when a named context's content changes, and keeps it for a service without one", async () => {
    const plain = (await planBuilds(await load("      context: services/api\n"), ctx))[0]!;
    const named = (await planBuilds(await load("      context: services/api\n      additional_contexts: [shared=packages/shared]\n"), ctx))[0]!;
    const before = await buildDigest(named, new FakeTree(TREE), "t");
    expect(await buildDigest(named, new FakeTree({ ...TREE, "packages/shared/index.ts": "changed" }), "t")).not.toBe(before);
    // Without the new fields, the digest is what it was before they existed.
    expect(await buildDigest(plain, new FakeTree(TREE), "t")).toBe(await buildDigest({ ...plain, secrets: undefined }, new FakeTree(TREE), "t"));
    expect(Object.keys(plain)).not.toContain("namedContexts");
  });
});
