import { parse as parseYaml } from "yaml";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { compile, computeDigests, EDGE_SERVICE, loadSpec, planBuilds, summarize, type CompileContext, type RuntimeKind } from "../src/index.js";
import { FakeTree, fixtureFiles, memFs, ROOT } from "./helpers.js";

const TAGS = ["!reset", "!override"].flatMap((tag) => [
  { tag, collection: "seq" as const, resolve: (v: unknown) => v },
  { tag, collection: "map" as const, resolve: (v: unknown) => v },
  { tag, resolve: (v: string) => (v === "null" || v === "" ? null : v) },
]);

async function compileFixture(name: string, runtime: RuntimeKind, over: Partial<CompileContext> = {}) {
  const spec = await loadSpec({ repoRoot: ROOT }, memFs(fixtureFiles(name)));
  const base = {
    slug: "feat-login-3f9a", gateway: { port: 7480, domain: "localhost" },
    dataOutputs: {}, ...over,
  };
  const tree = new FakeTree({ "services/api/Dockerfile": "1", "apps/web/Dockerfile": "2", "apps/web/page.tsx": "3", "packages/x.ts": "4" });
  const digests = await computeDigests(planBuilds(spec, base), tree, "tree");
  const ctx: CompileContext = {
    envId: "env_01", generation: 3, runtime,
    paths: { root: "/work/repo", compiledDir: "/state/envs/env_01/compiled" },
    secretNames: ["AUTH_API_KEY"], digests, ...base,
  };
  return { spec, out: compile(spec, ctx) };
}

describe("compile: golden snapshots", () => {
  it.each([["generic", "local-compose"], ["large", "ec2"]] as const)("fixtures/%s on %s", async (name, runtime) => {
    const { out } = await compileFixture(name, runtime);
    for (const [file, content] of Object.entries(out.files)) {
      await expect(content).toMatchFileSnapshot(`./__snapshots__/${name}/${file}`);
    }
    const { files: _files, ...rest } = out;
    await expect(JSON.stringify(rest, null, 2) + "\n").toMatchFileSnapshot(`./__snapshots__/${name}/compiled.json`);
  });
});

describe("summarize (design §5.3)", () => {
  it("returns only the spec digest, routes, lifecycle, service, build and check names, and ship_ignored paths (SPEC-6)", async () => {
    const { spec, out } = await compileFixture("generic", "local-compose");
    const sum = summarize(out);
    expect(Object.keys(sum).sort()).toEqual(["builds", "checks", "lifecycle", "routes", "services", "shipIgnored", "specDigest", "urls"]);
    expect(sum.specDigest).toBe(spec.contentDigest);
    expect(sum.routes).toEqual(out.routes.map((r) => (r.hostname ? { name: r.name, hostname: r.hostname, kind: r.kind } : { name: r.name, kind: r.kind })));
    expect(sum.urls).toEqual(out.urls);
    expect(sum.lifecycle).toEqual(out.lifecycle);
    // The active services: a service only another profile turns on, such as storybook here, isn't one.
    expect(sum.services).toEqual(Object.keys(spec.services).filter((n) => n !== "storybook").sort());
    expect(sum.builds).toEqual(out.builds.map((b) => b.service));
    expect(sum.checks).toEqual(Object.keys(out.verify.scenarios));
    expect(sum.shipIgnored).toEqual(out.sync.shipIgnored);
    // Nothing of the spec's content: no compiled file, image, command or port.
    const text = JSON.stringify(sum);
    for (const v of [...Object.values(out.files), ...Object.values(out.images)]) {
      expect(text).not.toContain(v);
    }
    expect(text).not.toMatch(/"port"|"service"|"command"|composeArgs/);
  });
});

