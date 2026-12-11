/**
 * The executor's view of the registry bucket (docs/hosted-envd-service/s3-registry.md, GH-1160): each organization's
 * images under `<organization>/`, in the layout of Distribution, the registry each VM runs. The executor reads a tag's
 * digest there in place of asking a registry, expires what is past its days, and deletes a folder when its
 * organization leaves. Blobs are deleted only when two runs at least SWEEP_GAP_MS apart both found nothing referencing
 * them, so a push that reused a blob in between, which a build finishes within its hold, keeps it.
 */
import type { ObjectStore } from "../../profile/s3.js";

const DAY_MS = 86_400_000;
/** The least time between the run that marks a blob unreferenced and the run that deletes it. */
export const SWEEP_GAP_MS = 6 * 3_600_000;
/** A manifest no tag names is kept this long, as ECR kept an untagged image (RET-1). */
const UNTAGGED_DAYS = 1;
const TAG = /^repositories\/(.+)\/_manifests\/tags\/([^/]+)\/current\/link$/;
const REVISION = /^repositories\/(.+)\/_manifests\/revisions\/sha256\/([0-9a-f]{64})\/link$/;
const BLOB = /^blobs\/sha256\/[0-9a-f]{2}\/([0-9a-f]{64})\/data$/;
const LAYER = /^repositories\/(.+)\/_layers\/sha256\/([0-9a-f]{64})\/link$/;
const UPLOAD = /^repositories\/.+\/_uploads\//;
/**
 * The executor's own notes on each organization, under `.pixie/<organization>/`: outside every organization's folder,
 * so no organization's credentials reach them, and a name no organization id can take.
 */
const NOTES = ".pixie";

export interface S3ImagesDeps {
  /** The registry bucket, with the executor's own role. */
  store: ObjectStore;
  /** The executor's repository prefix, `pixie/<executor id>/`: an organization's repositories are under `<prefix><organization>/`. */
  prefix: string;
}

export interface ExpirePolicy {
  /** Days an image's tag is kept after its push (`registries.ecr.image_days`). */
  imageDays: number;
  /** Days a build cache's tag is kept after its push, unless the organization's builds recorded their plan's. */
  cacheDays: number;
  now: number;
}

export class S3Images {
  constructor(private readonly d: S3ImagesDeps) {}

  /** The manifest digest a tag holds, or null when the tag or its repository isn't there. */
  async tagDigest(repo: string, tag: string): Promise<string | null> {
    const body = await this.d.store.get(`${this.root(this.tenantOf(repo))}repositories/${repo}/_manifests/tags/${tag}/current/link`);
    return body ? body.toString("utf8").trim() : null;
  }

  /** Records how many days an organization's build caches are kept, from its plan; expiry reads it back. */
  async keepCache(repo: string, days: number): Promise<void> {
    await this.d.store.put(`${NOTES}/${this.tenantOf(repo)}/cache-days`, String(days));
  }

  /** The organizations that have a folder. */
  async folders(): Promise<string[]> {
    return [...new Set((await this.d.store.list("")).map((x) => x.key.slice(0, x.key.indexOf("/"))).filter((f) => f && f !== NOTES))];
  }

  /** Deletes everything an organization stored, and the executor's notes on it, and says how many objects it stored. */
  async deleteFolder(tenant: string): Promise<number> {
    const keys = (await this.d.store.list(`${tenant}/`)).map((x) => x.key);
    await this.d.store.remove([...keys, ...(await this.d.store.list(`${NOTES}/${tenant}/`)).map((x) => x.key)]);
    return keys.length;
  }

