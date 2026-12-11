/** Verify runs' result directories (design §11.3), which the local API reads for evidence_get. Self-hosted, ~/.pixie-env/evidence. */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export class EvidenceDir {
  constructor(readonly dir: string) {}

  /** A run's manifest.json, or null when the run has no result directory. */
  manifest(runId: string): unknown {
    try {
      return JSON.parse(readFileSync(join(this.dir, runId, "manifest.json"), "utf8"));
    } catch {
      return null;
    }
  }

  bundlePath(runId: string): string {
    return join(this.dir, runId);
  }
}
