/**
 * Terminal-state checks (design §11.1 step 6): "the clip is not the proof". Each check is polled
 * until it holds or its `within` deadline passes, covering async work that finishes after the page.
 */
import type { Clock, ExpectCheck, VerifyTarget } from "./types.js";

export interface ExpectOutcome { ok: boolean; check: ExpectCheck; last: unknown; error?: string; tries: number }

export async function pollExpect(
  check: ExpectCheck, t: VerifyTarget, defaults: { service?: string; db?: string }, clock: Clock, signal: AbortSignal, intervalMs = 1_000,
): Promise<ExpectOutcome> {
  const deadline = clock.now() + check.withinMs;
  let last: unknown;
  let error: string | undefined;
  let tries = 0;
  for (;;) {
    tries++;
    try {
      error = undefined;
      last = await observe(check, t, defaults);
      if (holds(check, last)) return { ok: true, check, last, tries };
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    if (clock.now() >= deadline) return { ok: false, check, last, tries, ...(error ? { error } : {}) };
    await clock.sleep(Math.min(intervalMs, Math.max(1, deadline - clock.now())), signal);
  }
}

async function observe(c: ExpectCheck, t: VerifyTarget, d: { service?: string; db?: string }): Promise<unknown> {
  if (c.kind === "sql") {
    const service = c.service ?? d.service;
    const db = c.db ?? d.db;
    if (!service || !db) throw new Error("sql checks need a service and database (or verify.db_diff)");
    return t.sql(service, db, c.sql);
  }
  const url = `${t.urls[c.route]}${c.path}`;
  const res = await (t.fetch ?? fetch)(url);
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, value: c.jsonPath ? jsonPath(body, c.jsonPath) : body };
}

function holds(c: ExpectCheck, observed: unknown): boolean {
  if (c.kind === "sql") return deepEqual(normalizeRows(observed as string[][]), normalizeRows(c.equals as unknown[][]));
  const o = observed as { status: number; value: unknown };
  if (c.status !== undefined && o.status !== c.status) return false;
  if (c.status === undefined && (o.status < 200 || o.status >= 300)) return false;
  return c.equals === undefined || deepEqual(o.value, c.equals);
}

/** SQL comes back as strings; compare the spec's values as strings too. */
function normalizeRows(rows: unknown[][] | undefined): string[][] {
  return (rows ?? []).map((r) => (Array.isArray(r) ? r : [r]).map((v) => (v === null ? "" : String(v))));
}

/** `$.a.b[0].c` */
export function jsonPath(v: unknown, path: string): unknown {
  const parts = path.replace(/^\$\.?/, "").match(/[^.[\]]+|\[\d+\]/g) ?? [];
  let cur: unknown = v;
  for (const p of parts) {
    if (cur === null || cur === undefined) return undefined;
    const idx = /^\[(\d+)\]$/.exec(p);
    cur = idx ? (cur as unknown[])[Number(idx[1])] : (cur as Record<string, unknown>)[p];
  }
  return cur;
}

export function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(canon(a)) === JSON.stringify(canon(b));
}

function canon(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])]));
  return v;
}

export function describeFailure(o: ExpectOutcome): string {
  const what = o.check.kind === "sql" ? `sql "${o.check.sql}"` : `GET ${o.check.route}${o.check.path}${o.check.jsonPath ? ` ${o.check.jsonPath}` : ""}`;
  const want = o.check.kind === "sql" ? o.check.equals : o.check.equals ?? (o.check.status ? `status ${o.check.status}` : "2xx");
  return `${what} expected ${JSON.stringify(want)} within ${o.check.withinMs / 1000}s, last saw ${o.error ? `error: ${o.error}` : JSON.stringify(o.last)}`;
}
