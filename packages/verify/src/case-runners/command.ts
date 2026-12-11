/**
 * The `command` runner: runs the block's `argv` on the target and checks what it ends with, its
 * exit code, its output, values of its JSON output and files it leaves (catalog-reference.md,
 * "run for command"). Running the command is the run's action; each `expect` entry is an
 * expectation of its own, so a run that fails names the one that didn't hold.
 */
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { CaseDef } from "../case.js";
import { durationMs } from "../case.js";
import { deepEqual, jsonPath } from "../expect.js";
import type { CaseRunner, RunContext, RunEvidence, RunnerResult, RunTarget, StepRecord } from "../run.js";
import { fill, matches, show } from "./text.js";

export const DEFAULT_COMMAND_TIMEOUT = "10m";

const asList = (v: unknown): string[] => (v === undefined ? [] : Array.isArray(v) ? v.map(String) : [String(v)]);
const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export class CommandCaseRunner implements CaseRunner {
  readonly name = "command";
  readonly modes = ["deterministic" as const];

  async run(c: CaseDef, t: RunTarget, out: RunEvidence, ctx: RunContext): Promise<RunnerResult> {
    const block = c.run ?? {};
    const argv = Array.isArray(block.argv) ? block.argv.map((a) => fill(String(a), ctx.vars)) : [];
    if (!argv.length) return { verdict: "error", steps: [], summary: "the command case names no run.argv" };
    const timeoutMs = durationMs(block.timeout ?? DEFAULT_COMMAND_TIMEOUT);
    if (timeoutMs === null) return { verdict: "error", steps: [], summary: `run.timeout is not a duration such as 30s or 10m` };
    const cwd = typeof block.cwd === "string" ? join(t.root, block.cwd) : undefined;
    const env = isMap(block.env) ? Object.fromEntries(Object.entries(block.env).map(([k, v]) => [k, fill(String(v), ctx.vars)])) : {};
    const startedAt = new Date();
    const r = await t.exec(argv, { ...(cwd ? { cwd } : {}), env, timeoutMs: Math.min(timeoutMs, ctx.timeoutMs), signal: ctx.signal, ...(typeof block.service === "string" ? { service: block.service } : {}) });
    const tookMs = Date.now() - startedAt.getTime();
    out.write("log", "log.txt", `$ ${argv.join(" ")}\n--- exit ${r.timedOut ? "(timed out)" : r.code} ---\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}\n`);
    const ran: StepRecord = { id: "run", role: "action", status: "ok", at: startedAt.toISOString(), tookMs, allowedMs: Math.min(timeoutMs, ctx.timeoutMs) };
    if (r.notStarted) return { verdict: "error", failedStep: "run", steps: [{ ...ran, status: "failed", seen: `did not start: ${r.notStarted}` }], summary: `${argv[0]} did not start: ${r.notStarted}` };
    if (r.timedOut) {
      const allowed = Math.min(timeoutMs, ctx.timeoutMs);
      return { verdict: "error", void: "timeout", failedStep: "run", steps: [{ ...ran, status: "failed", seen: `still running after ${show(allowed)}` }], summary: `Timed out after ${show(allowed)}, so the run says nothing about the product` };
    }

    const expect = isMap(block.expect) ? block.expect : {};
    const steps: StepRecord[] = [ran];
    const at = new Date().toISOString();
    const check = (id: string, expected: string, seen: string, ok: boolean) => steps.push({ id, role: "expectation", status: ok ? "ok" : "failed", expected, seen, at });

    const exit = typeof expect.exit === "number" ? expect.exit : 0;
    check("exit", `exit ${exit}`, `exit ${r.code}`, r.code === exit);
    for (const [stream, text] of [["stdout", r.stdout], ["stderr", r.stderr]] as const) {
      for (const want of asList(expect[stream])) check(stream, `${stream} ${want.startsWith("/") ? "matches" : "holds"} ${want}`, `${stream} ${JSON.stringify(tail(text))}`, matches(text, want));
    }
    if (isMap(expect.stdout_json)) {
      let doc: unknown;
      let parsed = true;
      try { doc = JSON.parse(r.stdout); } catch { parsed = false; }
      for (const [path, want] of Object.entries(expect.stdout_json)) {
        const got = parsed ? jsonPath(doc, path) : undefined;
        check("stdout_json", `${path} = ${JSON.stringify(want)}`, parsed ? `${path} = ${JSON.stringify(got)}` : "stdout is not JSON", parsed && deepEqual(got, want));
      }
    }
    if (isMap(expect.file)) {
      for (const [path, want] of Object.entries(expect.file)) {
        const full = isAbsolute(path) ? path : join(cwd ?? t.root, path);
        let text: string | undefined;
        try { text = readFileSync(full, "utf8"); } catch { /* missing */ }
        check("file", `${path} holds ${String(want)}`, text === undefined ? `${path} is missing` : `${path} ${JSON.stringify(tail(text))}`, text !== undefined && matches(text, String(want)));
      }
    }
    const failed = steps.find((s) => s.status === "failed");
    if (!failed) return { verdict: "pass", steps, summary: `Passes: ${steps.filter((s) => s.role === "expectation").map((s) => s.expected).join(", ")}` };
    return { verdict: "fail", failedStep: failed.id, steps, summary: `Fails at ${failed.id}: expected ${failed.expected}, saw ${failed.seen}` };
  }
}

/** The end of a long output, which is where a command says what it ended on. */
function tail(text: string, max = 300): string {
  const t = text.trimEnd();
  return t.length > max ? `...${t.slice(-max)}` : t;
}
