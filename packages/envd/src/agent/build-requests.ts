/**
 * Hosted, a build request's content (its inline files and args) reaches the executor through the relay, I5
 * pushBuildRequest, never the control plane (design §13.1, §5.5). The executor keeps each one by its request hash,
 * checked on arrival, and an image_build job whose payload has no request reads it here.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { contentFree, contextsOf, FULL_OBJECT_ID, requestHash, type BuildRequest, type ResolvedImage } from "../protocol/images.js";
import type { ImageRecords } from "../protocol/jobs.js";
import type { ObjectStore } from "../profile/s3.js";

/**
 * With `bucket`, each request is also kept in the stack's bucket under `build-requests/<hash>.json`, encrypted with
 * its KMS key, so an executor that replaces one terminated mid-build finds the request and finishes the job.
 */
export class BuildRequestStore {
  constructor(private readonly dir: string, private readonly bucket?: ObjectStore) {}

  /** Keeps a request under its hash; refuses one that doesn't hash to it. */
  async put(hash: string, req: BuildRequest): Promise<{ stored: true }> {
    if (!/^[0-9a-f]{64}$/.test(hash) || requestHash(req) !== hash) throw new Error("invalid: the build request doesn't hash to its request hash");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(this.dir, `${hash}.json`), JSON.stringify(req), { mode: 0o600 });
    await this.bucket?.put(`build-requests/${hash}.json`, JSON.stringify(req));
    return { stored: true };
  }

  /**
   * A request that came through the relay (design §14.5): it may name no path on the executor, since the executor
   * derives where a build's source comes from itself, and its git trees are named by their full ids.
   */
  async putRelayed(hash: string, req: BuildRequest): Promise<{ stored: true }> {
    for (const c of contextsOf(req)) {
      if (!("git" in c)) continue;
      if (c.git.localRepo !== undefined) throw new Error("invalid: a build request sent through the relay names no localRepo; the executor reads source only from what it holds");
      if (!FULL_OBJECT_ID.test(c.git.tree)) throw new Error(`invalid: a git context names its tree by its full object id, not ${JSON.stringify(c.git.tree)}`);
    }
    return this.put(hash, req);
  }

  async get(hash: string): Promise<BuildRequest | null> {
    if (!/^[0-9a-f]{64}$/.test(hash)) return null;
    try { return JSON.parse(readFileSync(join(this.dir, `${hash}.json`), "utf8")) as BuildRequest; } catch { /* not on this instance */ }
    const body = await this.bucket?.get(`build-requests/${hash}.json`);
    if (!body) return null;
    const req = JSON.parse(body.toString("utf8")) as BuildRequest;
    return requestHash(req) === hash ? req : null;
  }
}

/**
 * The executor's I4 image records, hosted: an env build's whole request stays here under its hash, and I4 carries
 * only its content-free form and that hash (design §13.1). The control plane answers from its build records, which
 * outlive the images they name, so what it calls present counts only while `holds` finds that digest under the tag in
 * the registry (GH-108).
 */
export function hostedRecords(i4: ImageRecords & { bareProject?(envId: string, project: string): string }, store: BuildRequestStore,
  holds: (repo: string, tag: string, digest: string) => Promise<boolean>): ImageRecords {
  return {
    resolve: async (id, images) => Promise.all((await i4.resolve(id, images)).map(async (r): Promise<ResolvedImage> =>
      r.state !== "present" || await holds(r.repo, r.tag, r.manifestDigest!) ? r : { repo: r.repo, tag: r.tag, state: "absent" })),
    request: async (id, generation, asked) => {
      // Stored, hashed and sent under the project's own name, which the control plane checks and the build job reads.
      const req = i4.bareProject ? { ...asked, project: i4.bareProject(id, asked.project) } : asked;
      const hash = requestHash(req);
      await store.put(hash, req);
      const sent = { ...contentFree(req), requestHash: hash } as BuildRequest;
      const rec = await i4.request(id, generation, sent);
      if (rec.reason !== "present" || !("push" in req.output)) return rec;
      const { repo, tag } = req.output.push;
      return await holds(repo, tag, rec.manifestDigest!) ? rec : i4.request(id, generation, { ...sent, force: true });
    },
    wait: (id, s) => i4.wait(id, s),
    release: (id, b) => i4.release(id, b),
  };
}
