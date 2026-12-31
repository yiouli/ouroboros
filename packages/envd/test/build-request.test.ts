import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BuildRequestStore, hostedRecords } from "../src/agent/build-requests.js";
import { sqliteStore, SqliteStore } from "../src/control/store-sqlite.js";
import type { Store } from "../src/control/store.js";
import { contentFree, requestHash, type BuildRecord, type BuildRequest } from "../src/protocol/images.js";
import type { Params } from "../src/protocol/ipc.js";
import type { TokenScope } from "../src/protocol/tokens.js";
import { harness } from "./fakes.js";
import { relayingBuildRequests } from "../src/local/hosted-images.js";

const req: BuildRequest = {
  project: "shop", output: { push: { repo: "rbb/case-1", tag: "v1" } }, context: { files: [{ path: "Dockerfile", mode: "100644", sha256: "0".repeat(64), content: "RlJPTSBzY3JhdGNo" }] },
  dockerfile: { path: "Dockerfile" }, network: "none", deadlineSeconds: 600,
};
const rbb: TokenScope = { principal: "tool:rbb", envs: "own", verbs: ["image.build", "image.wait", "image.status"], images: { prefixes: ["rbb/"] } };

/** A store that, like the hosted one, keeps no image_build job's request. */
function hostedLike(inner: Store): Store {
  const wrap = (s: Store): Store => new Proxy(s, {
    get(t, k) {
      if (k === "enqueue") return (spec: { kind: string; payload: object }, o: never) => t.enqueue((spec.kind === "image_build" ? { ...spec, payload: { ...spec.payload, request: null } } : spec) as never, o);
      if (k === "tx") return <T>(fn: (x: Store) => Promise<T>) => t.tx((x) => fn(wrap(x)));
      const v = (t as unknown as Record<string | symbol, unknown>)[k];
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
  return wrap(inner);
}

describe("hosted build requests arrive through the relay (design §13.1, §5.5)", () => {
  it("RLY-15: an image_build job whose request hasn't arrived fails retryable and is requeued; once pushed, it builds", async () => {
    const raw = new SqliteStore(":memory:");
    const requests = new BuildRequestStore(mkdtempSync(join(tmpdir(), "pixie-breq-")));
    const h = harness({ images: { registry: "localhost:5000" }, controlStore: hostedLike(sqliteStore(raw)), buildRequests: requests });
    const call = <M extends keyof Params>(m: M, p: Params[M]) => h.api.handle(rbb, m, p) as Promise<never>;
    const queued: BuildRecord = await call("image.build", req as Params["image.build"]);
    expect(await h.executor.drain()).toEqual(["image_build"]);
    const job = raw.db.prepare("SELECT state, attempts, payload_json, error_json FROM jobs WHERE kind = 'image_build'").get() as { state: string; attempts: number; payload_json: string; error_json: string | null };
    expect(JSON.parse(job.payload_json).request).toBeNull();
    expect(job.state).toBe("queued");
    expect(JSON.parse(job.error_json ?? "{}")).toMatchObject({ code: "source_missing", retryable: true, message: expect.stringMatching(/hasn't reached this executor through the relay/) });
    await expect(requests.put(requestHash(req), { ...req, args: { X: "other" } })).rejects.toThrow(/doesn't hash/);
    await requests.put(requestHash(req), req);
    h.clock.advance(120_000);
    await h.controller.tick();
    expect(await h.executor.drain()).toEqual(["image_build"]);
    expect(await call("image.wait", { buildId: queued.buildId, timeoutSeconds: 5 })).toMatchObject({ state: "done", outcome: "built" });
  });
});

describe("the executor's env-build requests over I4", () => {
  it("RLY-15: leave out the git contexts' localRepo, inline files' content and args, which stay with the executor's copy", () => {
    const git: BuildRequest = { ...req, args: { MARK: "marker-a91c" }, context: { git: { tree: "a".repeat(40), localRepo: "/var/lib/pixie-executor/sources/checkouts/hello/t" } },
      namedContexts: { base: { git: { tree: "b".repeat(40), localRepo: "/var/lib/pixie-executor/x" } } } };
    const sent = contentFree(git);
    expect(JSON.stringify(sent)).not.toContain("/var/lib/pixie-executor");
    expect(JSON.stringify(sent)).not.toContain("marker-a91c");
    expect(sent.context).toEqual({ git: { tree: "a".repeat(40) } });
    expect(contentFree(req).context).toEqual({ files: [{ path: "Dockerfile", mode: "100644", sha256: "0".repeat(64) }] });
  });
});

describe("the hosted image API takes no content (design §13.1, §14.2)", () => {
  const marked: BuildRequest = { ...req, args: { MARK: "marker-5e2f" },
    context: { files: [{ path: "Dockerfile", mode: "100644", sha256: "1".repeat(64), content: Buffer.from("FROM scratch # marker-5e2f").toString("base64") }] } };
  const setup = () => {
    const raw = new SqliteStore(":memory:");
    const requests = new BuildRequestStore(mkdtempSync(join(tmpdir(), "pixie-breq-")));
    const h = harness({ images: { registry: "localhost:5000" }, controlStore: sqliteStore(raw), buildRequests: requests, hostedImages: true });
    const call = <M extends keyof Params>(m: M, p: Params[M]) => h.api.handle(rbb, m, p) as Promise<never>;
    return { raw, requests, h, call };
  };

  it("RLY-15: refuses a request carrying inline file content or args, and one without its request hash", async () => {
    const { call } = setup();
    await expect(call("image.build", marked as Params["image.build"])).rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/hash/) });
    await expect(call("image.build", { ...marked, requestHash: requestHash(marked) } as Params["image.build"])).rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/no inline file content or args/) });
  });

  it("RLY-15: queues a content-free request under the client's hash; the executor builds its own copy only when it matches", async () => {
    const { raw, requests, h, call } = setup();
    const hash = requestHash(marked);
    await requests.put(hash, marked);
    const queued: BuildRecord = await call("image.build", { ...contentFree(marked), requestHash: hash } as Params["image.build"]);
    const rows = JSON.stringify([raw.db.prepare("SELECT payload_json FROM jobs").all(), raw.db.prepare("SELECT * FROM image_builds").all()]);
    expect(rows).not.toContain("marker-5e2f");
    expect(rows).toContain(hash);
    expect(await h.executor.drain()).toEqual(["image_build"]);
    expect(await call("image.wait", { buildId: queued.buildId, timeoutSeconds: 5 })).toMatchObject({ state: "done", outcome: "built" });
  });

  it("the executor builds a request another caller asked for again without force (GH-108)", async () => {
    const { requests, h, call } = setup();
    const hash = requestHash(marked);
    const queued: BuildRecord = await call("image.build", { ...contentFree(marked), force: true, requestHash: hash } as Params["image.build"]);
    await requests.put(hash, marked);
    expect(await h.executor.drain()).toEqual(["image_build"]);
    expect(await call("image.wait", { buildId: queued.buildId, timeoutSeconds: 5 })).toMatchObject({ state: "done", outcome: "built" });
  });

  it("RLY-15: the executor refuses a relayed request that isn't what the control plane checked", async () => {
    const { raw, requests, h, call } = setup();
    // The relayed request pushes to rbb/case-1; the plane is shown one that pushes elsewhere, under the same hash.
    const hash = requestHash(marked);
    await requests.put(hash, marked);
    await call("image.build", { ...contentFree(marked), output: { push: { repo: "rbb/other", tag: "v9" } }, requestHash: hash } as Params["image.build"]);
    expect(await h.executor.drain()).toEqual(["image_build"]);
    const job = raw.db.prepare("SELECT state, error_json FROM jobs WHERE kind = 'image_build'").get() as { state: string; error_json: string };
    expect(job.state).toBe("failed");
    expect(JSON.parse(job.error_json)).toMatchObject({ code: "policy", retryable: false, message: expect.stringMatching(/doesn't match what the control plane checked/) });
  });

  it("RLY-15: self-hosted, the whole request is in process and a request hash is refused (CP-12's exemption)", async () => {
    const h = harness({ images: { registry: "localhost:5000" } });
    await expect(h.api.handle(rbb, "image.build", { ...contentFree(marked), requestHash: requestHash(marked) } as Params["image.build"])).rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/hosted control plane/) });
    expect(await h.api.handle(rbb, "image.build", marked as Params["image.build"])).toMatchObject({ state: "queued" });
  });
});

describe("the executor role's env builds over I4, hosted", () => {
  it("RLY-15: keep the whole request by its hash and send I4 only its content-free form and the hash", async () => {
    const sent: unknown[] = [];
    const i4 = { request: async (_e: string, _g: number, r: BuildRequest) => { sent.push(r); return {} as BuildRecord; } } as never;
    const store = new BuildRequestStore(mkdtempSync(join(tmpdir(), "pixie-breq-")));
    const marked: BuildRequest = { ...req, args: { MARK: "marker-77aa" }, context: { files: [{ path: "Dockerfile", mode: "100644", sha256: "2".repeat(64), content: Buffer.from("FROM scratch # marker-77aa").toString("base64") }] } };
    await hostedRecords(i4, store, async () => true).request("env_1", 1, marked);
    expect(JSON.stringify(sent)).not.toContain("marker-77aa");
    expect(JSON.stringify(sent)).not.toContain(marked.context.files![0]!.content);
    expect(sent[0]).toMatchObject({ requestHash: requestHash(marked) });
    expect(await store.get(requestHash(marked))).toEqual(marked);
  });
});

describe("build requests in the stack's bucket (increment 21)", () => {
  it("a request kept by one executor is found by its replacement from the bucket, and one that doesn't hash is ignored", async () => {
    const { FakeBucket } = await import("./aws-fakes.js");
    const bucket = new FakeBucket();
    const req = { kind: "image", project: "p", context: { inline: { files: { "Dockerfile": "FROM scratch\n" } } }, dockerfile: "Dockerfile", output: { kind: "push", repo: "pixie/p", tag: "t" } } as never;
    await new BuildRequestStore(mkdtempSync(join(tmpdir(), "pixie-breq-")), bucket).put(requestHash(req), req);
    expect([...bucket.objects.keys()]).toEqual([`build-requests/${requestHash(req)}.json`]);
    const replacement = new BuildRequestStore(mkdtempSync(join(tmpdir(), "pixie-breq-")), bucket);
    expect(await replacement.get(requestHash(req))).toEqual(req);
    bucket.objects.set(`build-requests/${"0".repeat(64)}.json`, Buffer.from(JSON.stringify(req)));
    expect(await replacement.get("0".repeat(64))).toBeNull();
  });
});

describe("a relayed build request names no path on the executor (design §14.5)", () => {
  const tree = "a".repeat(40);
  const withRepo: BuildRequest = { ...req, context: { git: { tree, localRepo: "/var/lib/pixie-executor/sources/org_victim.shop.git" } } };

  it("the executor refuses a relayed request whose git context names a localRepo, or a tree by an abbreviated id", async () => {
    const store = new BuildRequestStore(mkdtempSync(join(tmpdir(), "pixie-breq-")));
    await expect(store.putRelayed(requestHash(withRepo), withRepo)).rejects.toThrow(/localRepo/);
    const short: BuildRequest = { ...req, context: { git: { tree: "abcd" } } };
    await expect(store.putRelayed(requestHash(short), short)).rejects.toThrow(/full object id/);
    const named: BuildRequest = { ...req, namedContexts: { src: { git: { tree, localRepo: "/etc" } } } };
    await expect(store.putRelayed(requestHash(named), named)).rejects.toThrow(/localRepo/);
    const clean: BuildRequest = { ...req, context: { git: { tree } } };
    expect(await store.putRelayed(requestHash(clean), clean)).toEqual({ stored: true });
    expect(await store.get(requestHash(clean))).toEqual(clean);
  });

  it("the developer's machine leaves its own paths out of what it relays, under the same hash", async () => {
    const pushed: { hash: string; request: BuildRequest }[] = [];
    const control = { image: async (_s: unknown, _m: unknown, p: unknown) => p } as unknown as Parameters<typeof relayingBuildRequests>[0];
    const relayed = relayingBuildRequests(control, async (_project, hash, request) => { pushed.push({ hash, request }); });
    await relayed.image(rbb as never, "image.build" as never, { ...withRepo, namedContexts: { src: { git: { tree, localRepo: "/home/me/repo" } } } } as never, () => {});
    expect(JSON.stringify(pushed[0]!.request)).not.toContain("localRepo");
    expect(pushed[0]!.hash).toBe(requestHash(pushed[0]!.request));
  });
});