describe("compile: the overlay (design §6.1)", () => {
  it("strips host ports from every active service with !reset", async () => {
    const { out } = await compileFixture("generic", "local-compose");
    const overlay = out.files["compose.pixie.yaml"]!;
    const doc = parse(overlay, { customTags: TAGS }) as { services: Record<string, { ports?: unknown[] }> };
    for (const s of ["web", "api", "realtime", "migrate", "postgres", "localstack"]) {
      expect(doc.services[s]!.ports).toEqual([]);
    }
    expect(overlay.match(/ports: !reset \[\]/g)!.length).toBe(6);
    expect(doc.services.storybook).toBeUndefined();
  });

  it("runs the edge from an image pinned by digest (design §9.2)", async () => {
    const { out } = await compileFixture("generic", "local-compose");
    const doc = parse(out.files["compose.pixie.yaml"]!, { customTags: TAGS }) as { services: Record<string, { image?: string }> };
    expect(doc.services[EDGE_SERVICE]!.image).toMatch(/^public\.ecr\.aws\/docker\/library\/caddy:[\w.-]+@sha256:[0-9a-f]{64}$/);
  });

  it("pins built services to digest-tagged images and points share_with at the source image", async () => {
    const { out } = await compileFixture("large", "ec2");
    expect(out.images.api).toMatch(/^pixie\/bigco-api:[0-9a-f]{16}$/);
    expect(out.images.scheduler).toBe(out.images.worker);
    const doc = parse(out.files["compose.pixie.yaml"]!, { customTags: TAGS }) as { services: Record<string, Record<string, unknown>> };
    expect(doc.services.api).toMatchObject({ image: out.images.api, pull_policy: "never" });
    expect(doc.services.worker!.build).toBeUndefined();
    expect(doc.services.scheduler).toMatchObject({ image: out.images.worker, build: null });
  });

  it("labels every service with the env and project", async () => {
    const { out } = await compileFixture("generic", "local-compose");
    const doc = parse(out.files["compose.pixie.yaml"]!, { customTags: TAGS }) as { services: Record<string, { labels: Record<string, string> }> };
    for (const s of Object.values(doc.services)) expect(s.labels).toMatchObject({ "pixie.env": "env_01", "pixie.project": "shop" });
  });

  it("publishes only the edge, on an ephemeral loopback port locally and a fixed one on a VM", async () => {
    const local = parse((await compileFixture("generic", "local-compose")).out.files["compose.pixie.yaml"]!, { customTags: TAGS });
    const vm = parse((await compileFixture("large", "ec2")).out.files["compose.pixie.yaml"]!, { customTags: TAGS });
    expect(local.services[EDGE_SERVICE].ports).toEqual(["127.0.0.1::7480"]);
    expect(vm.services[EDGE_SERVICE].ports).toEqual(["127.0.0.1:7480:7480"]);
  });

  it("gives the edge every http hostname as an alias on every network the exposed services use", async () => {
    const { out } = await compileFixture("large", "ec2");
    const edge = parse(out.files["compose.pixie.yaml"]!, { customTags: TAGS }).services[EDGE_SERVICE];
    expect(Object.keys(edge.networks).sort()).toEqual(["back", "front"]);
    expect(edge.networks.front.aliases).toEqual(out.routes.filter((r) => r.hostname).map((r) => r.hostname));
    expect(edge.networks.front.aliases).not.toContain(expect.stringMatching(/^db\./));
  });

  it("routes by Host in the Caddyfile, with tcp routes left out", async () => {
    const { out } = await compileFixture("generic", "local-compose");
    const caddy = out.files["edge.Caddyfile"]!;
    expect(caddy).toContain("@route_api host api.feat-login-3f9a.localhost");
    expect(caddy).toContain("reverse_proxy api:3003");
    expect(caddy).not.toContain("postgres:5432");
  });

  it("mounts secrets from the compiled dir, as env files only when as_env is set, and skips absent optional ones", async () => {
    const { out } = await compileFixture("generic", "local-compose");
    expect(out.secrets.map((s) => s.name)).toEqual(["AUTH_API_KEY"]);
    const doc = parse(out.files["compose.pixie.yaml"]!, { customTags: TAGS });
    expect(doc.secrets).toEqual({ AUTH_API_KEY: { file: "/state/envs/env_01/compiled/secrets/AUTH_API_KEY" } });
    expect(doc.services.api.secrets).toEqual(["AUTH_API_KEY"]);
    expect(doc.services.api.env_file).toEqual(["/state/envs/env_01/compiled/secrets/api.env"]);
    expect(out.files["env.vars"]).not.toMatch(/AUTH_API_KEY/);
  });
});

describe("compile: the edge follows the gateway port", () => {
  it("listens and publishes on a non-default gateway port, so in-env calls to ENV_URL_* reach it", async () => {
    const { out } = await compileFixture("generic", "local-compose", { gateway: { port: 8088, domain: "localhost" } });
    expect(out.urls.api).toBe("http://api.feat-login-3f9a.localhost:8088");
    expect(out.files["edge.Caddyfile"]).toContain(":8088 {");
    expect(parse(out.files["compose.pixie.yaml"]!, { customTags: TAGS }).services[EDGE_SERVICE].ports).toEqual(["127.0.0.1::8088"]);
  });
});

