/**
 * Acceptance check 8's "every tool result has the same JSON keys as self-hosted" (design §16). A result's keys are
 * its key paths two levels deep: `phase`, `deadlines.idle`, `services[].name`. A map keyed by data, such as `urls` by
 * route or `build.services` by service, counts as one key with `*` for its entries. tool-keys.json pins the
 * self-hosted keys of each tool's result on a ready environment (`keys`), which env-cloud's tool-shapes spec checks
 * against envd's local role, and the keys the result type may add in other states (`optional`), such as `build` once
 * an image is built or `verified` once a run passed. Check 8 holds each live hosted result to them.
 */
import { fileURLToPath } from "node:url";

export const TOOL_KEYS_FILE = fileURLToPath(new URL("./tool-keys.json", import.meta.url));

export type ToolKeys = Record<string, { keys: string[]; optional: string[] }>;

/** Maps keyed by data: their entries are one `*`. */
const MAPS = new Set(["urls", "build.services", "statuses", "secrets"]);

/** Tools whose result is itself a map keyed by data: env_reset_data's, by data service (DataState each). */
export const ROOT_MAPS = new Set(["env.resetData"]);

/** A value's key paths, two levels deep; an array's are its elements', merged. A root map's entries are one `*`. */
export function topKeys(v: unknown, o: { rootMap?: boolean } = {}): string[] {
  if (o.rootMap && v && typeof v === "object" && !Array.isArray(v)) {
    const merged = Object.assign({}, ...Object.values(v as Record<string, unknown>).filter((x) => x && typeof x === "object"));
    return Object.keys(v as object).length ? ["*", ...topKeys(merged).map((k) => `*.${k}`)].filter((k) => k.split(".").length <= 2).sort() : [];
  }
  const out = new Set<string>();
  const walk = (x: unknown, prefix: string, depth: number) => {
    if (Array.isArray(x)) { for (const e of x) walk(e, prefix ? `${prefix}[]` : "", depth); return; }
    if (!x || typeof x !== "object") return;
    const base = prefix.replace(/\[\]/g, "");
    if (MAPS.has(base)) { out.add(`${prefix}.*`); return; }
    for (const [k, val] of Object.entries(x)) {
      const p = prefix ? `${prefix}.${k}` : k;
      out.add(p);
      if (depth < 1) walk(val, p, depth + 1);
    }
  };
  walk(v, "", 0);
  return [...out].sort();
}

/** The whole key shape, every level: what the unit spec compares between the two modes on one state. */
export function keyShape(v: unknown): unknown {
  if (Array.isArray(v)) {
    const merged: Record<string, unknown> = {};
    let leaf: string | undefined;
    for (const e of v) {
      const s = keyShape(e);
      if (s && typeof s === "object") Object.assign(merged, s);
      else leaf = s as string;
    }
    return [Object.keys(merged).length ? merged : (leaf ?? "empty")];
  }
  if (v === null) return "null";
  if (typeof v !== "object") return typeof v;
  return Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, keyShape(x)]));
}

/**
 * Where a live hosted result's keys depart from the self-hosted ones: keys it lacks, and keys it has that the pinned
 * result neither has nor may have. Empty when they agree.
 */
export function keyDrift(tool: string, result: unknown, pinned: ToolKeys): { missing: string[]; extra: string[] } {
  const p = pinned[tool];
  if (!p) return { missing: [`(no pinned keys for ${tool})`], extra: [] };
  const got = new Set(topKeys(result, { rootMap: ROOT_MAPS.has(tool) }));
  const allowed = new Set([...p.keys, ...p.optional]);
  // An optional key allows what is under it, except a root map's `*`, whose entries' keys are pinned one by one.
  const optionalRoot = (k: string) => p.optional.some((o) => k === o || (o !== "*" && (k.startsWith(`${o}.`) || k.startsWith(`${o}[]`))));
  return {
    missing: p.keys.filter((k) => !got.has(k) && !optionalRoot(k)),
    extra: [...got].filter((k) => !allowed.has(k) && !optionalRoot(k)),
  };
}
