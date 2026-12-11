import type { AttemptResult, EvidenceWriter, Scenario, ScenarioRunner, VerifyTarget } from "../types.js";

/** Runs a command inside a service (e.g. a contract test suite). Exit 0 passes. */
export class CommandRunner implements ScenarioRunner {
  readonly kind = "command" as const;

  async run(s: Scenario, t: VerifyTarget, out: EvidenceWriter): Promise<AttemptResult> {
    if (!s.service || !s.argv?.length) return { verdict: "error", failedAssertion: "command scenarios need service and argv", artifacts: [] };
    const r = await t.exec(s.service, s.argv);
    const log = await out.attemptFile("stdout.txt", `$ ${s.argv.join(" ")}\n${r.stdout}${r.stderr ? `\n--- stderr ---\n${r.stderr}` : ""}`);
    if (r.code === 0) return { verdict: "pass", artifacts: [log] };
    const tail = (r.stderr || r.stdout).trim().split("\n").slice(-5).join("\n");
    return { verdict: "fail", failedAssertion: `${s.argv.join(" ")} exited ${r.code}: ${tail}`, artifacts: [log] };
  }
}
