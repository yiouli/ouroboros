/**
 * `runCase` (docs/ouroboros/implementation.md, section 12.5): starts the target, runs the case's
 * runner, keeps the files the case captures, runs each evidence check and returns the record.
 *
 * The verdict rules: a runner that ends at its timeout gives `error`, never `fail`; a runner that
 * passes only on a retry gives `flaky`, by the rule of flake.ts; a check that fails turns a `pass`
 * into an `error`, with the check's name in the summary; a runner the registry does not hold, and a
 * target that never becomes ready, give `error`. The caller fills in what only it knows: the
 * commit, tree, fingerprint and base the run is on, and the level it ran at.
 *
 * A runner with a broken version, the `eval` runner's `teeth`, runs it by `teethDue`: when the
 * case's definition differs from the one its last teeth run recorded, at the `merge` level, and
 * never on a run cut to fewer samples than the case declares.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { CaseDef } from "./case.js";
import { durationMs } from "./case.js";
import { DEFAULT_COMMAND_TIMEOUT } from "./case-runners/command.js";
import { checkEvidence } from "./evidence-checks.js";
import { EvidenceFolder, type Redactor } from "./evidence.js";
import { scenarioVerdict } from "./flake.js";
import type { Registry, RunContext, RunnerResult, RunRecord, RunTarget } from "./run.js";
import { RUN_SCHEMA } from "./run.js";
import { systemClock, type Clock } from "./types.js";

export interface RunCaseOptions {
  outDir: string;
  /** How many more times a failing runner is tried; a pass on a retry is `flaky`. Default 0. */
  retries?: number;
  clock?: Clock;
  signal?: AbortSignal;
  /** The run's id; one is made when absent. */
  id?: string;
  /** The whole run's time limit; default the block's `timeout`, else 10 minutes. */
  timeoutMs?: number;
  /** Makes a log safe to post; the `redacted` check reads what it still finds. */
  redact?: Redactor;
  judge?: RunContext["judge"];
  /** Fields of the record only the caller knows. */
  record?: Partial<Pick<RunRecord, "commit" | "tree" | "fingerprint" | "base" | "level" | "defHash" | "samplesCap">>;
  /** The `defHash` the case's last teeth run recorded, whose broken version failed as it must. */
  lastTeeth?: string;
  /** Runs the broken version, or not, whatever `teethDue` says, as a before run on the base does. */
  teeth?: boolean;
  /** The before run's number and target, for `budget.max_regression`. */
  baseline?: RunContext["baseline"];
}

/** Whether a run runs the case's broken version (docs/ouroboros/implementation.md, section 12.5). */
export function teethDue(o: { level?: string; defHash?: string; lastTeeth?: string; samplesCap?: number }): boolean {
  if (o.samplesCap !== undefined) return false;
  if (o.level === "merge") return true;
  return !o.defHash || o.defHash !== o.lastTeeth;
}

/** The facts the runner gave for a clip, for its checks. */
const clipOf = (r: RunnerResult, path: string) => { const f = r.clips?.find((c) => c.path === path); return f ? { clip: f } : {}; };

export const newRunId = () => `r-${randomBytes(4).toString("hex")}`;

