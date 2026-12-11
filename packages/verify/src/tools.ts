/**
 * The verifier's own agent tools (design §5.11 Routing). The host registers each next to its own tools and routes it
 * as the `method` it names, passing the arguments on unread; the results are the verifier's, built here from a
 * run's manifest and result directory.
 */
import type { EvidenceManifest } from "./types.js";

export interface VerifierTool {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required: string[] };
  /** The IPC method the host routes the call as: verifier.run queues a verify job, the others are live calls. */
  method: `verifier.${string}`;
}

const env = { type: "string", description: "The env id or slug." };

export const tools: VerifierTool[] = [
  {
    name: "verify_run",
    description:
      "Run a verification scenario (or all gates, or all) against the env and return verdicts, the failed assertion and paths to evidence. " +
      "Refused while the env is behind the worktree: run env_up first.",
    inputSchema: { type: "object", properties: { env, scenario: { type: "string" }, gates: { type: "boolean" }, all: { type: "boolean" }, report: { type: "boolean" } }, required: ["env"] },
    method: "verifier.run",
  },
  {
    name: "verify_list",
    description:
      "The env's verification scenarios: each one's name, runner (playwright, http or command), whether the spec marks it a gate, " +
      "and its approval. A gate counts only when approved, meaning its pinned hash matches its current spec.",
    inputSchema: { type: "object", properties: { env }, required: ["env"] },
    method: "verifier.list",
  },
  {
    name: "evidence_get",
    description:
      "A summary of one verify_run's evidence bundle, by the runId verify_run returned: the verdict, the commit and tree it ran against, " +
      "each scenario's verdict and failed assertion, and the bundle's path for traces and videos.",
    inputSchema: { type: "object", properties: { run_id: { type: "string" } }, required: ["run_id"] },
    method: "verifier.evidence",
  },
];

/** verify_run's result: each scenario's verdict, failed assertion and evidence files, as absolute paths. */
export function runResult(manifest: EvidenceManifest, bundlePath: string, statuses: string[]) {
  const abs = (rel: string) => `${bundlePath}/${rel}`;
  return {
    runId: manifest.runId, verdict: manifest.verdict, bundlePath, statuses,
    scenarios: manifest.scenarios.map((sc) => {
      const failed = [...sc.attempts].reverse().find((a) => a.failedAssertion);
      return {
        name: sc.name, verdict: sc.verdict, gate: sc.gate, attempts: sc.attempts.length,
        ...(failed && sc.verdict !== "pass" ? { failedAssertion: failed.failedAssertion } : {}),
        artifacts: sc.attempts.flatMap((a) => a.artifacts).map(abs), ...(sc.dbDiff ? { dbDiff: abs(sc.dbDiff) } : {}),
      };
    }),
  };
}

/** evidence_get's result: a run's summary without its files. */
export function evidenceSummary(manifest: EvidenceManifest, bundlePath: string) {
  const m = manifest as EvidenceManifest & { startedAt?: unknown; finishedAt?: unknown };
  return {
    runId: m.runId, verdict: m.verdict, env: m.env, headSha: m.fingerprint?.headSha ?? null, dirty: !!m.fingerprint?.dirty,
    startedAt: m.startedAt ?? null, finishedAt: m.finishedAt ?? null, bundlePath,
    scenarios: m.scenarios.map((sc) => {
      const failed = [...sc.attempts].reverse().find((a) => a.failedAssertion);
      return { name: sc.name, verdict: sc.verdict, gate: sc.gate, attempts: sc.attempts.length, ...(failed && sc.verdict !== "pass" ? { failedAssertion: failed.failedAssertion! } : {}) };
    }),
  };
}
