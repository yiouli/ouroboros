/**
 * The `command` driver (catalog-reference.md, "steps for timeline"): as an action it runs `argv` on
 * the target, in its `service` on an environment target, with `env` added; as an observation it
 * runs `argv` and holds its exit, output and JSON output to `exit`, `stdout`, `stderr` and
 * `stdout_json`, as the `command` runner's `expect` does. Its result is `{ exit, stdout, stderr,
 * json }`, `json` set when the output is JSON, for a step's `save`. A step that captures `log`
 * keeps the command's output as `command-<step>.log`.
 */
import { join } from "node:path";
import { deepEqual, jsonPath } from "../expect.js";
import type { Driver, ExecResult, Observation, RunContext, RunEvidence, RunTarget } from "../run.js";
import { matches } from "../case-runners/text.js";
import { callOf, captures, isMap, nowIso, stepFile, tail } from "./shared.js";

/** How long one command of a step may run, within the run's own limit. */
const CALL_TIMEOUT_MS = 600_000;

const asList = (v: unknown): string[] => (v === undefined ? [] : Array.isArray(v) ? v.map(String) : [String(v)]);

export class CommandDriver implements Driver {
  readonly name = "command";
  readonly about = {
    act: "Runs a command on the target. Takes argv, a list of strings, with optional cwd, service and env. Holds when it exits 0.",
    observe: "Runs a command and holds its result to what the call names: exit (default 0), stdout and stderr (a substring or /regex/, or a list of them), stdout_json (JSON paths to values).",
  };

  private async exec(call: Record<string, unknown>, t: RunTarget, out: RunEvidence, ctx: RunContext): Promise<{ argv: string[]; r: ExecResult; json?: unknown }> {
    const argv = Array.isArray(call.argv) ? call.argv.map(String) : [];
    if (!argv.length) throw new Error("the command driver's call names no argv");
    const env = isMap(call.env) ? Object.fromEntries(Object.entries(call.env).map(([k, v]) => [k, String(v)])) : {};
    const r = await t.exec(argv, {
      env, timeoutMs: Math.min(CALL_TIMEOUT_MS, ctx.timeoutMs), signal: ctx.signal,
      ...(typeof call.cwd === "string" ? { cwd: join(t.root, call.cwd) } : {}), ...(typeof call.service === "string" ? { service: call.service } : {}),
    });
    if (r.notStarted) throw new Error(`${argv[0]} did not start: ${r.notStarted}`);
    if (captures(ctx, "log")) out.write("log", `command-${stepFile(ctx)}.log`, `$ ${argv.join(" ")}\n--- exit ${r.timedOut ? "(timed out)" : r.code} ---\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}\n`);
    let json: unknown;
    try { json = JSON.parse(r.stdout); } catch { /* not JSON */ }
    return { argv, r, ...(json !== undefined ? { json } : {}) };
  }

  private value(x: { r: ExecResult; json?: unknown }) {
    return { exit: x.r.code, stdout: x.r.stdout, stderr: x.r.stderr, ...(x.json !== undefined ? { json: x.json } : {}) };
  }

  async act(call: unknown, t: RunTarget, out: RunEvidence, ctx: RunContext): Promise<Observation> {
    const x = await this.exec(callOf(this.name, "action", call), t, out, ctx);
    const ok = x.r.code === 0 && !x.r.timedOut;
    return { ok, seen: `${x.r.timedOut ? "timed out" : `exit ${x.r.code}`}${x.r.stdout.trim() ? `, stdout ${JSON.stringify(tail(x.r.stdout, 120))}` : ""}${!ok && x.r.stderr.trim() ? `, stderr ${JSON.stringify(tail(x.r.stderr, 120))}` : ""}`, at: nowIso(ctx), value: this.value(x) };
  }

  async observe(call: unknown, t: RunTarget, out: RunEvidence, ctx: RunContext): Promise<Observation> {
    const c = callOf(this.name, "observation", call);
    const x = await this.exec(c, t, out, ctx);
    const exit = typeof c.exit === "number" ? c.exit : 0;
    const seen: string[] = [`exit ${x.r.code}`];
    let ok = !x.r.timedOut && x.r.code === exit;
    for (const [stream, text] of [["stdout", x.r.stdout], ["stderr", x.r.stderr]] as const) {
      for (const want of asList(c[stream])) {
        if (!matches(text, want)) ok = false;
        seen.push(`${stream} ${JSON.stringify(tail(text, 120))}`);
      }
    }
    if (isMap(c.stdout_json)) {
      if (x.json === undefined) { ok = false; seen.push("stdout is not JSON"); }
      else for (const [path, want] of Object.entries(c.stdout_json)) {
        const got = jsonPath(x.json, path);
        if (!deepEqual(got, want)) ok = false;
        seen.push(`${path} = ${JSON.stringify(got)}`);
      }
    }
    return { ok, seen: [...new Set(seen)].join(", "), at: nowIso(ctx), value: this.value(x) };
  }
}
