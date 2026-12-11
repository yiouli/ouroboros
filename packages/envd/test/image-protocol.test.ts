/** The image API's request hash and token scope (design §5.2, §5.7). */
import { describe, expect, it } from "vitest";
import { canonicalJson, repositoryOf, requestHash, type BuildRequest } from "../src/protocol/images.js";
import { allowsMethod, allowsRepo, type TokenScope } from "../src/protocol/tokens.js";

const req = (o: Partial<BuildRequest> = {}): BuildRequest => ({
  project: "shop", output: { push: { repo: "rbb/case-1", tag: "v1" } },
  context: { git: { tree: "a".repeat(40), commit: "b".repeat(40), url: "https://example.com/r.git" }, files: [{ path: "x", mode: "100644", sha256: "c".repeat(64), content: "eA==" }] },
  dockerfile: { path: "Dockerfile" }, network: "none", deadlineSeconds: 600, ...o,
});

describe("requestHash (IMG-6)", () => {
  it("is the sha256 of canonical JSON: key order doesn't matter", () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[2,{"y":2,"z":1}]},"b":1}');
    const a = req({ args: { A: "1", B: "2" } });
    const b = req({ args: { B: "2", A: "1" } });
    expect(requestHash(a)).toBe(requestHash(b));
    expect(requestHash(a)).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each<[string, Partial<BuildRequest>]>([
    ["deadlineSeconds", { deadlineSeconds: 30 }], ["queueTimeoutSeconds", { queueTimeoutSeconds: 5 }], ["memoryGb", { memoryGb: 9 }],
    ["readFiles", { readFiles: [{ path: "/etc/os-release" }] }], ["force", { force: true }], ["waiting fields", { region: "local" }],
  ])("ignores %s", (_n, o) => expect(requestHash(req(o))).toBe(requestHash(req())));

  it("counts an inline file by its hash, so leaving out content the builder holds is the same request", () => {
    const without = req({ context: { ...req().context, files: [{ path: "x", mode: "100644", sha256: "c".repeat(64) }] } });
    expect(requestHash(without)).toBe(requestHash(req()));
  });

  it.each<[string, Partial<BuildRequest>]>([
    ["the output", { output: { push: { repo: "rbb/case-1", tag: "v2" } } }],
    ["the tree", { context: { git: { tree: "d".repeat(40) } } }],
    ["the Dockerfile", { dockerfile: { path: "other.Dockerfile" } }], ["the target", { target: "test" }], ["an arg", { args: { A: "1" } }],
    ["requires", { requires: [{ ref: "r@sha256:1", as: "base" }] }], ["the network", { network: "egress" }],
    ["a service's image", { services: [{ name: "proxy", image: "rbb/proxy@sha256:1", port: 80, alias: "proxy", ready: { http: "/" } }] }],
    ["cache", { cache: "no-cache" }], ["a named context", { namedContexts: { base: { files: [] } } }],
  ])("changes with %s", (_n, o) => expect(requestHash(req(o))).not.toBe(requestHash(req())));
});

describe("image token scope (IMG-2)", () => {
  const tool: TokenScope = { principal: "tool:rbb", envs: "own", verbs: ["image.build", "image.wait", "image.resolve"], images: { prefixes: ["rbb/"] } };
  it("lets a token use repositories under its prefixes only", () => {
    expect(allowsRepo(tool, "rbb/case-1")).toBe(true);
    expect(allowsRepo(tool, "pixie/shop-api")).toBe(false);
    expect(allowsRepo(tool, "rbbx/case")).toBe(false);
    expect(allowsRepo({ principal: "admin", envs: "all", verbs: "admin" }, "anything/x")).toBe(true);
  });
  it("keeps the image API from tokens with no image prefixes, an agent's included", () => {
    expect(allowsMethod(tool, "image.build")).toBe(true);
    expect(allowsMethod({ ...tool, images: { prefixes: [] } }, "image.build")).toBe(false);
    expect(allowsMethod({ principal: "agent", envs: "own", verbs: "agent" }, "image.build")).toBe(false);
    expect(allowsMethod({ principal: "x", envs: "own", verbs: ["image.build"] }, "image.build")).toBe(false);
  });
  it("reads a ref's repository without its registry, tag or digest", () => {
    expect(["localhost:5000/rbb/x:1", "rbb/x@sha256:ab", "123.dkr.ecr.us-east-2.amazonaws.com/pixie/a:t", "rbb/x"].map(repositoryOf)).toEqual(["rbb/x", "rbb/x", "pixie/a", "rbb/x"]);
  });
});