/** The files a capture entry names: a path, or a `*` in its last part, under `{out}` or the target's root. */
function captured(path: string, outDir: string, root: string): string[] {
  const full = path.replace("{out}", outDir);
  const at = isAbsolute(full) ? full : join(root, full);
  if (!basename(at).includes("*")) return existsSync(at) ? [at] : [];
  const re = new RegExp(`^${basename(at).split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
  try { return readdirSync(dirname(at)).filter((n) => re.test(n)).sort().map((n) => join(dirname(at), n)); } catch { return []; }
}

export async function runCase(c: CaseDef, t: RunTarget, reg: Registry, opts: RunCaseOptions): Promise<RunRecord> {
  const clock = opts.clock ?? systemClock;
  const id = opts.id ?? newRunId();
  const started = Date.now();
  const out = new EvidenceFolder(opts.outDir, opts.redact);
  const timeoutMs = opts.timeoutMs ?? durationMs(c.run?.timeout ?? DEFAULT_COMMAND_TIMEOUT) ?? 600_000;
  const record = (r: RunnerResult & { attempts?: ("pass" | "fail" | "error")[] }): RunRecord => {
    const finished = Date.now();
    const evidence = out.entries.map((entry) => checkEvidence({ dir: out.dir, entry, steps: r.steps, startedMs: started, finishedMs: finished, ...(opts.redact ? { redact: opts.redact } : {}), ...(c.settings ? { settings: c.settings } : {}), ...clipOf(r, entry.path) }));
    let verdict: RunRecord["verdict"] = r.attempts ? scenarioVerdict(r.attempts) : r.verdict;
    let summary = r.summary;
    const broken = evidence.flatMap((e) => e.checks.filter((x) => !x.ok).map((x) => ({ file: e.path, ...x })));
    if ((verdict === "pass" || verdict === "flaky") && broken.length) {
      verdict = "error";
      summary = `The evidence check ${broken[0]!.name} failed on ${broken[0]!.file}${broken[0]!.detail ? `: ${broken[0]!.detail}` : ""}, so the pass can't be trusted`;
    }
    return {
      schema: RUN_SCHEMA, id, case: c.id, defHash: opts.record?.defHash ?? "",
      commit: opts.record?.commit ?? "", tree: opts.record?.tree ?? "", fingerprint: opts.record?.fingerprint ?? "", base: opts.record?.base ?? "",
      target: { name: t.name, kind: t.kind }, settings: c.settings ?? {}, verdict, level: opts.record?.level ?? "change",
      ...(opts.record?.samplesCap !== undefined ? { samplesCap: opts.record.samplesCap } : {}),
      ...(r.void && verdict === "error" ? { void: r.void } : {}),
      ...(r.samples ? { samples: r.samples } : {}),
      ...(r.teeth ? { teeth: { defHash: opts.record?.defHash ?? "", broken: r.teeth.broken } } : {}),
      ...(r.measured !== undefined ? { measured: r.measured } : {}),
      ...(r.failedStep && verdict !== "pass" ? { failedStep: r.failedStep } : {}),
      steps: r.steps, evidence, summary,
      startedAt: new Date(started).toISOString(), finishedAt: new Date(finished).toISOString(),
    };
  };

  const runner = reg.runners.get(c.runner);
  if (!runner) {
    await t.stop().catch(() => {});
    return record({ verdict: "error", steps: [], summary: `no ${c.runner} runner: list its extension in verification.extensions` });
  }

  const ac = new AbortController();
  const onAbort = () => ac.abort(opts.signal?.reason);
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  // The runner's timeout starts once the target is ready: a target's start has its own limit, such
  // as a process's ready.within or a provider's wait for its environment.
  let timer: NodeJS.Timeout | undefined;
  try {
    try { await t.start?.(ac.signal); } catch (e) {
      return record({ verdict: "error", failedStep: "start", steps: [{ id: "start", role: "setup", status: "failed", seen: (e as Error).message }], summary: `The target ${t.name} never became ready: ${(e as Error).message}` });
    }
    timer = setTimeout(() => ac.abort(new Error("timeout")), timeoutMs);
    const ctx: RunContext = {
      timeoutMs, signal: ac.signal, clock, drivers: reg.drivers, vars: { out: out.dir }, outDir: out.dir,
      judge: opts.judge ?? (async () => ({ verdict: "no", why: "no judge was given to this run" })),
      teeth: opts.teeth ?? teethDue({ level: opts.record?.level, defHash: opts.record?.defHash, lastTeeth: opts.lastTeeth, samplesCap: opts.record?.samplesCap }),
      ...(opts.record?.samplesCap !== undefined ? { samples: opts.record.samplesCap } : {}),
      ...(opts.baseline ? { baseline: opts.baseline } : {}),
    };
    const attempts: ("pass" | "fail" | "error")[] = [];
    let last: RunnerResult;
    for (;;) {
      try { last = await runner.run(c, t, out, ctx); } catch (e) {
        last = ac.signal.aborted
          ? { verdict: "error", void: "timeout", steps: [], summary: `Timed out after ${Math.round(timeoutMs / 1000)} s, so the run says nothing about the product` }
          : { verdict: "error", steps: [], summary: `the ${c.runner} runner stopped: ${(e as Error).message}` };
      }
      attempts.push(last.verdict);
      // A timeout is never retried here: the caller runs the case once more alone.
      if (last.verdict === "pass" || last.void || attempts.length > (opts.retries ?? 0)) break;
    }
    // The target's own logs for the run's window, one file per service.
    try {
      const logs = await t.logs(new Date(started), new Date());
      for (const [service, text] of Object.entries(logs)) if (text.trim()) out.write("log", `logs/${service.replace(/[^\w.-]+/g, "-")}.log`, text);
    } catch { /* a target that can't give its logs leaves none */ }
    for (const cap of c.capture ?? []) {
      for (const file of captured(cap.path, out.dir, t.root)) {
        if (dirname(file) === out.dir) { if (!out.entries.some((e) => e.path === basename(file))) out.claim(cap.kind, basename(file), cap.publish ?? true); continue; }
        out.adopt(cap.kind, file, cap.publish ?? true);
      }
    }
    return record({ ...last, attempts });
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
    await t.stop().catch(() => {});
  }
}
