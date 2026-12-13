import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ObjectStore } from "../src/profile/s3.js";
import { S3Images, SWEEP_GAP_MS } from "../src/runtime/ec2/s3-images.js";

const DAY = 86_400_000;
const PREFIX = "pixie/ex-12345678/";
const A = "org_aaaaaaaaaaaa", B = "org_bbbbbbbbbbbb";
const sha = (s: string) => "sha256:" + createHash("sha256").update(s).digest("hex");

/** A bucket in memory, each object with when it was written. */
function bucket(now: { t: number }) {
  const objects = new Map<string, { body: string; modified: number }>();
  const store: ObjectStore = {
    list: async (prefix) => [...objects].filter(([k]) => k.startsWith(prefix)).map(([key, o]) => ({ key, etag: "", modified: o.modified })),
    get: async (key) => (objects.has(key) ? Buffer.from(objects.get(key)!.body) : null),
    put: async (key, body) => { objects.set(key, { body: String(body), modified: now.t }); },
    remove: async (keys) => { for (const k of keys) objects.delete(k); },
  };
  return { store, objects };
}

/** Pushes an image the way the registry lays it out: its blobs, the repository's links to them, its manifest and its tag. */
function push(objects: Map<string, { body: string; modified: number }>, at: number, tenant: string, repo: string, tag: string, layers: string[]) {
  const root = `${tenant}/docker/registry/v2`;
  const blob = (d: string, body: string) => objects.set(`${root}/blobs/sha256/${d.slice(7, 9)}/${d.slice(7)}/data`, { body, modified: at });
  const link = (path: string, d: string) => objects.set(`${root}/repositories/${repo}/${path}`, { body: d, modified: at });
  const config = `config-${repo}-${tag}`;
  const manifest = JSON.stringify({ schemaVersion: 2, config: { digest: sha(config) }, layers: layers.map((l) => ({ digest: sha(l) })) });
  for (const l of [config, ...layers]) { blob(sha(l), l); link(`_layers/sha256/${sha(l).slice(7)}/link`, sha(l)); }
  blob(sha(manifest), manifest);
  link(`_manifests/revisions/sha256/${sha(manifest).slice(7)}/link`, sha(manifest));
  link(`_manifests/tags/${tag}/current/link`, sha(manifest));
  return sha(manifest);
}
const blobKey = (tenant: string, content: string) => `${tenant}/docker/registry/v2/blobs/sha256/${sha(content).slice(7, 9)}/${sha(content).slice(7)}/data`;

