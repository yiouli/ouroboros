/**
 * The `http` runner: sends the block's requests in order against the target's routes, each one an
 * expectation on its status and JSON values, saving values later requests use
 * (catalog-reference.md, "run for http"). A request that gets no response at all is an `error`: it
 * says nothing about what the product answers.
 */
import type { CaseDef } from "../case.js";
import { durationMs } from "../case.js";
import { deepEqual, jsonPath } from "../expect.js";
import type { CaseRunner, RunContext, RunEvidence, RunnerResult, RunTarget, StepRecord } from "../run.js";
import { fill, fillDeep, matches } from "./text.js";

const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

interface Exchange { id: string; request: { method: string; url: string; body?: unknown }; response?: { status: number; body: unknown }; error?: string }

/** Whether one JSON path's value holds: equal to it, or within `{ gt, lt, matches }`. */
export function valueHolds(got: unknown, want: unknown): boolean {
  if (isMap(want) && ["gt", "lt", "matches"].some((k) => k in want) && Object.keys(want).every((k) => ["gt", "lt", "matches"].includes(k))) {
    if ("gt" in want && !(typeof got === "number" && got > Number(want.gt))) return false;
    if ("lt" in want && !(typeof got === "number" && got < Number(want.lt))) return false;
    if ("matches" in want && !(typeof got === "string" && matches(got, String(want.matches)))) return false;
    return true;
  }
  return deepEqual(got, want);
}

export class HttpCaseRunner implements CaseRunner {
  readonly name = "http";
  readonly modes = ["deterministic" as const];

  async run(c: CaseDef, t: RunTarget, out: RunEvidence, ctx: RunContext): Promise<RunnerResult> {
    const requests = Array.isArray(c.run?.requests) ? (c.run!.requests as unknown[]).filter(isMap) : [];
    if (!requests.length) return { verdict: "error", steps: [], summary: "the http case names no run.requests" };
    const exchanges: Exchange[] = [];
    const steps: StepRecord[] = requests.map((q, i) => ({ id: typeof q.id === "string" ? q.id : `request-${i + 1}`, role: "expectation", status: "skipped" }));
    const save = () => out.write("exchange", "exchange.json", `${JSON.stringify(exchanges, null, 2)}\n`);
    try {
      for (const [i, q] of requests.entries()) {
        const step = steps[i]!;
        const route = String(q.route ?? "");
        const base = t.urls[route];
        if (!base) return { verdict: "error", failedStep: step.id, steps, summary: `request ${step.id} names the route "${route}", which the target ${t.name} has no address for` };
        const method = typeof q.method === "string" ? q.method.toUpperCase() : "GET";
        const url = `${base.replace(/\/$/, "")}${fill(String(q.path ?? ""), ctx.vars)}`;
        const body = q.body === undefined ? undefined : fillDeep(q.body, ctx.vars);
        const headers = { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(isMap(q.headers) ? (fillDeep(q.headers, ctx.vars) as Record<string, string>) : {}) };
        const expect = isMap(q.expect) ? q.expect : {};
        const statuses = expect.status === undefined ? null : (Array.isArray(expect.status) ? expect.status : [expect.status]).map(Number);
        const json = isMap(expect.json) ? expect.json : {};
        const withinMs = expect.within === undefined ? 0 : durationMs(expect.within);
        if (withinMs === null) return { verdict: "error", failedStep: step.id, steps, summary: `request ${step.id}: expect.within is not a duration such as 5s` };
        const expected = [statuses ? `status ${statuses.join(" or ")}` : "a 2xx status", ...Object.entries(json).map(([p, v]) => `${p} ${isMap(v) ? JSON.stringify(v) : `= ${JSON.stringify(v)}`}`)].join(", ");
        const started = ctx.clock.now();
        const deadline = started + withinMs;
        let ex: Exchange;
        let ok = false;
        let seen = "";
        let parsed: unknown;
        for (;;) {
          ex = { id: step.id, request: { method, url, ...(body !== undefined ? { body } : {}) } };
          try {
            const res = await fetch(url, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: ctx.signal });
            const text = await res.text();
            parsed = text;
            try { parsed = JSON.parse(text); } catch { /* not JSON */ }
            ex.response = { status: res.status, body: parsed };
            const statusOk = statuses ? statuses.includes(res.status) : res.status >= 200 && res.status < 300;
            const values = Object.entries(json).map(([p, v]) => ({ p, got: jsonPath(parsed, p), ok: valueHolds(jsonPath(parsed, p), v) }));
            ok = statusOk && values.every((v) => v.ok);
            seen = [`status ${res.status}`, ...values.map((v) => `${v.p} = ${JSON.stringify(v.got)}`)].join(", ");
          } catch (e) {
            if (ctx.signal.aborted) { exchanges.push(ex); return { verdict: "error", void: "timeout", failedStep: step.id, steps: mark(steps, i, "failed", expected, "no response before the run's timeout"), summary: `Timed out at ${step.id}, so the run says nothing about the product` }; }
            ex.error = (e as Error).message;
            seen = `no response: ${(e as Error).message}`;
          }
          if (ok || ctx.clock.now() >= deadline) break;
          await ctx.clock.sleep(Math.min(1000, Math.max(1, deadline - ctx.clock.now())), ctx.signal);
        }
        exchanges.push(ex);
        Object.assign(step, { status: ok ? "ok" : "failed", expected, seen, at: new Date().toISOString(), tookMs: ctx.clock.now() - started, ...(withinMs ? { allowedMs: withinMs } : {}) });
        if (!ok && !ex.response) return { verdict: "error", failedStep: step.id, steps, summary: `request ${step.id} got no response from ${route}: ${ex.error}` };
        if (!ok) return { verdict: "fail", failedStep: step.id, steps, summary: `Fails at ${step.id}: expected ${expected}, saw ${seen}` };
        if (isMap(q.save)) for (const [name, path] of Object.entries(q.save)) { const v = jsonPath(parsed, String(path)); if (v !== undefined) ctx.vars[name] = typeof v === "string" ? v : JSON.stringify(v); }
      }
      return { verdict: "pass", steps, summary: `Passes: ${steps.map((s) => `${s.id} ${s.seen}`).join("; ")}` };
    } finally {
      save();
    }
  }
}

function mark(steps: StepRecord[], i: number, status: StepRecord["status"], expected: string, seen: string): StepRecord[] {
  Object.assign(steps[i]!, { status, expected, seen, at: new Date().toISOString() });
  return steps;
}
