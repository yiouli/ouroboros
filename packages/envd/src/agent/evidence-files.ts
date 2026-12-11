/**
 * I5 evidence, the executor's side (design §5.5, §11): a verify run's result files, read from the executor's
 * result directory, for the environment the run belongs to only.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { EvidenceFile } from "../protocol/live.js";

export function readEvidence(evidenceDir: string, envId: string, runId: string): EvidenceFile[] {
  if (!/^vr_[0-9T]{15}_[0-9a-f]{6}$/.test(runId)) throw new Error("invalid: not a run id");
  const dir = join(evidenceDir, runId);
  let manifest: { env?: { id?: string } };
  try { manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")); } catch { throw new Error(`not_found: no result directory for ${runId}`); }
  if (manifest.env?.id !== envId) throw new Error(`forbidden: run ${runId} isn't this environment's`);
  const out: EvidenceFile[] = [];
  const walk = (rel: string) => {
    for (const n of readdirSync(join(dir, rel))) {
      const r = rel ? `${rel}/${n}` : n;
      if (statSync(join(dir, r)).isDirectory()) walk(r);
      else out.push({ path: r, content: readFileSync(join(dir, r)).toString("base64") });
    }
  };
  walk("");
  return out;
}
