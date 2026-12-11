/** Evidence bundles (design §11.3): one directory per run, manifest.json schema 1. */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import type { EvidenceManifest, EvidenceWriter } from "./types.js";

export const BUNDLE_SCHEMA_VERSION = 1;

export class Bundle {
  readonly dir: string;

  constructor(evidenceDir: string, readonly runId: string, private readonly redact?: (text: string) => string) {
    this.dir = join(evidenceDir, runId);
  }

  private scrub(content: string | Buffer): string | Buffer {
    return typeof content === "string" && this.redact ? this.redact(content) : content;
  }

  /** A writer for one scenario attempt: <scenario>/attempt-<n>/. */
  attempt(scenario: string, n: number): EvidenceWriter {
    const base = join(this.dir, safe(scenario), `attempt-${n}`);
    return {
      attemptFile: async (name, content) => {
        const p = join(base, name);
        await mkdir(dirname(p), { recursive: true, mode: 0o700 });
        await writeFile(p, this.scrub(content), { mode: 0o600 });
        return relative(this.dir, p);
      },
    };
  }

  async file(rel: string, content: string | Buffer): Promise<string> {
    const p = join(this.dir, rel);
    await mkdir(dirname(p), { recursive: true, mode: 0o700 });
    await writeFile(p, this.scrub(content), { mode: 0o600 });
    return rel;
  }

  async writeManifest(m: EvidenceManifest): Promise<string> {
    return this.file("manifest.json", JSON.stringify(m, null, 2) + "\n");
  }
}

/** Reads and checks a manifest. Throws with the reason when it isn't schema 1. */
export async function readManifest(bundleDir: string): Promise<EvidenceManifest> {
  const m = JSON.parse(await readFile(join(bundleDir, "manifest.json"), "utf8")) as EvidenceManifest;
  return validateManifest(m);
}

export function validateManifest(m: unknown): EvidenceManifest {
  const x = m as EvidenceManifest;
  const fail = (why: string) => {
    throw new Error(`invalid evidence manifest: ${why}`);
  };
  if (!x || typeof x !== "object") fail("not an object");
  if (x.schema !== BUNDLE_SCHEMA_VERSION) fail(`schema ${String(x.schema)}, want ${BUNDLE_SCHEMA_VERSION}`);
  if (typeof x.runId !== "string" || !x.runId) fail("runId");
  if (!x.env?.id || !x.env.slug) fail("env");
  if (!x.fingerprint || typeof x.fingerprint.treeId !== "string") fail("fingerprint.treeId");
  if (!Array.isArray(x.scenarios)) fail("scenarios");
  for (const s of x.scenarios) {
    if (!["pass", "fail", "flaky", "error"].includes(s.verdict)) fail(`scenario ${s.name} verdict ${s.verdict}`);
    if (!Array.isArray(s.attempts) || s.attempts.length === 0) fail(`scenario ${s.name} has no attempts`);
  }
  if (!["pass", "fail", "flaky", "error"].includes(x.verdict)) fail("verdict");
  return x;
}

export function safe(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, "_");
}
