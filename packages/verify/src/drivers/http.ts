/**
 * The `http` driver (catalog-reference.md, "steps for timeline"): as an action it sends `method`
 * (default `POST` with a body, else `GET`) to `path` on the target's `route`, with `headers` and a
 * JSON `body`, and holds when the answer is below 400, or one of `status` when the call names it; as
 * an observation it sends `method` (default `GET`) and holds the answer to `status` (default any
 * 2xx) and `json`, JSON paths to values, as the `http` runner's `expect` does. Its result is the
 * answer's body, for a step's `save`. A step that captures `exchange` adds each request and answer to
 * `exchange.json`, under the step's id.
 */
import { jsonPath } from "../expect.js";
import type { Driver, Observation, RunContext, RunEvidence, RunTarget } from "../run.js";
import { valueHolds } from "../case-runners/http.js";
import { callOf, captures, isMap, nowIso } from "./shared.js";

interface Exchange { id: string; at: string; request: { method: string; url: string; body?: unknown }; response?: { status: number; body: unknown }; error?: string }

export class HttpDriver implements Driver {
  readonly name = "http";
  readonly about = {
    act: "Sends a request to the target. Takes route, method (POST with a body, else GET), path, headers and body. Holds when the answer is below 400, or is the status the call names.",
    observe: "Sends a request and holds the answer to what the call names: route, path, method (default GET), status (default any 2xx) and json (JSON paths to values).",
  };
  /** Each run's exchanges so far, kept by its evidence folder. */
  private readonly exchanges = new WeakMap<RunEvidence, Exchange[]>();

  private async send(c: Record<string, unknown>, how: "action" | "observation", t: RunTarget, out: RunEvidence, ctx: RunContext): Promise<{ status: number; body: unknown }> {
    const route = String(c.route ?? Object.keys(t.urls)[0] ?? "");
    const base = t.urls[route];
    if (!base) throw new Error(`the http driver's call names the route "${route}", which the target ${t.name} has no address for`);
    const method = typeof c.method === "string" ? c.method.toUpperCase() : how === "action" && c.body !== undefined ? "POST" : "GET";
    const url = `${base.replace(/\/$/, "")}${String(c.path ?? "")}`;
    const headers = { ...(c.body !== undefined ? { "content-type": "application/json" } : {}), ...(isMap(c.headers) ? (c.headers as Record<string, string>) : {}) };
    const ex: Exchange = { id: ctx.step?.id ?? "", at: nowIso(ctx), request: { method, url, ...(c.body !== undefined ? { body: c.body } : {}) } };
    try {
      const res = await fetch(url, { method, headers, ...(c.body !== undefined ? { body: JSON.stringify(c.body) } : {}), signal: ctx.signal });
      const text = await res.text();
      let body: unknown = text;
      try { body = JSON.parse(text); } catch { /* not JSON */ }
      ex.response = { status: res.status, body };
      return ex.response;
    } catch (e) {
      ex.error = (e as Error).message;
      throw new Error(`no answer from ${method} ${url}: ${ex.error}`);
    } finally {
      if (captures(ctx, "exchange")) {
        const all = this.exchanges.get(out) ?? [];
        all.push(ex);
        this.exchanges.set(out, all);
        out.write("exchange", "exchange.json", `${JSON.stringify(all, null, 2)}\n`);
      }
    }
  }

  async act(call: unknown, t: RunTarget, out: RunEvidence, ctx: RunContext): Promise<Observation> {
    const c = callOf(this.name, "action", call);
    const r = await this.send(c, "action", t, out, ctx);
    const statuses = c.status === undefined ? null : (Array.isArray(c.status) ? c.status : [c.status]).map(Number);
    return { ok: statuses ? statuses.includes(r.status) : r.status < 400, seen: `status ${r.status}`, at: nowIso(ctx), value: r.body };
  }

  async observe(call: unknown, t: RunTarget, out: RunEvidence, ctx: RunContext): Promise<Observation> {
    const c = callOf(this.name, "observation", call);
    // A refused connection is an answer not yet given: the step polls on until its window ends.
    let r: { status: number; body: unknown };
    try { r = await this.send(c, "observation", t, out, ctx); } catch (e) {
      if (/has no address/.test((e as Error).message) || ctx.signal.aborted) throw e;
      return { ok: false, seen: (e as Error).message, at: nowIso(ctx) };
    }
    const statuses = c.status === undefined ? null : (Array.isArray(c.status) ? c.status : [c.status]).map(Number);
    const json = isMap(c.json) ? c.json : {};
    const values = Object.entries(json).map(([p, want]) => ({ p, got: jsonPath(r.body, p), ok: valueHolds(jsonPath(r.body, p), want) }));
    const ok = (statuses ? statuses.includes(r.status) : r.status >= 200 && r.status < 300) && values.every((v) => v.ok);
    return { ok, seen: [`status ${r.status}`, ...values.map((v) => `${v.p} = ${JSON.stringify(v.got)}`)].join(", "), at: nowIso(ctx), value: r.body };
  }
}
