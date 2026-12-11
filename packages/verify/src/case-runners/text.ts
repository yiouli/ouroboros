/** Small helpers the case runners share: tokens, text matches and durations as people read them. */

/** Fills `{name}` with a value the run knows, such as `{out}` or a value an earlier step saved; an unknown token stays. */
export function fill(text: string, vars: Record<string, string>): string {
  return text.replace(/\{([A-Za-z_][\w-]*)\}/g, (all, name: string) => (name in vars ? vars[name]! : all));
}

/** Fills every string inside a JSON value. */
export function fillDeep(v: unknown, vars: Record<string, string>): unknown {
  if (typeof v === "string") return fill(v, vars);
  if (Array.isArray(v)) return v.map((x) => fillDeep(x, vars));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fillDeep(x, vars)]));
  return v;
}

/** A substring, or `/a regular expression/` with optional flags. */
export function matches(text: string, want: string): boolean {
  const re = /^\/(.*)\/([a-z]*)$/s.exec(want);
  if (re) { try { return new RegExp(re[1]!, re[2]).test(text); } catch { return false; } }
  return text.includes(want);
}

/** A duration in milliseconds as a person reads it. */
export function show(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 120_000) return `${Math.round(ms / 100) / 10} s`;
  return `${Math.round(ms / 6000) / 10} min`;
}