  /** Expires one organization's tags, untagged manifests and, two runs apart, the blobs nothing references. */
  async expire(tenant: string, p: ExpirePolicy): Promise<{ tags: number; revisions: number; blobs: number }> {
    const root = this.root(tenant);
    const objects = (await this.d.store.list(root)).map((x) => ({ rel: x.key.slice(root.length), modified: x.modified ?? p.now }));
    const removing: string[] = [];
    const under = (dir: string) => objects.filter((o) => o.rel.startsWith(dir)).map((o) => root + o.rel);

    const cacheDays = Number((await this.d.store.get(`${NOTES}/${tenant}/cache-days`))?.toString("utf8")) || p.cacheDays;
    // An upload a push left unfinished goes after a day, as S3 aborts its multipart upload.
    for (const o of objects) if (UPLOAD.test(o.rel) && p.now - o.modified > DAY_MS) removing.push(root + o.rel);
    let tags = 0;
    const kept = new Set<string>();
    for (const o of objects) {
      const m = TAG.exec(o.rel);
      if (!m) continue;
      const days = m[1]!.endsWith("-cache") ? cacheDays : p.imageDays;
      if (p.now - o.modified > days * DAY_MS) {
        removing.push(...under(`repositories/${m[1]}/_manifests/tags/${m[2]}/`));
        tags++;
      } else {
        const digest = (await this.d.store.get(root + o.rel))?.toString("utf8").trim();
        if (digest) kept.add(digest);
      }
    }

    // A manifest stays while a kept tag names it or for a day after its push; what it references stays with it.
    let revisions = 0;
    const referenced = new Set<string>();
    const reference = async (digest: string): Promise<void> => {
      if (referenced.has(digest)) return;
      referenced.add(digest);
      const body = await this.d.store.get(`${root}blobs/sha256/${digest.slice(7, 9)}/${digest.slice(7)}/data`);
      if (!body) return;
      const m = JSON.parse(body.toString("utf8")) as { config?: { digest: string }; layers?: { digest: string }[]; manifests?: { digest: string }[] };
      for (const x of [m.config, ...(m.layers ?? [])]) if (x?.digest) referenced.add(x.digest);
      for (const c of m.manifests ?? []) await reference(c.digest);
    };
    for (const o of objects) {
      const m = REVISION.exec(o.rel);
      if (!m) continue;
      const digest = `sha256:${m[2]}`;
      if (kept.has(digest) || p.now - o.modified <= UNTAGGED_DAYS * DAY_MS) await reference(digest);
      else {
        removing.push(...under(`repositories/${m[1]}/_manifests/revisions/sha256/${m[2]}/`));
        revisions++;
      }
    }
    for (const digest of kept) await reference(digest);

    // Blobs nothing references, deleted only when the last run, far enough back, found them unreferenced too.
    const unreferenced = objects.map((o) => BLOB.exec(o.rel)?.[1]).filter((h): h is string => !!h && !referenced.has(`sha256:${h}`));
    const marks = `${NOTES}/${tenant}/sweep.json`;
    const last = await this.d.store.get(marks).then((b) => (b ? JSON.parse(b.toString("utf8")) as { at: number; blobs: string[] } : null));
    const due = !last || p.now - last.at >= SWEEP_GAP_MS;
    const gone = due && last ? unreferenced.filter((h) => last.blobs.includes(h)) : [];
    for (const h of gone) {
      for (const o of objects) {
        const l = LAYER.exec(o.rel);
        if (l?.[2] === h) removing.push(root + o.rel);
      }
      removing.push(`${root}blobs/sha256/${h.slice(0, 2)}/${h}/data`);
    }
    await this.d.store.remove(removing);
    if (due) await this.d.store.put(marks, JSON.stringify({ at: p.now, blobs: unreferenced.filter((h) => !gone.includes(h)) }));
    return { tags, revisions, blobs: gone.length };
  }

  private root(tenant: string): string {
    return `${tenant}/docker/registry/v2/`;
  }

  /** The organization whose folder holds a repository: the path segment after the executor's prefix. */
  private tenantOf(repo: string): string {
    const rest = repo.startsWith(this.d.prefix) ? repo.slice(this.d.prefix.length) : "";
    const tenant = rest.slice(0, rest.indexOf("/"));
    if (!tenant) throw new Error(`repository ${repo} is not under ${this.d.prefix}<organization>/`);
    return tenant;
  }
}
