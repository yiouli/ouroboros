/** A URL-only target for CI (design §5.11): no envd, just the env's URLs and optional hooks. */
import type { EnvFingerprint, VerifyTarget } from "./types.js";

export function urlTarget(opts: { envId: string; urls: Record<string, string>; root?: string; fingerprint?: Partial<EnvFingerprint> } & Partial<VerifyTarget>): VerifyTarget {
  const unsupported = (what: string) => async () => {
    throw new Error(`${what} is not available on a URL-only target`);
  };
  return {
    envId: opts.envId,
    urls: opts.urls,
    ...(opts.root ? { root: opts.root } : {}),
    fingerprint: async () => ({ headSha: "", treeId: "", dirty: false, specDigest: "", images: {}, data: {}, ...opts.fingerprint }),
    sql: opts.sql ?? unsupported("sql"),
    exec: opts.exec ?? unsupported("exec"),
    logs: opts.logs ?? (async () => ({})),
    resetData: opts.resetData ?? unsupported("resetData"),
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(opts.runIsolated ? { runIsolated: opts.runIsolated } : {}),
  };
}
