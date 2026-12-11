import type { StepPayloads } from "../inputs.js";
import { defaultRunners, verify as runVerify, type Scenario } from "@pixie/verify";
import { jobError, type JobPayloads } from "../../protocol/jobs.js";
import type { StepEnv } from "../executor.js";
import { verifyTarget } from "../verify-target.js";
import { redact } from "../../protocol/redact.js";
import { envContext, handleOf } from "./common.js";

/** Runs a verify_run (design §11.1) and writes the evidence bundle under ~/.pixie-env/evidence. */
export async function verify(s: StepEnv): Promise<unknown> {
  const p = s.job.payload as StepPayloads["verify"];
  const h = handleOf(s);
  const c = p.compiled;
  const scenarios: Scenario[] = p.scenarios.map((name) => {
    const sc = c.verify.scenarios[name];
    if (!sc) throw jobError("policy", `no scenario named ${name}`, { retryable: false });
    return sc as Scenario;
  });
  const evidenceDir = s.deps.evidenceDir;
  if (!evidenceDir) throw jobError("internal", "the executor has no evidence directory", { retryable: false });
  const target = verifyTarget({ deps: s.deps, runtime: s.runtime, handle: h, ctx: s.ctx, payload: p, envId: s.job.envId, generation: s.job.generation, ...(s.job.tenant ? { tenant: s.job.tenant } : {}) });
  const manifest = await runVerify({
    runId: p.runId, env: { id: s.job.envId, slug: p.slug, project: p.project, runtime: s.runtime.kind }, scenarios,
    ...(c.verify.dbDiff ? { dbDiff: c.verify.dbDiff } : {}),
    specSha256: p.specSha256, approvedSha256: p.approvedSha256, evidenceDir,
  }, target, s.deps.runners ?? defaultRunners(), {
    signal: s.ctx.signal, ...(s.deps.verifyClock ? { clock: s.deps.verifyClock } : {}),
    // The evidence reaches the agent and, hosted, the stack's bucket: the project's secret values never do (design §14.5).
    redact: (text) => redact(text, s.secretValues),
  });
  const plugin = s.ctx.plugins.get(c.project);
  await plugin?.onVerifyResult?.(manifest as never, envContext(s, h, c, p.slug)).catch((err) => {
    s.ctx.log({ level: "warn", msg: `onVerifyResult failed: ${(err as Error).message}` });
  });
  // Hosted, the run's files go to the stack's bucket, from which I5 evidence reads them (ACX-16, RLY-13).
  if (s.deps.evidenceSink) await s.deps.evidenceSink(manifest.runId);
  // The manifest and its files stay in the result directory; the control plane gets the run id and verdicts (design §5.11).
  return { runId: manifest.runId, verdicts: Object.fromEntries(manifest.scenarios.map((sc) => [sc.name, { verdict: sc.verdict, gate: sc.gate }])) };
}
