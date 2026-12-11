/**
 * The `file` driver (catalog-reference.md, "steps for timeline"), on files under the target's
 * root: as an action `write` writes `text` to a path and `remove` removes one; as an observation it
 * reads `path` and holds it to `exists` (default true), `contains`, a substring or `/regex/`, and
 * `json`, JSON paths to values. Its result is the file's JSON, or its text. A step that captures
 * `file` keeps a copy of the file it observed.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { deepEqual, jsonPath } from "../expect.js";
import type { Driver, Observation, RunContext, RunEvidence, RunTarget } from "../run.js";
import { matches } from "../case-runners/text.js";
import { callOf, captures, isMap, nowIso, tail } from "./shared.js";

/** A path of the call under the target's root; one that leaves it is refused. */
function under(t: RunTarget, path: unknown): string {
  if (typeof path !== "string" || !path) throw new Error("the file driver's call names no path");
  const full = resolve(t.root, path);
  const rel = relative(t.root, full);
  if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) throw new Error(`the file driver reads and writes only inside the target's root, and ${path} is not`);
  return full;
}

export class FileDriver implements Driver {
  readonly name = "file";
  readonly about = {
    act: "Changes a file under the target's root. Takes write (a path) with text, or remove (a path).",
    observe: "Reads a file under the target's root. Takes path, with exists (default true), contains (a substring or /regex/) and json (JSON paths to values).",
  };

  async act(call: unknown, t: RunTarget, _out: RunEvidence, ctx: RunContext): Promise<Observation> {
    const c = callOf(this.name, "action", call);
    if (c.write !== undefined) {
      const full = under(t, c.write);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, typeof c.text === "string" ? c.text : JSON.stringify(c.text ?? ""));
      return { ok: true, seen: `wrote ${String(c.write)}`, at: nowIso(ctx) };
    }
    if (c.remove !== undefined) {
      const full = under(t, c.remove);
      const had = existsSync(full);
      rmSync(full, { recursive: true, force: true });
      return { ok: true, seen: had ? `removed ${String(c.remove)}` : `${String(c.remove)} was already gone`, at: nowIso(ctx) };
    }
    throw new Error("the file driver's action is write, with text, or remove");
  }

  async observe(call: unknown, t: RunTarget, out: RunEvidence, ctx: RunContext): Promise<Observation> {
    const c = callOf(this.name, "observation", call);
    const full = under(t, c.path);
    const name = String(c.path);
    const want = c.exists !== false;
    if (!existsSync(full)) return { ok: !want, seen: `${name} is missing`, at: nowIso(ctx) };
    if (!want) return { ok: false, seen: `${name} exists`, at: nowIso(ctx) };
    let text = "";
    try { text = readFileSync(full, "utf8"); } catch (e) { return { ok: false, seen: `${name} can't be read: ${(e as Error).message}`, at: nowIso(ctx) }; }
    let doc: unknown;
    try { doc = JSON.parse(text); } catch { /* not JSON */ }
    let ok = true;
    const seen: string[] = [];
    if (c.contains !== undefined) { if (!matches(text, String(c.contains))) ok = false; seen.push(`${name} ${JSON.stringify(tail(text, 120))}`); }
    if (isMap(c.json)) {
      if (doc === undefined) { ok = false; seen.push(`${name} is not JSON`); }
      else for (const [p, v] of Object.entries(c.json)) { const got = jsonPath(doc, p); if (!deepEqual(got, v)) ok = false; seen.push(`${p} = ${JSON.stringify(got)}`); }
    }
    if (ok && captures(ctx, "file")) out.adopt("file", full, true);
    return { ok, seen: seen.length ? seen.join(", ") : `${name} exists`, at: nowIso(ctx), value: doc ?? text };
  }
}
