/**
 * The `log` driver (catalog-reference.md, "steps for timeline"): it only observes. It reads the
 * target's logs from the step's start to now, the `service`'s alone when the call names one, and
 * holds when a line holds `contains`, or matches `matches`, a regular expression. A step that
 * captures `log` keeps the window it read as `log-<step>.txt`.
 */
import type { Driver, Observation, RunContext, RunEvidence, RunTarget } from "../run.js";
import { callOf, captures, nowIso, stepFile, tail } from "./shared.js";

export class LogDriver implements Driver {
  readonly name = "log";
  readonly about = { observe: "Reads the target's logs since the step's first call. Takes contains (a substring) or matches (a regular expression), and service to read one service's log alone." };

  async act(_call: unknown, _t: RunTarget, _out: RunEvidence, _ctx: RunContext): Promise<Observation> {
    throw new Error("the log driver only observes: use it under expect or never");
  }

  async observe(call: unknown, t: RunTarget, out: RunEvidence, ctx: RunContext): Promise<Observation> {
    const c = callOf(this.name, "observation", call);
    if (typeof c.contains !== "string" && typeof c.matches !== "string") throw new Error("the log driver's call names contains or matches");
    let re: RegExp | undefined;
    if (typeof c.matches === "string") { try { re = new RegExp(c.matches); } catch (e) { throw new Error(`the log driver's matches is not a regular expression: ${(e as Error).message}`); } }
    const since = ctx.step?.since ?? ctx.clock.now();
    const logs = await t.logs(new Date(since), new Date(ctx.clock.now()));
    const service = typeof c.service === "string" ? c.service : undefined;
    if (service && !(service in logs)) {
      const has = Object.keys(logs).sort();
      return { ok: false, seen: `no log of ${service} since the step began; the target has ${has.length ? has.join(", ") : "no logs"}`, at: nowIso(ctx) };
    }
    const lines = (l: string) => l.split("\n").filter((x) => x.trim());
    const text = service ? lines(logs[service]!).join("\n") : Object.entries(logs).flatMap(([s, l]) => lines(l).map((x) => `${s}: ${x}`)).join("\n");
    if (captures(ctx, "log")) out.write("log", `log-${stepFile(ctx)}.txt`, text);
    const line = text.split("\n").find((l) => (re ? re.test(l) : l.includes(c.contains as string)));
    if (line !== undefined) return { ok: true, seen: line, at: nowIso(ctx), value: line };
    const last = text.trimEnd().split("\n").at(-1) ?? "";
    return { ok: false, seen: text.trim() ? `${service ? `${service}: ` : ""}${tail(last, 200)}` : `${service ?? "the target"} logged nothing since the step began`, at: nowIso(ctx) };
  }
}
