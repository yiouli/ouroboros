/**
 * The `timeline` runner (catalog-reference.md, "steps for timeline"): runs the case's steps in
 * order, each one call through a driver. A `do` step acts once. An `expect` step observes on the
 * run's clock, every second by default, until an observation holds or its `within` is up; a
 * `never` step observes for its whole `during`, and fails at the first observation that holds. So
 * no driver holds any timing, and a fake clock runs a minute's wait at once.
 *
 * The run fails at the first step that did not hold, and that step's `seen` is the last thing its
 * driver saw. A step that names no driver the registry holds, or whose driver stops with an error,
 * gives `error`. A step's `save` names values of its driver's result, by JSON path, for later
 * steps' calls as `{name}`. Every observation goes into `timeline.json`, with the case's settings,
 * which the timeline check holds to what the steps declared.
 */
import type { CaseDef, StepDef } from "../case.js";
import { durationMs } from "../case.js";
import { jsonPath } from "../expect.js";
import type { CaseRunner, Driver, EvidenceKind, Observation, RunContext, RunEvidence, RunnerResult, RunTarget, StepRecord } from "../run.js";
import { fillDeep, show } from "./text.js";

export const TIMELINE_SCHEMA = "ouroboros/timeline@1";
/** How often an `expect` or `never` step observes, on the run's clock. */
export const POLL_MS = 1000;
const KINDS = ["do", "expect", "never"] as const;
type Kind = (typeof KINDS)[number];
const ROLE = { do: "action", expect: "expectation", never: "never" } as const;

/** One observation in the timeline file: when the runner read it, on the run's clock, and what the driver saw. */
export interface TimelineObservation { at: string; ok: boolean; seen: string }
export interface TimelineStep { id: string; role: StepRecord["role"]; driver: string; call: unknown; startedAt: string; allowedMs?: number; observations: TimelineObservation[] }
export interface TimelineFile { schema: typeof TIMELINE_SCHEMA; case: string; settings: Record<string, string | number | boolean>; steps: TimelineStep[] }

const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** What is wrong with one step of a timeline, as `{ field, what }`; none for a good step. The catalog's check reads the same list. */
export function timelineStepProblems(step: unknown, i: number): { field: string; what: string }[] {
  const at = `steps[${i}]`;
  if (!isMap(step)) return [{ field: at, what: "a map with an id and one of do, expect and never" }];
  const out: { field: string; what: string }[] = [];
  if (typeof step.id !== "string" || !step.id) out.push({ field: `${at}.id`, what: "required" });
  const kinds = KINDS.filter((k) => step[k] !== undefined);
  if (kinds.length !== 1) { out.push({ field: at, what: "exactly one of do, expect and never" }); return out; }
  const kind = kinds[0]!;
  const call = step[kind];
  if (!isMap(call) || Object.keys(call).length !== 1) out.push({ field: `${at}.${kind}`, what: "one key, the driver's name, and the call under it" });
  if (kind === "expect" && durationMs(step.within) === null) out.push({ field: `${at}.within`, what: "required with expect: a duration such as 500ms, 30s or 5m" });
  if (kind === "never" && durationMs(step.during) === null) out.push({ field: `${at}.during`, what: "required with never: a duration such as 500ms, 30s or 5m" });
  if (step.save !== undefined && (!isMap(step.save) || Object.values(step.save).some((v) => typeof v !== "string"))) out.push({ field: `${at}.save`, what: "a map of names to JSON paths of the step's result" });
  if (step.capture !== undefined && (!Array.isArray(step.capture) || step.capture.some((v) => typeof v !== "string"))) out.push({ field: `${at}.capture`, what: "a list of evidence kinds" });
  return out;
}

/** The waits a timeline declares, every `within` and `during`, added up in milliseconds. */
export function declaredWaitMs(steps: unknown): number {
  if (!Array.isArray(steps)) return 0;
  return steps.reduce((sum: number, s) => sum + (isMap(s) ? (durationMs(s.within) ?? 0) + (durationMs(s.during) ?? 0) : 0), 0);
}

export class TimelineCaseRunner implements CaseRunner {
  readonly name = "timeline";
  readonly modes = ["deterministic" as const];

  constructor(readonly options: { pollMs?: number } = {}) {}

