/** A gateway domain (design §9.1, §9.2): URLs under it, edge aliases under it and .localhost, and a gateway that serves both. */
import { compile, loadSpec } from "@pixie/env-spec";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { LocalGateway } from "../src/gateway/gateway.js";
import { FakeGit } from "./fakes.js";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of closers.splice(0)) await c(); });

const SPEC = "x-env:\n  version: 1\n  project: shop\n  expose:\n    web: { service: web, port: 3000 }\n    api: { service: api, port: 3003 }\nservices:\n  web: { image: w }\n  api: { image: a }\n";
const TAGS = ["!reset", "!override"].flatMap((tag) => [{ tag, collection: "seq" as const, resolve: (v: unknown) => v }, { tag, collection: "map" as const, resolve: (v: unknown) => v }, { tag, resolve: (v: string) => v }]);

async function compiled(domain: string) {
  const git = new FakeGit();
  git.addRepo("/r", { "compose.env.yaml": SPEC });
  return compile(await loadSpec({ repoRoot: "/r" }, git.specFs), {
    envId: "env_1", slug: "feat-1111", generation: 1, runtime: "local-compose", gateway: { port: 7480, domain },
    paths: { root: "/r", compiledDir: "/c" }, dataOutputs: {}, secretNames: [], digests: {},
  });
}

function get(port: number, host: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/", headers: { host } }, async (res) => {
      let text = "";
      for await (const c of res) text += c;
      resolve({ status: res.statusCode!, text });
    });
    req.on("error", reject);
    req.end();
  });
}

describe("gateway.domain", () => {
  it("puts the env's URLs under the domain, and the edge answers both the domain's and the .localhost names", async () => {
    const out = await compiled("lvh.me");
    expect(out.urls).toEqual({ web: "http://web.feat-1111.lvh.me:7480", api: "http://api.feat-1111.lvh.me:7480" });
    const edge = parse(out.files["compose.pixie.yaml"]!, { customTags: TAGS }).services["pixie-edge"];
    expect(Object.values(edge.networks as Record<string, { aliases: string[] }>)[0]!.aliases.sort()).toEqual(
      ["api.feat-1111.localhost", "api.feat-1111.lvh.me", "web.feat-1111.localhost", "web.feat-1111.lvh.me"]);
    expect(out.files["edge.Caddyfile"]).toContain("host web.feat-1111.lvh.me web.feat-1111.localhost");
  });

  it("the gateway serves the env under the domain and under .localhost, and refuses other names", async () => {
    const out = await compiled("lvh.me");
    const upstream: Server = createServer((req, res) => res.end(`edge saw ${req.headers.host}`));
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    closers.push(() => new Promise((r) => upstream.close(() => r())));
    const gw = new LocalGateway({ port: 0, domain: "lvh.me", activityEveryMs: 60_000 });
    await gw.listen();
    closers.push(() => gw.close());
    gw.register("env_1", out.routes.filter((r) => r.hostname).map((r) => ({ envSlug: "feat-1111", name: r.name, hostname: r.hostname!, kind: "http" as const })),
      async () => ({ host: "127.0.0.1", port: (upstream.address() as AddressInfo).port }));
    expect((await get(gw.port, `web.feat-1111.lvh.me:${gw.port}`)).text).toBe(`edge saw web.feat-1111.lvh.me:${gw.port}`);
    expect((await get(gw.port, `web.feat-1111.localhost:${gw.port}`)).text).toBe(`edge saw web.feat-1111.localhost:${gw.port}`);
    expect((await get(gw.port, `web.feat-1111.evil.example:${gw.port}`)).status).toBe(421);
  });
});
