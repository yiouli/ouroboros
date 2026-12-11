/**
 * I12 Status reporter, phase 1 (design §5.12, §11.5): a commit status through `gh api`, context
 * `pixie-env/<scenario>`. Nothing is reported for a dirty worktree: no commit matches what was tested.
 */
import type { EvidenceManifest } from "./types.js";

export interface StatusReport {
  repo: string;
  sha: string;
  context: string;
  state: "success" | "failure" | "pending" | "error";
  description: string;
  bundlePath: string;
}

export interface StatusReporter {
  readonly kind: "gh-commit-status" | "github-checks";
  report(r: StatusReport): Promise<{ ref: string }>;
}

export type CommandRunner = (argv: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

export class GhCommitStatusReporter implements StatusReporter {
  readonly kind = "gh-commit-status" as const;
  constructor(private readonly run: CommandRunner) {}

  async report(r: StatusReport): Promise<{ ref: string }> {
    const out = await this.run(["gh", "api", "--method", "POST", `repos/${r.repo}/statuses/${r.sha}`,
      "-f", `state=${r.state}`, "-f", `context=${r.context}`, "-f", `description=${r.description.slice(0, 140)}`]);
    if (out.code !== 0) throw new Error(`gh api statuses failed: ${out.stderr.trim()}`);
    const id = (JSON.parse(out.stdout || "{}") as { id?: number }).id;
    return { ref: `${r.repo}@${r.sha.slice(0, 12)}:${r.context}${id ? `#${id}` : ""}` };
  }
}

/** One status per scenario. Returns nothing when the tree was dirty. */
export function statusReports(m: EvidenceManifest, repo: string, bundlePath: string): StatusReport[] {
  if (m.fingerprint.dirty || !m.fingerprint.headSha) return [];
  return m.scenarios.map((s) => {
    const last = s.attempts[s.attempts.length - 1];
    const state: StatusReport["state"] = s.verdict === "pass" ? "success" : s.verdict === "error" ? "error" : "failure";
    const gate = s.gate === "unapproved" ? " [gate unapproved]" : "";
    const description = s.verdict === "pass" || s.verdict === "flaky"
      ? `${s.name}: ${s.verdict} (${s.attempts.length} attempt${s.attempts.length > 1 ? "s" : ""})${gate}`
      : `${s.name}: ${last?.failedAssertion ?? s.verdict}${gate}`;
    return { repo, sha: m.fingerprint.headSha, context: `pixie-env/${s.name}`, state, description, bundlePath };
  });
}