describe("compile: a gateway domain (design §9.1, §9.2)", () => {
  it("uses the domain in URLs, and the edge answers both it and .localhost names", async () => {
    const { out } = await compileFixture("generic", "local-compose", { gateway: { port: 7480, domain: "lvh.me" } });
    expect(out.urls.api).toBe("http://api.feat-login-3f9a.lvh.me:7480");
    const doc = parse(out.files["compose.pixie.yaml"]!, { customTags: TAGS });
    const aliases = Object.values(doc.services[EDGE_SERVICE].networks as Record<string, { aliases: string[] }>)[0]!.aliases;
    expect(aliases).toEqual(expect.arrayContaining(["api.feat-login-3f9a.lvh.me", "api.feat-login-3f9a.localhost", "web.feat-login-3f9a.lvh.me", "web.feat-login-3f9a.localhost"]));
    expect(out.files["edge.Caddyfile"]).toContain("host api.feat-login-3f9a.lvh.me api.feat-login-3f9a.localhost");
  });

  it("carries only .localhost names when no domain is set", async () => {
    const { out } = await compileFixture("generic", "local-compose");
    const doc = parse(out.files["compose.pixie.yaml"]!, { customTags: TAGS });
    const aliases = Object.values(doc.services[EDGE_SERVICE].networks as Record<string, { aliases: string[] }>)[0]!.aliases;
    expect(aliases.every((a) => a.endsWith(".localhost"))).toBe(true);
    expect(new Set(aliases).size).toBe(aliases.length);
  });
});

describe("compile: compose args, routes and URLs", () => {
  it("layers include files, the staged spec, extra files and the overlay, with both env files", async () => {
    const { out } = await compileFixture("generic", "local-compose");
    const c = "/state/envs/env_01/compiled";
    expect(out.composeArgs).toEqual([
      "-p", "feat-login-3f9a", "--project-directory", "/work/repo",
      "-f", "/work/repo/compose.yaml", "-f", `${c}/spec.compose.yaml`, "-f", `${c}/compose.pixie.yaml`,
      "--env-file", "/work/repo/.env", "--env-file", `${c}/env.vars`, "--profile", "app",
    ]);
  });

  it("exposes http routes as URLs and keeps tcp routes hostname-free", async () => {
    const { out } = await compileFixture("generic", "local-compose");
    expect(out.urls).toEqual({
      web: "http://web.feat-login-3f9a.localhost:7480",
      api: "http://api.feat-login-3f9a.localhost:7480",
      rt: "http://rt.feat-login-3f9a.localhost:7480",
      files: "http://files.feat-login-3f9a.localhost:7480",
    });
    expect(out.routes.find((r) => r.name === "db")).toEqual({ name: "db", service: "postgres", port: 5432, kind: "tcp" });
  });

  it("writes data-provider outputs as ENV_DATA tokens", async () => {
    const { out } = await compileFixture("generic", "local-compose", { dataOutputs: { postgres: { url: "postgres://shared/app_x" } } });
    expect(out.files["env.vars"]).toContain("ENV_DATA_postgres_url=postgres://shared/app_x\n");
  });

  it("passes lifecycle, ready and verify specs through for the control plane and verifier", async () => {
    const { spec, out } = await compileFixture("generic", "local-compose");
    expect(out.lifecycle.idleTtlMs).toBe(4 * 3_600_000);
    expect(out.ready.completed).toEqual(["migrate"]);
    expect(out.verify.scenarios.checkout!.gate).toBe(true);
    expect(out.specDigest).toBe(spec.contentDigest);
  });
});

