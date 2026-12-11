import { describe, expect, it } from "vitest";
import { claimsOf, loadSpec, normalize } from "../src/index.js";
import { memFs, ROOT } from "./helpers.js";

function spec(expose: string) {
  return memFs({
    [`${ROOT}/compose.env.yaml`]: [
      "services:",
      "  api: { image: api }",
      "  postgres: { image: postgres }",
      "x-env:",
      "  version: 1",
      "  project: shop",
      "  expose:",
      expose,
      "",
    ].join("\n"),
  });
}

describe("x-env.expose.<route>.public (design §9.5)", () => {
  it("is false unless the route sets it", async () => {
    const s = await loadSpec({ repoRoot: ROOT }, spec("    api: { service: api, port: 3003 }"));
    expect(s.xenv.expose.api!.public).toBe(false);
  });

  it("marks a route public", async () => {
    const s = await loadSpec({ repoRoot: ROOT }, spec("    hooks: { service: api, port: 3003, public: true }"));
    expect(s.xenv.expose.hooks!.public).toBe(true);
  });

  it("is refused on a tcp route, with a schema error naming the field", () => {
    const { findings } = normalize({ version: 1, project: "shop", expose: { db: { service: "postgres", port: 5432, kind: "tcp", public: true } } });
    expect(findings).toContainEqual(expect.objectContaining({ rule: "schema.public_tcp", path: "x-env.expose.db.public" }));
  });
});

describe("x-env.public.provider (design §9.5)", () => {
  it("is none unless the spec names pixie", async () => {
    const s = await loadSpec({ repoRoot: ROOT }, spec("    api: { service: api, port: 3003 }"));
    expect(s.xenv.public).toEqual({ provider: "none" });
    expect(normalize({ version: 1, project: "shop", public: { provider: "pixie" } }).xenv.public).toEqual({ provider: "pixie" });
  });

  it("refuses any other provider", () => {
    expect(normalize({ version: 1, project: "shop", public: { provider: "cloudflare" } }).findings).toContainEqual(expect.objectContaining({ path: "x-env.public.provider" }));
  });
});

describe("the VMs a spec claims (docs/hosted-envd-service/fit-size.md)", () => {
  const claims = (xenv: Record<string, unknown>) => claimsOf(normalize({ version: 1, project: "shop", ...xenv }).xenv);

  it("are the runner's resources and each built service's builder resources", () => {
    expect(claims({ runtime: { resources: { cpus: 2, memory_gb: 6, disk_gb: 30 } }, build: { web: { paths: [], resources: { memory_gb: 4, disk_gb: 25 } }, api: { paths: [] } } }))
      .toEqual({ runner: { cpus: 2, memoryGb: 6, diskGb: 30 }, builds: { web: { memoryGb: 4, diskGb: 25 } } });
  });

  it("leave out what states nothing", () => {
    expect(claims({ build: { api: { paths: [] } } })).toEqual({});
  });

  it("name a resource that isn't a number by its path", () => {
    expect(normalize({ version: 1, project: "shop", build: { web: { paths: [], resources: { memory_gb: "lots" } } } }).findings.map((f) => f.path)).toContain("x-env.build.web.resources.memory_gb");
  });
});
