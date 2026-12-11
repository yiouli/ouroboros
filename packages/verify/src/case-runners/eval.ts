/**
 * The `eval` runner (docs/ouroboros/implementation.md, section 12.5, "Samples"): runs the block's
 * evaluation command, which writes `{out}/results.json` in the shape `ob-engine eval` writes, and
 * reads each item's verdict in each sample. It runs whatever command the case names.
 *
 * An item short of its `pass` runs `samples` more times alone, through the block's `item`
 * arguments, and passes when its pooled samples reach the same share: at `2 of 3`, four of six.
 * The whole case never runs again to turn it green. A sample or row marked `void` (a timeout or a
 * lock wait) says nothing about the item, so it is left out of the count, and an item with no
 * counted sample runs once more alone; one still left with none gives `error`.
 *
 * When `RunContext.teeth` says so, it runs the broken version, the block's `teeth` arguments
 * appended, which must fail. The run's `report.json` records both, and the `report` check turns a
 * pass whose broken version passed too into an `error`.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CaseDef } from "../case.js";
import type { CaseRunner, RunContext, RunEvidence, RunnerResult, RunTarget, StepRecord } from "../run.js";
import { Caller, callError, declaredSamples, isMap, words } from "./sampled.js";

export const EVAL_REPORT_SCHEMA = "ouroboros/eval-report@1";

/** The share of samples an item must pass. */
export type PassRule = { kind: "of"; need: number; of: number } | { kind: "every" } | { kind: "rate"; rate: number };

export const DEFAULT_PASS = "2 of 3";

export function passRule(v: unknown): PassRule | null {
  if (v === undefined) return passRule(DEFAULT_PASS);
  if (typeof v === "number") return v >= 0 && v <= 1 ? { kind: "rate", rate: v } : null;
  if (typeof v !== "string") return null;
  if (v.trim() === "every item in every sample") return { kind: "every" };
  const m = /^\s*(\d+)\s+of\s+(\d+)\s*$/.exec(v);
  if (m) { const need = Number(m[1]); const of = Number(m[2]); return of > 0 && need <= of ? { kind: "of", need, of } : null; }
  const rate = Number(v);
  return v.trim() && Number.isFinite(rate) && rate >= 0 && rate <= 1 ? { kind: "rate", rate } : null;
}

export const passText = (p: PassRule) => (p.kind === "every" ? "every sample" : p.kind === "of" ? `${p.need} of ${p.of}` : `a rate of ${p.rate}`);

/** Whether `passed` of `of` counted samples reach the rule's share. */
export function holds(p: PassRule, passed: number, of: number): boolean {
  if (of <= 0) return false;
  if (p.kind === "every") return passed === of;
  if (p.kind === "of") return passed * p.of >= p.need * of;
  return passed / of >= p.rate;
}

interface Sample { pass: boolean | null; void?: string }
interface Row { id: string; samples: Sample[] }

/** The rows of a results.json, or why there are none. A row with no samples is one sample of its own `pass`. */
function readResults(dir: string): Row[] | string {
  const file = join(dir, "results.json");
  if (!existsSync(file)) return "the evaluation command wrote no results.json under {out}";
  let doc: unknown;
  try { doc = JSON.parse(readFileSync(file, "utf8")); } catch { return "results.json is not JSON"; }
  if (!isMap(doc) || !Array.isArray(doc.rows)) return "results.json holds no rows list";
  const rows: Row[] = [];
  for (const r of doc.rows) {
    if (!isMap(r) || typeof r.id !== "string") return "a row of results.json has no id";
    const rowVoid = typeof r.void === "string" ? r.void : undefined;
    const raw = Array.isArray(r.samples) ? r.samples : [{ pass: r.pass }];
    rows.push({ id: r.id, samples: raw.map((s) => {
      const v = isMap(s) && typeof s.void === "string" ? s.void : rowVoid;
      return { pass: isMap(s) && typeof s.pass === "boolean" ? s.pass : null, ...(v ? { void: v } : {}) };
    }) });
  }
  return rows;
}

const counted = (ss: Sample[]) => ss.filter((s) => !s.void);
const passedOf = (ss: Sample[]) => ({ passed: counted(ss).filter((s) => s.pass === true).length, of: counted(ss).length });
const safe = (id: string) => id.replace(/[^\w.-]+/g, "-");

export class EvalCaseRunner implements CaseRunner {
  readonly name = "eval";
  readonly modes = ["deterministic" as const, "agentic" as const];
  readonly sampled = true;