describe("compile: URL tokens in env.vars (design §7.3)", () => {
  it("writes ENV_ID, ENV_DOMAIN, ENV_GATEWAY_PORT, ENV_URL_* and ENV_HOST_* for every http route, with - becoming _", async () => {
    const spec = await loadSpec({ repoRoot: ROOT }, memFs({
      [`${ROOT}/compose.env.yaml`]: "x-env:\n  version: 1\n  project: shop\n  expose:\n    web: { service: web, port: 3000 }\n    admin-api: { service: api, port: 3003 }\n    db: { service: pg, port: 5432, kind: tcp }\nservices:\n  web: { image: w }\n  api: { image: a }\n  pg: { image: p }\n",
    }));
    const out = compile(spec, {
      envId: "env_01", slug: "feat-login-3f9a", generation: 1, runtime: "local-compose", gateway: { port: 8088, domain: "localhost" },
      paths: { root: "/work/repo", compiledDir: "/state/c" }, dataOutputs: { pg: { url: "postgres://x/app" } }, secretNames: [], digests: {},
    });
    const vars = Object.fromEntries(out.files["env.vars"]!.trim().split("\n").map((l) => l.split(/=(.*)/s).slice(0, 2) as [string, string]));
    expect(vars).toMatchObject({
      ENV_ID: "feat-login-3f9a",
      ENV_DOMAIN: "feat-login-3f9a.localhost",
      ENV_GATEWAY_PORT: "8088",
      ENV_URL_web: "http://web.feat-login-3f9a.localhost:8088",
      ENV_HOST_web: "web.feat-login-3f9a.localhost:8088",
      ENV_URL_admin_api: "http://admin-api.feat-login-3f9a.localhost:8088",
      ENV_HOST_admin_api: "admin-api.feat-login-3f9a.localhost:8088",
      ENV_DATA_pg_url: "postgres://x/app",
    });
    expect(Object.keys(vars).filter((k) => k.includes("db"))).toEqual([]);
  });
});

describe("compile: public routes (design §9.5)", () => {
  async function compilePublic(pub?: { token: string; domain: string }) {
    const spec = await loadSpec({ repoRoot: ROOT }, memFs({
      [`${ROOT}/compose.env.yaml`]: "x-env:\n  version: 1\n  project: shop\n  public: { provider: pixie }\n  expose:\n    web: { service: web, port: 3000 }\n    hooks: { service: api, port: 3003, public: true }\nservices:\n  web: { image: w }\n  api: { image: a }\n",
    }));
    const out = compile(spec, {
      envId: "env_01", slug: "feat-login-3f9a", generation: 1, runtime: "local-compose", gateway: { port: 7480, domain: "localhost" },
      paths: { root: "/work/repo", compiledDir: "/state/c" }, dataOutputs: {}, secretNames: [], digests: {},
      ...(pub ? { public: pub } : {}),
    });
    const vars = Object.fromEntries(out.files["env.vars"]!.trim().split("\n").map((l) => l.split(/=(.*)/s).slice(0, 2) as [string, string]));
    return { out, vars };
  }

  it("writes an empty ENV_PUBLIC_URL for a public route while public access is off", async () => {
    const { vars, out } = await compilePublic();
    expect(vars.ENV_PUBLIC_URL_hooks).toBe("");
    expect(vars.ENV_PUBLIC_URL_web).toBeUndefined();
    expect(out.files["edge.Caddyfile"]).not.toContain("hooks-");
  });

  it("writes the address, and routes the public name at the edge, while public access is on", async () => {
    const { vars, out } = await compilePublic({ token: "k3f9x2a7qd", domain: "example.dev" });
    expect(vars.ENV_PUBLIC_URL_hooks).toBe("https://hooks-k3f9x2a7qd.example.dev");
    expect(out.files["edge.Caddyfile"]).toMatch(/@route_hooks host [^\n]*hooks-k3f9x2a7qd\.example\.dev/);
    expect(summarize(out).routes.find((r) => r.name === "hooks")).toMatchObject({ public: true });
    expect(summarize(out).routes.find((r) => r.name === "web")?.public).toBeUndefined();
    expect(summarize(out).publicProvider).toBe("pixie");
  });

  it("labels the edge with its routes' hash, so compose recreates it when only the routes change, as gaining public access does", async () => {
    const edgeOf = (out: Awaited<ReturnType<typeof compilePublic>>["out"]) =>
      (parseYaml(out.files["compose.pixie.yaml"]!) as { services: Record<string, { labels: Record<string, string> }> }).services["pixie-edge"]!.labels["pixie.edge-config"];
    const off = edgeOf((await compilePublic()).out);
    const on = edgeOf((await compilePublic({ token: "k3f9x2a7qd", domain: "example.dev" })).out);
    expect(off).toMatch(/^[0-9a-f]{16}$/);
    expect(on).toMatch(/^[0-9a-f]{16}$/);
    expect(on).not.toBe(off);
  });
});
