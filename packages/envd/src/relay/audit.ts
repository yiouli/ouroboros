/**
 * The account executor's own audit (design §8.6, ACX-6): one record per I5 call it serves, naming who acted (the
 * ID token's subject and the machine's relay key), the verb, the environment and the call, with its arguments
 * redacted and content dropped, written to the stack's CloudWatch Logs group in the customer's account. It
 * doesn't depend on the control plane's audit, which it can't see.
 */
import { redactValue } from "../protocol/redact.js";
import type { StreamContext } from "./session.js";

/** Where records go: the stack's log group. A fake in tests. */
export interface LogSink { put(events: { timestamp: number; message: string }[]): Promise<void> }

/** Argument keys that carry content, never kept: a build request's inline files, a pack, a file's bytes. */
const CONTENT = new Set(["request", "pack", "content", "files", "body", "stdin"]);

export interface AuditRecord {
  at: number; actor: string; actorKind: "member" | "ci"; machine: string; verb: string; env: string | null; project: string; call?: string; args: unknown;
}

/** One stream's record: content dropped, every string redacted of secret shapes and the project's secret values. */
export function auditRecord(ctx: StreamContext, at: number, known: Iterable<string> = []): AuditRecord {
  const drop = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(drop);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).filter(([k]) => !CONTENT.has(k)).map(([k, x]) => [k, drop(x)]));
    return v;
  };
  const a = (ctx.args ?? {}) as Record<string, unknown>;
  const call = typeof a.op === "string" ? a.op : typeof a.method === "string" ? a.method : undefined;
  return {
    at, actor: ctx.actor.sub, actorKind: ctx.actor.kind, machine: ctx.machine, verb: ctx.verb, env: ctx.env, project: ctx.project,
    ...(call ? { call } : {}), args: redactValue(drop(ctx.args ?? null), known),
  };
}

/** Batches records to the sink: at most every `flushMs`, and at stop. A failed write is reported and retried once. */
export class ExecutorAudit {
  private queue: { timestamp: number; message: string }[] = [];
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> = Promise.resolve();

  constructor(private readonly o: { sink: LogSink; now: () => number; flushMs?: number; known?: (project: string) => Promise<string[]>; onError?: (err: unknown) => void }) {}

  async record(ctx: StreamContext): Promise<void> {
    const known = (await this.o.known?.(ctx.project).catch(() => [])) ?? [];
    const r = auditRecord(ctx, this.o.now(), known);
    this.queue.push({ timestamp: r.at, message: JSON.stringify(r) });
    this.timer ??= setTimeout(() => void this.flush(), this.o.flushMs ?? 5_000);
    this.timer.unref?.();
  }

  flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const batch = this.queue.splice(0);
    if (!batch.length) return this.flushing;
    this.flushing = this.flushing.then(async () => {
      try {
        await this.o.sink.put(batch);
      } catch (err) {
        try { await this.o.sink.put(batch); } catch (again) { this.o.onError?.(again ?? err); }
      }
    });
    return this.flushing;
  }
}
