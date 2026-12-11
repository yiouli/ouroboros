/**
 * What the sampled runners share (catalog-reference.md, "run for eval, bench and profile"): one
 * call of the block's command on the target with `{out}`, `{samples}` and `{item}` filled, one log
 * of every call, the declared sample count, and the number a `bench` or `profile` run reads.
 */
import type { CaseDef } from "../case.js";
import { durationMs } from "../case.js";
import { jsonPath } from "../expect.js";
import type { ExecResult, RunContext, RunEvidence, RunTarget, StepRecord } from "../run.js";
import { DEFAULT_COMMAND_TIMEOUT } from "./command.js";
import { fill, show } from "./text.js";
import { join } from "node:path";

export const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
export const words = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

/** The block's declared sample count, its default when unset; null when it is not a whole number above zero. */
export function declaredSamples(block: Record<string, unknown>, fallback: number): number | null {
  if (block.samples === undefined) return fallback;
  return typeof block.samples === "number" && Number.isInteger(block.samples) && block.samples > 0 ? block.samples : null;
}

/** One call of the command: what it ended with, how long it took, and the step that records it. */
export interface Call { r: ExecResult; tookMs: number; step: StepRecord; argv: string[] }

/** Runs a sampled block's command, each call appended to one `log.txt`. */
export class Caller {
  private log = "";
  readonly timeoutMs: number | null;
  readonly cwd: string | undefined;

  constructor(private readonly c: CaseDef, private readonly t: RunTarget, private readonly out: RunEvidence, private readonly ctx: RunContext) {
    const block = c.run ?? {};
    this.timeoutMs = durationMs(block.timeout ?? DEFAULT_COMMAND_TIMEOUT);
    this.cwd = typeof block.cwd === "string" ? join(t.root, block.cwd) : undefined;
  }

  /** The block's `argv` with `extra` appended, every `{name}` filled from the run's values and `vars`. */
  async call(id: string, extra: string[], vars: Record<string, string>): Promise<Call> {
    const block = this.c.run ?? {};
    const all = { ...this.ctx.vars, ...vars };
    const argv = [...words(block.argv), ...extra].map((a) => fill(a, all));
    const env = isMap(block.env) ? Object.fromEntries(Object.entries(block.env).map(([k, v]) => [k, fill(String(v), all)])) : {};
    const allowed = Math.min(this.timeoutMs ?? Infinity, this.ctx.timeoutMs);
    const startedAt = new Date();
    const r = await this.t.exec(argv, { ...(this.cwd ? { cwd: this.cwd } : {}), env, timeoutMs: allowed, signal: this.ctx.signal, ...(typeof block.service === "string" ? { service: block.service } : {}) });
    const tookMs = Date.now() - startedAt.getTime();
    this.log += `$ ${argv.join(" ")}\n--- exit ${r.timedOut ? "(timed out)" : r.code} after ${show(tookMs)} ---\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}\n\n`;
    this.out.write("log", "log.txt", this.log);
    const step: StepRecord = { id, role: "action", status: "ok", at: startedAt.toISOString(), tookMs, allowedMs: allowed };
    if (r.notStarted) Object.assign(step, { status: "failed", seen: `did not start: ${r.notStarted}` });
    else if (r.timedOut) Object.assign(step, { status: "failed", seen: `still running after ${show(allowed)}` });
    return { r, tookMs, step, argv };
  }
}

/** The `error` of a call that didn't start or ran past its timeout, or null when it ran. */
export function callError(call: Call): { verdict: "error"; void?: "timeout"; failedStep: string; summary: string } | null {
  if (call.r.notStarted) return { verdict: "error", failedStep: call.step.id, summary: `${call.argv[0]} did not start: ${call.r.notStarted}` };
  if (call.r.timedOut) return { verdict: "error", void: "timeout", failedStep: call.step.id, summary: `Timed out at ${call.step.id}, so the run says nothing about the product` };
  return null;
}

/** How a `bench` or `profile` run reads its number: the call's time, a JSON path of its output, or one group of a pattern. */
export type Read = { wall_ms: true } | { stdout_json: string } | { stdout: string };

export function readRule(v: unknown): Read | string {
  if (v === undefined) return { wall_ms: true };
  if (!isMap(v)) return "run.read must be a map: wall_ms, stdout_json or stdout";
  if (v.wall_ms === true) return { wall_ms: true };
  if (typeof v.stdout_json === "string") return { stdout_json: v.stdout_json };
  if (typeof v.stdout === "string" && /^\/.*\/[a-z]*$/s.test(v.stdout)) return { stdout: v.stdout };
  return "run.read names wall_ms: true, stdout_json: <a JSON path>, or stdout: /a pattern with one group/";
}

export const readText = (r: Read) => ("wall_ms" in r ? "the call's time in ms" : "stdout_json" in r ? `stdout's ${r.stdout_json}` : `stdout's ${r.stdout}`);

/** The number one call gives, or why it gives none. */
export function readNumber(rule: Read, call: Call): number | string {
  if ("wall_ms" in rule) return call.tookMs;
  if ("stdout_json" in rule) {
    let doc: unknown;
    try { doc = JSON.parse(call.r.stdout); } catch { return "stdout is not JSON"; }
    const v = jsonPath(doc, rule.stdout_json);
    return typeof v === "number" && Number.isFinite(v) ? v : `${rule.stdout_json} is ${JSON.stringify(v)}, not a number`;
  }
  const m = /^\/(.*)\/([a-z]*)$/s.exec(rule.stdout)!;
  let re: RegExp;
  try { re = new RegExp(m[1]!, m[2]); } catch { return `${rule.stdout} is not a regular expression`; }
  const got = re.exec(call.r.stdout)?.[1];
  const n = got === undefined ? NaN : Number(got);
  return Number.isFinite(n) ? n : `stdout has no number for ${rule.stdout}`;
}

export const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};