describe("S3Images: the executor's view of the registry bucket (GH-1160)", () => {
  const T0 = 1_800_000_000_000;

  it("reads a tag's digest from the organization's folder, and null for a tag or a repository that isn't there", async () => {
    const now = { t: T0 };
    const { store, objects } = bucket(now);
    const d = push(objects, T0, A, `${PREFIX}${A}/shop-web`, "abc", ["base", "app"]);
    const images = new S3Images({ store, prefix: PREFIX });
    expect(await images.tagDigest(`${PREFIX}${A}/shop-web`, "abc")).toBe(d);
    expect(await images.tagDigest(`${PREFIX}${A}/shop-web`, "other")).toBeNull();
    expect(await images.tagDigest(`${PREFIX}${A}/shop-api`, "abc")).toBeNull();
    // A repository outside the executor's prefix has no folder to read.
    await expect(images.tagDigest("elsewhere/shop-web", "abc")).rejects.toThrow(/not under pixie\/ex-12345678\//);
  });

  it("deletes an organization's whole folder and nothing of another's", async () => {
    const { store, objects } = bucket({ t: T0 });
    push(objects, T0, A, `${PREFIX}${A}/shop-web`, "abc", ["base", "app"]);
    push(objects, T0, B, `${PREFIX}${B}/shop-web`, "abc", ["base", "app"]);
    const images = new S3Images({ store, prefix: PREFIX });
    await images.keepCache(`${PREFIX}${A}/shop-web`, 3);
    await images.keepCache(`${PREFIX}${B}/shop-web`, 3);
    const before = [...objects.keys()].filter((k) => k.startsWith(`${A}/`)).length;
    expect(await images.deleteFolder(A)).toBe(before);
    expect([...objects.keys()].filter((k) => k.startsWith(`${A}/`) || k.startsWith(`.pixie/${A}/`))).toEqual([]);
    expect(objects.has(`.pixie/${B}/cache-days`)).toBe(true);
    expect([...objects.keys()].filter((k) => k.startsWith(`${B}/`)).length).toBe(before);
  });

  it("expires tags past their days, then deletes a blob only once two runs apart found nothing referencing it", async () => {
    const now = { t: T0 };
    const { store, objects } = bucket(now);
    const repo = `${PREFIX}${A}/shop-web`;
    push(objects, T0, A, repo, "old", ["base", "old-app"]);
    push(objects, T0 + 10 * DAY, A, repo, "new", ["base", "new-app"]);
    push(objects, T0, A, `${repo}-cache`, "buildcache", ["base", "cache-only"]);
    const images = new S3Images({ store, prefix: PREFIX });
    now.t = T0 + 15 * DAY;
    // The image tag pushed 15 days ago is past 14; the cache, kept 7 days, is past too; the tag pushed 5 days ago stays.
    const first = await images.expire(A, { imageDays: 14, cacheDays: 7, now: now.t });
    expect(first).toMatchObject({ tags: 2, blobs: 0 });
    expect(await images.tagDigest(repo, "old")).toBeNull();
    expect(await images.tagDigest(repo, "new")).not.toBeNull();
    // The first run only marks: every blob is still there.
    expect(objects.has(blobKey(A, "old-app"))).toBe(true);
    // A run too soon after deletes nothing.
    now.t += SWEEP_GAP_MS - 1;
    expect((await images.expire(A, { imageDays: 14, cacheDays: 7, now: now.t })).blobs).toBe(0);
    now.t += 2;
    const second = await images.expire(A, { imageDays: 14, cacheDays: 7, now: now.t });
    expect(second.blobs).toBeGreaterThan(0);
    expect(objects.has(blobKey(A, "old-app"))).toBe(false);
    expect(objects.has(blobKey(A, "cache-only"))).toBe(false);
    // What the kept tag uses stays, and the repository no longer links the deleted layer.
    expect(objects.has(blobKey(A, "base"))).toBe(true);
    expect(objects.has(blobKey(A, "new-app"))).toBe(true);
    expect([...objects.keys()].some((k) => k.includes(`_layers/sha256/${sha("old-app").slice(7)}/`))).toBe(false);
  });

  it("keeps a blob that a push between the two runs started using again", async () => {
    const now = { t: T0 };
    const { store, objects } = bucket(now);
    const repo = `${PREFIX}${A}/shop-web`;
    push(objects, T0, A, repo, "old", ["base", "reused"]);
    const images = new S3Images({ store, prefix: PREFIX });
    now.t = T0 + 15 * DAY;
    await images.expire(A, { imageDays: 14, cacheDays: 7, now: now.t });
    // A build reproduces the same layer and pushes it under a new tag before the second run.
    push(objects, now.t + 1000, A, repo, "again", ["base", "reused"]);
    now.t += SWEEP_GAP_MS + 1;
    await images.expire(A, { imageDays: 14, cacheDays: 7, now: now.t });
    expect(objects.has(blobKey(A, "reused"))).toBe(true);
    expect(await images.tagDigest(repo, "again")).not.toBeNull();
  });

  it("keeps an organization's caches for the days its builds recorded from their plan", async () => {
    const now = { t: T0 };
    const { store, objects } = bucket(now);
    const repo = `${PREFIX}${A}/shop-web`;
    push(objects, T0, A, `${repo}-cache`, "buildcache", ["c"]);
    const images = new S3Images({ store, prefix: PREFIX });
    await images.keepCache(repo, 30);
    now.t = T0 + 20 * DAY;
    expect((await images.expire(A, { imageDays: 14, cacheDays: 7, now: now.t })).tags).toBe(0);
    now.t = T0 + 31 * DAY;
    expect((await images.expire(A, { imageDays: 14, cacheDays: 7, now: now.t })).tags).toBe(1);
  });

  it("lists the organizations that have a folder", async () => {
    const { store, objects } = bucket({ t: T0 });
    push(objects, T0, A, `${PREFIX}${A}/shop-web`, "abc", ["x"]);
    push(objects, T0, B, `${PREFIX}${B}/shop-web`, "abc", ["x"]);
    const images = new S3Images({ store, prefix: PREFIX });
    // The executor's notes on them sit outside every organization's folder, so none's credentials reach them.
    await images.keepCache(`${PREFIX}${A}/shop-web`, 3);
    expect([...objects.keys()]).toContain(`.pixie/${A}/cache-days`);
    expect((await images.folders()).sort()).toEqual([A, B]);
  });

  it("removes an upload a push left unfinished once it is a day old", async () => {
    const now = { t: T0 };
    const { store, objects } = bucket(now);
    const upload = `${A}/docker/registry/v2/repositories/${PREFIX}${A}/shop-web/_uploads/u1/data`;
    objects.set(upload, { body: "half", modified: T0 });
    const images = new S3Images({ store, prefix: PREFIX });
    await images.expire(A, { imageDays: 14, cacheDays: 7, now: T0 + DAY / 2 });
    expect(objects.has(upload)).toBe(true);
    await images.expire(A, { imageDays: 14, cacheDays: 7, now: T0 + 2 * DAY });
    expect(objects.has(upload)).toBe(false);
  });
});
