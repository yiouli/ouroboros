/**
 * The `bench` and `profile` runners (catalog-reference.md, "run for eval, bench and profile").
 *
 * `bench` runs the block's command `samples` times, reads one number from each call, and holds
 * their median to `budget.max`, `budget.min` and `budget.max_regression`, a ratio against the
 * before run's number. Its `numbers.json` holds every sample, their spread and the target, which
 * the `numbers` check reads. A call that fails or gives no number is an `error`: it says nothing
 * about how fast the product is.
 *
 * `profile` runs the command, which writes the profile file `profile` names under `{out}`, and
 * keeps that file as the run's `profile` evidence; the `profile` check fails a file the run didn't
 * write or that is empty. With a `budget` it reads and holds a number as `bench` does.
 */
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { CaseDef } from "../case.js";
import type { CaseRunner, RunContext, RunEvidence, RunnerResult, RunTarget, StepRecord } from "../run.js";
import { Caller, callError, declaredSamples, isMap, median, readNumber, readRule, readText, words, type Read } from "./sampled.js";

export const NUMBERS_SCHEMA = "ouroboros/numbers@1";

interface Budget { max?: number; min?: number; max_regression?: number }

function budgetOf(v: unknown): Budget | string {
  if (v === undefined) return {};
  if (!isMap(v)) return "run.budget must be a map of max, min and max_regression";
  const b: Budget = {};
  for (const k of ["max", "min", "max_regression"] as const) {
    if (v[k] === undefined) continue;
    if (typeof v[k] !== "number" || !Number.isFinite(v[k])) return `run.budget.${k} must be a number`;
    b[k] = v[k] as number;
  }
  return b;
}

/** Holds the median to the budget: one expectation per bound, in the order max, min, max_regression. */
function holdBudget(value: number, b: Budget, ctx: RunContext, steps: StepRecord[]): RunnerResult | null {
  const at = new Date().toISOString();
  const seen = String(value);
  if (b.max !== undefined) steps.push({ id: "budget.max", role: "expectation", status: value <= b.max ? "ok" : "failed", expected: `at most ${b.max}`, seen, at });
  if (b.min !== undefined) steps.push({ id: "budget.min", role: "expectation", status: value >= b.min ? "ok" : "failed", expected: `at least ${b.min}`, seen, at });
  if (b.max_regression !== undefined) {
    if (!ctx.baseline) {
      steps.push({ id: "budget.max_regression", role: "expectation", status: "skipped", expected: `at most ${b.max_regression} times the before run's number`, seen: "no before run to compare with", at });
      return { verdict: "error", failedStep: "budget.max_regression", steps, measured: value, summary: "budget.max_regression needs a before run's number; make one with ob cases run <id> --before" };
    }
    const limit = ctx.baseline.value * b.max_regression;
    steps.push({ id: "budget.max_regression", role: "expectation", status: value <= limit ? "ok" : "failed", expected: `at most ${b.max_regression} times the before run's ${ctx.baseline.value}, so ${limit}`, seen, at });
  }
  return null;
}

