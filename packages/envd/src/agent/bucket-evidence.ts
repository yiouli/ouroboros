/**
 * Hosted verifier results (design §5.11, §4.4, ACX-16): a verify run's result directory goes to the stack's bucket,
 * `s3://<bucket>/evidence/<run-id>/`, encrypted with the stack's KMS key and expired by a lifecycle rule after
 * `executor.evidence_days`; I5 evidence reads a run's files from there, for the environment the run belongs to only
 * (RLY-13), so a replacement executor still serves every run.
 */
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { EvidenceFile } from "../protocol/live.js";
import type { ObjectStore } from "../profile/s3.js";

export const EVIDENCE_PREFIX = "evidence/";
const RUN_ID = /^vr_[0-9T]{15}_[0-9a-f]{6}$/;

export class BucketEvidence {
  constructor(private readonly o: { store: ObjectStore; dir: string }) {}

  /** Copies a run's result directory to the bucket, then removes the local copy. */
  async upload(runId: string): Promise<void> {
    if (!RUN_ID.test(runId)) throw new Error("invalid: not a run id");
    const dir = join(this.o.dir, runId);
    const walk = (rel: string): string[] => readdirSync(join(dir, rel)).flatMap((n) => {
      const r = rel ? `${rel}/${n}` : n;
      return statSync(join(dir, r)).isDirectory() ? walk(r) : [r];
    });
    // The manifest last: a run's files are complete once it's there.
    const files = walk("").sort((a, b) => (a === "manifest.json" ? 1 : b === "manifest.json" ? -1 : a.localeCompare(b)));
    for (const f of files) await this.o.store.put(`${EVIDENCE_PREFIX}${runId}/${f}`, readFileSync(join(dir, f)));
    rmSync(dir, { recursive: true, force: true });
  }

  /** I5 evidence: a run's files from the bucket, refused for another environment's run. */
  async read(envId: string, runId: string): Promise<EvidenceFile[]> {
    if (!RUN_ID.test(runId)) throw new Error("invalid: not a run id");
    const prefix = `${EVIDENCE_PREFIX}${runId}/`;
    const manifest = await this.o.store.get(`${prefix}manifest.json`);
    if (!manifest) throw new Error(`not_found: no results for ${runId} in the stack's bucket`);
    let env: string | undefined;
    try { env = (JSON.parse(manifest.toString("utf8")) as { env?: { id?: string } }).env?.id; } catch { /* unreadable: refused below */ }
    if (env !== envId) throw new Error(`forbidden: run ${runId} isn't this environment's`);
    const out: EvidenceFile[] = [];
    for (const { key } of await this.o.store.list(prefix)) {
      const body = key === `${prefix}manifest.json` ? manifest : await this.o.store.get(key);
      if (body) out.push({ path: key.slice(prefix.length), content: body.toString("base64") });
    }
    return out;
  }

  /** The bucket's lifecycle rule for results: expired `days` after they're written. */
  async retain(days: number): Promise<void> {
    await this.o.store.expire?.(EVIDENCE_PREFIX, days);
  }
}
