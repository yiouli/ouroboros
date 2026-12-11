/** Redaction for logs, job events and the audit log (design §13, T8). */

const PATTERNS: [RegExp, string | ((m: string, ...g: string[]) => string)][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED PRIVATE KEY]"],
  [/\bpxe_[A-Za-z0-9_-]{16,}/g, "[REDACTED]"],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, "[REDACTED]"],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, "[REDACTED]"],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, "[REDACTED]"],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "[REDACTED]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[REDACTED]"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]"],
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+):([^\s@/]+)@/gi, "$1:[REDACTED]@"],
  [
    /\b([A-Za-z0-9_.-]*(?:api[_-]?key|secret|token|passw(?:or)?d|pwd|private[_-]?key|access[_-]?key)[A-Za-z0-9_.-]*)(["']?\s*[:=]\s*["']?)([^\s"',;]{4,})/gi,
    (_m, k: string, sep: string) => `${k}${sep}[REDACTED]`,
  ],
];

/** Redacts known secret shapes, plus every exact value in `known` (resolved secrets). */
export function redact(text: string, known: Iterable<string> = []): string {
  let out = text;
  for (const v of known) if (v.length >= 4) out = out.split(v).join("[REDACTED]");
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep as never);
  return out;
}

/** Deep-redacts string leaves of a JSON value. Keys that name secrets have their values replaced. */
export function redactValue(v: unknown, known: Iterable<string> = []): unknown {
  const list = [...known];
  const walk = (x: unknown, key?: string): unknown => {
    if (typeof x === "string") return key && /token|secret|password|passwd|api[_-]?key/i.test(key) ? "[REDACTED]" : redact(x, list);
    if (Array.isArray(x)) return x.map((y) => walk(y));
    if (x && typeof x === "object") return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, walk(y, k)]));
    return x;
  };
  return walk(v);
}