/** Runs the calls, reads their numbers, writes numbers.json and holds the median to the budget. */
async function measure(c: CaseDef, t: RunTarget, out: RunEvidence, ctx: RunContext, o: { n: number; rule: Read; budget: Budget; dirOf: (i: number) => string; after?: (i: number, dir: string) => string | null; numbers?: boolean }): Promise<RunnerResult> {
  const caller = new Caller(c, t, out, ctx);
  if (caller.timeoutMs === null) return { verdict: "error", steps: [], summary: "run.timeout is not a duration such as 30s or 10m" };
  const steps: StepRecord[] = [];
  const values: number[] = [];
  for (let i = 0; i < o.n; i++) {
    const id = o.n === 1 ? "run" : `sample-${i + 1}`;
    const dir = o.dirOf(i);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const call = await caller.call(id, [], { out: dir, samples: String(o.n) });
    steps.push(call.step);
    const err = callError(call);
    if (err) return { ...err, steps };
    if (call.r.code !== 0) {
      Object.assign(call.step, { status: "failed", seen: `exit ${call.r.code}` });
      return { verdict: "error", failedStep: id, steps, summary: `${id} exited ${call.r.code}, so its number says nothing` };
    }
    const kept = o.after?.(i, dir);
    if (kept) { Object.assign(call.step, { status: "failed", seen: kept }); return { verdict: "error", failedStep: id, steps, summary: kept }; }
    const v = readNumber(o.rule, call);
    if (typeof v === "string") { Object.assign(call.step, { status: "failed", seen: v }); return { verdict: "error", failedStep: id, steps, summary: `${id} gave no number: ${v}` }; }
    call.step.seen = String(v);
    values.push(v);
  }
  const value = median(values);
  if (o.numbers !== false) out.write("numbers", "numbers.json", `${JSON.stringify({
    schema: NUMBERS_SCHEMA, read: readText(o.rule), samples: o.n, values, value,
    spread: { min: Math.min(...values), max: Math.max(...values) }, target: t.name, budget: o.budget,
    ...(ctx.baseline ? { before: ctx.baseline } : {}),
  }, null, 2)}\n`);
  const stopped = holdBudget(value, o.budget, ctx, steps);
  if (stopped) return stopped;
  const failed = steps.find((s) => s.role === "expectation" && s.status === "failed");
  if (failed) return { verdict: "fail", failedStep: failed.id, steps, measured: value, summary: `Fails at ${failed.id}: expected ${failed.expected}, read ${failed.seen}` };
  return { verdict: "pass", steps, measured: value, summary: `Passes: ${readText(o.rule)} ${value}, the median of ${values.length}` };
}

export class BenchCaseRunner implements CaseRunner {
  readonly name = "bench";
  readonly modes = ["deterministic" as const];
  readonly sampled = true;

  async run(c: CaseDef, t: RunTarget, out: RunEvidence, ctx: RunContext): Promise<RunnerResult> {
    const block = c.run ?? {};
    if (!words(block.argv).length) return { verdict: "error", steps: [], summary: "the bench case names no run.argv" };
    const declared = declaredSamples(block, 5);
    if (declared === null) return { verdict: "error", steps: [], summary: "run.samples must be a whole number above zero" };
    const rule = readRule(block.read);
    if (typeof rule === "string") return { verdict: "error", steps: [], summary: rule };
    const budget = budgetOf(block.budget);
    if (typeof budget === "string") return { verdict: "error", steps: [], summary: budget };
    return measure(c, t, out, ctx, { n: ctx.samples ?? declared, rule, budget, dirOf: () => out.dir });
  }
}

export class ProfileCaseRunner implements CaseRunner {
  readonly name = "profile";
  readonly modes = ["deterministic" as const];
  readonly sampled = true;

  async run(c: CaseDef, t: RunTarget, out: RunEvidence, ctx: RunContext): Promise<RunnerResult> {
    const block = c.run ?? {};
    if (!words(block.argv).length) return { verdict: "error", steps: [], summary: "the profile case names no run.argv" };
    const name = typeof block.profile === "string" && block.profile.trim() ? block.profile : null;
    if (!name || name.includes("..") || name.startsWith("/")) return { verdict: "error", steps: [], summary: "run.profile must name the profile file the command writes under {out}" };
    const declared = declaredSamples(block, 1);
    if (declared === null) return { verdict: "error", steps: [], summary: "run.samples must be a whole number above zero" };
    const rule = readRule(block.read);
    if (typeof rule === "string") return { verdict: "error", steps: [], summary: rule };
    const budget = budgetOf(block.budget);
    if (typeof budget === "string") return { verdict: "error", steps: [], summary: budget };
    const n = ctx.samples ?? declared;
    const sub = (i: number) => (n === 1 ? "" : join("samples", String(i + 1)));
    const r = await measure(c, t, out, ctx, {
      n, rule, budget, dirOf: (i) => join(out.dir, sub(i)), numbers: block.budget !== undefined,
      after: (i, dir) => {
        if (!existsSync(join(dir, name))) return `the command wrote no ${name} under {out}`;
        out.claim("profile", join(sub(i), name));
        return null;
      },
    });
    // With no budget, the profile is the run's point, and its number no one asked for is left out.
    if (block.budget === undefined && r.verdict === "pass") { const { measured: _, ...rest } = r; return { ...rest, summary: `Passes: wrote ${name}${n > 1 ? ` in each of ${n} samples` : ""}` }; }
    return r;
  }
}