  async run(c: CaseDef, t: RunTarget, out: RunEvidence, ctx: RunContext): Promise<RunnerResult> {
    const defs = Array.isArray(c.steps) ? c.steps : [];
    if (!defs.length) return { verdict: "error", steps: [], summary: "the timeline case names no steps" };
    const problem = defs.flatMap((s, i) => timelineStepProblems(s, i))[0];
    if (problem) return { verdict: "error", steps: [], summary: `${problem.field}: ${problem.what}` };
    const steps: StepRecord[] = defs.map((s) => ({ id: s.id, role: ROLE[KINDS.find((k) => s[k] !== undefined)!], status: "skipped" }));
    const file: TimelineFile = { schema: TIMELINE_SCHEMA, case: c.id, settings: c.settings ?? {}, steps: [] };
    const used = new Set<Driver>();
    const iso = (ms: number) => new Date(ms).toISOString();
    try {
      for (const [i, def] of defs.entries()) {
        const kind = KINDS.find((k) => def[k] !== undefined)! as Kind;
        const [name, raw] = Object.entries(def[kind] as Record<string, unknown>)[0]!;
        const driver = ctx.drivers.get(name);
        const rec = steps[i]!;
        if (!driver) return { verdict: "error", failedStep: rec.id, steps, summary: `step ${rec.id} calls no ${name} driver: list its extension in verification.extensions` };
        used.add(driver);
        const call = fillDeep(raw, ctx.vars);
        const started = ctx.clock.now();
        const allowedMs = kind === "expect" ? durationMs(def.within)! : kind === "never" ? durationMs(def.during)! : undefined;
        const line: TimelineStep = { id: rec.id, role: rec.role, driver: name, call, startedAt: iso(started), ...(allowedMs !== undefined ? { allowedMs } : {}), observations: [] };
        file.steps.push(line);
        const sctx: RunContext = { ...ctx, step: { id: rec.id, since: started, capture: (def.capture ?? []) as EvidenceKind[] } };
        const look = async (): Promise<Observation> => {
          const o = kind === "do" ? await driver.act(call, t, out, sctx) : await driver.observe(call, t, out, sctx);
          line.observations.push({ at: iso(ctx.clock.now()), ok: o.ok, seen: o.seen });
          return o;
        };
        let last: Observation;
        let held: boolean;
        try {
          if (kind === "do") { last = await look(); held = last.ok; }
          else if (kind === "expect") {
            for (;;) {
              last = await look();
              const elapsed = ctx.clock.now() - started;
              held = last.ok && elapsed <= allowedMs!;
              if (held || elapsed >= allowedMs!) break;
              await ctx.clock.sleep(Math.min(this.options.pollMs ?? POLL_MS, allowedMs! - elapsed), ctx.signal);
            }
          } else {
            for (;;) {
              last = await look();
              const elapsed = ctx.clock.now() - started;
              held = !last.ok;
              if (!held || elapsed >= allowedMs!) break;
              await ctx.clock.sleep(Math.min(this.options.pollMs ?? POLL_MS, allowedMs! - elapsed), ctx.signal);
            }
          }
        } catch (e) {
          if (ctx.signal.aborted) throw e;
          Object.assign(rec, { status: "failed", seen: (e as Error).message, at: iso(started), tookMs: ctx.clock.now() - started });
          return { verdict: "error", failedStep: rec.id, steps, summary: `the ${name} driver stopped at step ${rec.id}: ${(e as Error).message}` };
        }
        const expected = kind === "never" ? `never ${name} ${JSON.stringify(call)} for ${show(allowedMs!)}` : `${name} ${JSON.stringify(call)}${kind === "expect" ? ` within ${show(allowedMs!)}` : ""}`;
        Object.assign(rec, { status: held! ? "ok" : "failed", expected, seen: last!.seen, at: iso(started), tookMs: ctx.clock.now() - started, ...(allowedMs !== undefined ? { allowedMs } : {}) });
        if (!held!) {
          const why = kind === "never" ? `saw ${last!.seen} after ${show(rec.tookMs!)}` : kind === "expect" ? `saw ${last!.seen} after ${show(rec.tookMs!)}` : `the action did not hold: ${last!.seen}`;
          return { verdict: "fail", failedStep: rec.id, steps, summary: `Fails at ${rec.id}: ${why}` };
        }
        if (isMap(def.save)) {
          for (const [k, path] of Object.entries(def.save as StepDef["save"] & object)) {
            const v = jsonPath(last!.value, path);
            if (v !== undefined) ctx.vars[k] = typeof v === "string" ? v : JSON.stringify(v);
          }
        }
      }
      const watched = steps.filter((s) => s.role !== "action");
      return { verdict: "pass", steps, summary: `Passes: ${watched.length ? watched.map((s) => `${s.id} ${s.role === "never" ? "never seen" : "held"} after ${show(s.tookMs ?? 0)}`).join(", ") : `${steps.length} action${steps.length === 1 ? "" : "s"} done`}` };
    } finally {
      out.write("timeline", "timeline.json", `${JSON.stringify(file, null, 2)}\n`);
      for (const d of used) await d.finish?.(out).catch(() => {});
    }
  }
}
