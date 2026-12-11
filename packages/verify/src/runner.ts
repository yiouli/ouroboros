/**
 * `verify()` (design §5.11, §11.1): for each scenario, reset data if asked, snapshot the diffed
 * tables, run the runner, poll the terminal-state checks, diff, collect logs,
 * write the bundle, and retry once on failure (a pass on retry is `flaky`).
 */
import { Bundle, safe } from "./bundle.js";
import { diff, snapshot, summarize } from "./dbdiff.js";
import { describeFailure, pollExpect } from "./expect.js";
import { runVerdict, scenarioVerdict, shouldRetry } from "./flake.js";
import type { AttemptRecord, Clock, EvidenceManifest, ScenarioRecord, ScenarioRunner, VerifyRequest, VerifyTarget } from "./types.js";
import { systemClock } from "./types.js";

export interface VerifyOptions {
  clock?: Clock;
  signal?: AbortSignal;
  /** How often expect checks poll. */
  pollMs?: number;
  /** Logs are collected for [start - margin, end + margin]. */
  logMarginMs?: number;
  /** Applied to every text file the bundle writes, such as the project's secret values replaced (design §14.5). */
  redact?: (text: string) => string;
}

export async function verify(req: VerifyRequest, t: VerifyTarget, runners: ScenarioRunner[], opts: VerifyOptions = {}): Promise<EvidenceManifest> {
  const clock = opts.clock ?? systemClock;
  const signal = opts.signal ?? new AbortController().signal;
  const bundle = new Bundle(req.evidenceDir, req.runId, opts.redact);
  const startedAt = clock.now();
  const fingerprint = await t.fingerprint();
  const records: ScenarioRecord[] = [];
  const margin = opts.logMarginMs ?? 5_000;

  for (const s of req.scenarios) {
    const runner = runners.find((r) => r.kind === s.runner);
    const sha = req.specSha256[s.name];
    const gate: ScenarioRecord["gate"] = !s.gate ? false : sha && req.approvedSha256[s.name] === sha ? true : "unapproved";
    const rec: ScenarioRecord = { name: s.name, gate, verdict: "error", attempts: [], ...(sha ? { specSha256: sha } : {}) };
    records.push(rec);
    if (!runner) {
      rec.attempts.push({ verdict: "error", failedAssertion: `no ${s.runner} runner available`, startedAt: clock.now(), durationMs: 0, artifacts: [] });
      continue;
    }
    const scenarioStart = clock.now();
    let before: Awaited<ReturnType<typeof snapshot>> | undefined;
    const outcomes: ("pass" | "fail" | "error")[] = [];
    do {
      const n = outcomes.length + 1;
      const out = bundle.attempt(s.name, n);
      const t0 = clock.now();
      let a: AttemptRecord;
      try {
        if (s.resetData) await t.resetData();
        if (req.dbDiff) before = await snapshot(t, req.dbDiff);
        const r = await runner.run(s, t, out, signal, { timeoutMs: req.scenarioTimeoutMs ?? 15 * 60_000 });
        a = { verdict: r.verdict, startedAt: t0, durationMs: 0, artifacts: r.artifacts, ...(r.failedAssertion ? { failedAssertion: r.failedAssertion } : {}) };
        if (r.verdict === "pass") {
          const results = [];
          for (const c of s.expect) {
            const o = await pollExpect(c, t, { ...(req.dbDiff ? { service: req.dbDiff.service, db: req.dbDiff.database } : {}) }, clock, signal, opts.pollMs);
            results.push(o);
            if (!o.ok) {
              a.verdict = "fail";
              a.failedAssertion = describeFailure(o);
              break;
            }
          }
          if (s.expect.length) a.artifacts.push(await out.attemptFile("expect.json", JSON.stringify(results, null, 2)));
        }
      } catch (err) {
        a = { verdict: "error", failedAssertion: err instanceof Error ? err.message : String(err), startedAt: t0, durationMs: 0, artifacts: [] };
      }
      a.durationMs = clock.now() - t0;
      rec.attempts.push(a);
      outcomes.push(a.verdict);
    } while (shouldRetry(outcomes, s.retries) && !signal.aborted);
    rec.verdict = scenarioVerdict(outcomes);

    if (req.dbDiff && before) {
      try {
        const d = diff(before, await snapshot(t, req.dbDiff));
        rec.dbDiff = await bundle.file(`${safe(s.name)}/db-diff.json`, JSON.stringify({ summary: summarize(d), tables: d }, null, 2));
      } catch (err) {
        rec.dbDiff = await bundle.file(`${safe(s.name)}/db-diff.json`, JSON.stringify({ error: (err as Error).message }));
      }
    }
    try {
      const logs = await t.logs(scenarioStart - margin, clock.now() + margin);
      for (const [svc, text] of Object.entries(logs)) await bundle.file(`logs/${safe(svc)}.log`, text);
    } catch {
      // Logs are evidence, not the verdict.
    }
  }

  const manifest: EvidenceManifest = {
    schema: 1, runId: req.runId, env: req.env, fingerprint, scenarios: records,
    verdict: runVerdict(records.map((r) => r.verdict)), startedAt, finishedAt: clock.now(),
  };
  await bundle.writeManifest(manifest);
  return manifest;
}
