import type { AttemptResult, EvidenceWriter, RunnerContext, Scenario, ScenarioRunner, VerifyTarget } from "../types.js";

/** Sends the scenario's requests in order; the first unexpected status fails it. */
export class HttpRunner implements ScenarioRunner {
  readonly kind = "http" as const;

  async run(s: Scenario, t: VerifyTarget, out: EvidenceWriter, signal: AbortSignal, ctx: RunnerContext): Promise<AttemptResult> {
    const log: string[] = [];
    let failed: string | undefined;
    for (const [i, q] of (s.requests ?? []).entries()) {
      const base = t.urls[q.route];
      if (!base) {
        failed = `request ${i}: no route ${q.route}`;
        break;
      }
      const url = `${base}${q.path}`;
      const headers: Record<string, string> = { ...(q.body !== undefined ? { "content-type": "application/json" } : {}) };
      const res = await (t.fetch ?? fetch)(url, { method: q.method, headers, ...(q.body !== undefined ? { body: JSON.stringify(q.body) } : {}), signal });
      const text = await res.text();
      log.push(`${q.method} ${url} → ${res.status}\n${text.slice(0, 4000)}`);
      if (!q.expect.includes(res.status)) {
        failed = `${q.method} ${q.path} answered ${res.status}, want ${q.expect.join(" or ")}`;
        break;
      }
    }
    const file = await out.attemptFile("http.txt", log.join("\n\n") + "\n");
    return failed ? { verdict: "fail", failedAssertion: failed, artifacts: [file] } : { verdict: "pass", artifacts: [file] };
  }
}