  async run(c: CaseDef, t: RunTarget, out: RunEvidence, ctx: RunContext): Promise<RunnerResult> {
    const block = c.run ?? {};
    if (!words(block.argv).length) return { verdict: "error", steps: [], summary: "the eval case names no run.argv" };
    const declared = declaredSamples(block, 3);
    if (declared === null) return { verdict: "error", steps: [], summary: "run.samples must be a whole number above zero" };
    const rule = passRule(block.pass);
    if (!rule) return { verdict: "error", steps: [], summary: `run.pass ${JSON.stringify(block.pass)} is not "<n> of <m>", "every item in every sample" or a rate from 0 to 1` };
    const caller = new Caller(c, t, out, ctx);
    if (caller.timeoutMs === null) return { verdict: "error", steps: [], summary: "run.timeout is not a duration such as 30s or 10m" };
    const n = ctx.samples ?? declared;
    const itemArgs = words(block.item);
    const steps: StepRecord[] = [];

    // One call, its results read from the folder its `{out}` names.
    const evaluate = async (id: string, extra: string[], sub: string, vars: Record<string, string> = {}) => {
      const dir = sub ? join(out.dir, sub) : out.dir;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const call = await caller.call(id, extra, { out: dir, samples: String(n), ...vars });
      steps.push(call.step);
      const err = callError(call);
      if (err) return { err: { ...err, steps } };
      const rows = readResults(dir);
      if (typeof rows === "string") {
        call.step.status = "failed";
        call.step.seen = rows;
        return { err: { verdict: "error" as const, failedStep: id, steps, summary: `${rows}${call.r.code ? `; the command exited ${call.r.code}` : ""}` } };
      }
      return { rows };
    };

    const main = await evaluate("run", [], "");
    if ("err" in main) return main.err!;
    if (!main.rows.length) return { verdict: "error", failedStep: "run", steps, summary: "results.json holds no rows, so no item was graded" };

    const pooled = new Map<string, { first: number; samples: Sample[]; alone: number }>();
    for (const r of main.rows) {
      const had = pooled.get(r.id);
      if (had) { had.samples.push(...r.samples); had.first += r.samples.length; } else pooled.set(r.id, { first: r.samples.length, samples: [...r.samples], alone: 0 });
    }
    // An item short of its pass, or with no sample that counts, runs alone: `samples` more times.
    for (const [id, p] of pooled) {
      const { passed, of } = passedOf(p.samples);
      if (holds(rule, passed, of)) continue;
      const canRescue = rule.kind !== "every" || of === 0;
      if (!itemArgs.length || !canRescue) continue;
      const again = await evaluate(`alone:${id}`, itemArgs, join("items", safe(id)), { item: id });
      if ("err" in again) return again.err!;
      const mine = again.rows.filter((r) => r.id === id).flatMap((r) => r.samples);
      p.samples.push(...mine);
      p.alone += mine.length;
    }

    const samples = [...pooled].map(([item, p]) => ({ item, ...passedOf(p.samples) }));
    for (const s of samples) {
      steps.push({ id: s.item, role: "expectation", status: holds(rule, s.passed, s.of) ? "ok" : "failed", expected: `passes ${passText(rule)} samples`, seen: `passed ${s.passed} of ${s.of}`, at: new Date().toISOString() });
    }
    const unread = samples.find((s) => s.of === 0);
    if (unread) {
      return { verdict: "error", void: "timeout", failedStep: unread.item, steps, samples, summary: `Every sample of ${unread.item} was void, so the run says nothing about it` };
    }

    // The broken version, which must fail.
    let teeth: { broken: "fails" | "passes"; rows: { id: string; passed: number; of: number }[] } | undefined;
    const teethArgs = words(block.teeth);
    if (ctx.teeth && teethArgs.length) {
      const b = await evaluate("teeth", teethArgs, "teeth");
      if ("err" in b) return { ...b.err!, summary: `The broken version: ${b.err!.summary}` };
      const rows = b.rows.map((r) => ({ id: r.id, ...passedOf(r.samples) }));
      const silent = rows.find((r) => r.of === 0);
      if (silent || !rows.length) return { verdict: "error", void: "timeout", failedStep: "teeth", steps, samples, summary: `The broken version gave no counted sample${silent ? ` for ${silent.id}` : ""}, so the run can't say it fails` };
      const passes = rows.every((r) => holds(rule, r.passed, r.of));
      teeth = { broken: passes ? "passes" : "fails", rows };
      const step = steps.find((s) => s.id === "teeth")!;
      step.seen = passes ? "the broken version passes too" : "the broken version fails";
    }

    out.write("report", "report.json", `${JSON.stringify({
      schema: EVAL_REPORT_SCHEMA, samples: n, pass: passText(rule),
      rows: [...pooled].map(([id, p]) => ({ id, ...passedOf(p.samples), first: p.first, alone: p.alone, pass: holds(rule, passedOf(p.samples).passed, passedOf(p.samples).of), samples: p.samples })),
      ...(teeth ? { teeth } : {}),
    }, null, 2)}\n`);

    const failed = samples.find((s) => !holds(rule, s.passed, s.of));
    const result: RunnerResult = failed
      ? { verdict: "fail", failedStep: failed.item, steps, samples, summary: `Fails at ${failed.item}: passed ${failed.passed} of ${failed.of} samples, short of ${passText(rule)}` }
      : { verdict: "pass", steps, samples, summary: `Passes: ${samples.map((s) => `${s.item} ${s.passed} of ${s.of}`).join(", ")}${teeth ? `; the broken version ${teeth.broken === "fails" ? "fails" : "passes too"}` : ""}` };
    return teeth ? { ...result, teeth: { broken: teeth.broken } } : result;
  }
}
