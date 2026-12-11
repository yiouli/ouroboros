import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { LoadedSpec } from "./load.js";
import { toRepoRelative } from "./load.js";
import { interpolate } from "./tokens.js";
import type { BuildInput, ComposeBuild, TreeReader } from "./types.js";

/** Services enabled for the given profiles: those with no `profiles:` key, or one that matches. */
export function activeServices(spec: LoadedSpec): string[] {
  const profiles = new Set(spec.xenv.compose.profiles);
  return Object.values(spec.services)
    .filter((s) => !s.def.profiles?.length || s.def.profiles.some((p) => profiles.has(p)))
    .map((s) => s.name)
    .sort();
}

/**
 * One BuildInput per active service with a `build:` section. Build args are interpolated with the
 * env's tokens first, so a URL change changes the digest and the image rebuilds instead of going stale.
 */
export function buildInputs(spec: LoadedSpec, vars: Record<string, string>): BuildInput[] {
  const out: BuildInput[] = [];
  for (const name of activeServices(spec)) {
    const svc = spec.services[name]!;
    const b = svc.def.build as ComposeBuild | undefined;
    if (!b) continue;
    const context = toRepoRelative(spec.root, b.context ?? ".") ?? (b.context ?? ".");
    const dockerfile = posix.normalize(posix.join(context, b.dockerfile ?? "Dockerfile"));
    const args: Record<string, string> = {};
    for (const [k, v] of Object.entries((b.args ?? {}) as Record<string, unknown>)) {
      args[k] = v === null || v === undefined ? "" : interpolate(String(v), vars);
    }
    const rule = spec.xenv.build[name];
    const paths = rule?.paths.length ? rule.paths : [context === "." ? "**" : `${context}/**`];
    const input: BuildInput = {
      service: name, context, dockerfile, args,
      pathspecs: [...paths.map((p) => `:(glob)${p}`), dockerfile],
    };
    if (b.target) input.target = b.target;
    if (rule?.shareWith) input.shareWith = rule.shareWith;
    const secrets = (b.secrets ?? []).map((x) => (typeof x === "string" ? { id: x, source: x } : { id: String((x as Record<string, unknown>).target ?? (x as Record<string, unknown>).source), source: String((x as Record<string, unknown>).source) }));
    if (secrets.length) input.secrets = secrets;
    const ssh = Object.keys(pairs(b.ssh, "="));
    if (ssh.length) input.ssh = ssh;
    const hosts = pairs(b.extra_hosts, /[=:]/);
    if (Object.keys(hosts).length) input.extraHosts = hosts;
    if (typeof b.network === "string") input.network = b.network;
    const named = pairs(b.additional_contexts, "=");
    if (Object.keys(named).length) {
      input.namedContexts = {};
      for (const [n, v] of Object.entries(named)) {
        // Only a path is the repo's own content; an image or URL context is kept as written, for the builder to refuse.
        const rel = /^[a-z][a-z0-9+.-]*:\/\//i.test(v) ? null : toRepoRelative(spec.root, v);
        input.namedContexts[n] = rel ?? v;
        if (rel !== null) input.pathspecs.push(`:(glob)${rel === "." ? "**" : `${rel}/**`}`);
      }
    }
    out.push(input);
  }
  return out;
}

/** Digest of a service's own tree entries, Dockerfile, resolved build args and target. */
export async function buildDigest(input: BuildInput, tree: TreeReader, treeId: string): Promise<string> {
  const entries = await tree.entries(treeId, input.pathspecs);
  const h = createHash("sha256").update("pixie-build-v1\n");
  const seen = new Set<string>();
  for (const e of [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    if (seen.has(e.path)) continue;
    seen.add(e.path);
    h.update(`${e.mode} ${e.oid} ${e.path}\n`);
  }
  h.update(`dockerfile ${input.dockerfile}\ntarget ${input.target ?? ""}\n`);
  for (const k of Object.keys(input.args).sort()) h.update(`arg ${k}=${input.args[k]}\n`);
  // Only when set, so a service without them keeps its digest.
  for (const n of Object.keys(input.namedContexts ?? {}).sort()) h.update(`context ${n}=${input.namedContexts![n]}\n`);
  for (const k of Object.keys(input.extraHosts ?? {}).sort()) h.update(`host ${k}=${input.extraHosts![k]}\n`);
  if (input.network) h.update(`network ${input.network}\n`);
  return h.digest("hex").slice(0, 16);
}

/** Digest per service. A `share_with` service takes its source's digest. */
export async function computeDigests(builds: BuildInput[], tree: TreeReader, treeId: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const b of builds) if (!b.shareWith) out[b.service] = await buildDigest(b, tree, treeId);
  for (const b of builds) if (b.shareWith) out[b.service] = out[b.shareWith] ?? "unbuilt";
  return out;
}

export function imageRef(project: string, service: string, digest: string, prefix = "pixie/"): string {
  return `${prefix}${project}-${service}:${digest}`;
}

/** A Compose list of `k<sep>v` strings, or a map, as a map. A list entry without a separator maps to "". */
function pairs(v: unknown, sep: string | RegExp): Record<string, string> {
  const out: Record<string, string> = {};
  if (Array.isArray(v)) {
    for (const e of v.map(String)) {
      const m = typeof sep === "string" ? e.indexOf(sep) : e.search(sep);
      if (m < 0) out[e] = "";
      else out[e.slice(0, m)] = e.slice(m + 1);
    }
  } else if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = x === null || x === undefined ? "" : String(x);
  }
  return out;
}
