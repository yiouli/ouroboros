import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { parse, parseDocument } from "yaml";
import { normalize } from "./normalize.js";
import type { ComposeBuild, ComposeService, Finding, MergedService, XEnv } from "./types.js";

/** Filesystem access the loader needs. Injected so the package stays pure and tests use in-memory files. */
export interface SpecFs {
  /** File contents, or null when the file doesn't exist. */
  readFile(path: string): Promise<string | null>;
  /** Symlinks resolved. For a missing path, returns the path unchanged. */
  realpath(path: string): Promise<string>;
}

export interface SpecSource {
  /** The worktree (or repo) root, already resolved with realpath. */
  repoRoot: string;
  /** `projects.<p>.spec` from the operator config. Takes precedence over a spec in the repo. */
  externalSpec?: string;
}

export interface LoadedSpec {
  root: string;
  /** Absolute path of the file that holds `x-env`. */
  specPath: string;
  /** True when the spec came from the operator config rather than the repo. */
  external: boolean;
  /** The spec file as written, minus `include:`. Staged as `spec.compose.yaml` and passed with `-f`. */
  specCompose: string;
  /** Repo-relative compose files layered before the spec file: its `include:` entries, in order. */
  includeFiles: string[];
  /** Repo-relative extra compose files from `x-env.compose.files`, layered after the spec file. */
  extraFiles: string[];
  /** Every service across all compose files, merged. Relative paths in them resolve against `root`. */
  services: Record<string, MergedService>;
  /** Top-level `secrets:` and `configs:` file sources, absolute. */
  topLevelFiles: { path: string; source: string }[];
  /** Top-level named volumes, merged across files; a `driver_opts.device` resolves against `root`. */
  topLevelVolumes: Record<string, Record<string, unknown>>;
  /** Absolute lexical path → realpath, for every host path the policy lint inspects. */
  hostPaths: Record<string, string>;
  xenv: XEnv;
  /** Schema findings from normalization and loading. `check()` adds policy findings. */
  findings: Finding[];
  /** The repo has a `.env`; compose stops reading it once `--env-file` is passed, so the compiler passes it explicitly. */
  hasDotEnv: boolean;
  /** Set by `selectServices`: the services `pixie-env up --services` asked for, with what they depend on, sorted. */
  selected?: string[];
  /** sha256 over every loaded file's path and content. */
  contentDigest: string;
}

export class SpecError extends Error {
  constructor(readonly file: string, readonly path: string, message: string) {
    super(`${file}${path ? ` (${path})` : ""}: ${message}`);
    this.name = "SpecError";
  }
}

export const REPO_COMPOSE_FILES = ["compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"];

// Compose's merge tags. Parsed as plain values; the merged view is only used for lint and builds.
const COMPOSE_TAGS = ["!reset", "!override"].flatMap((tag) => [
  { tag, collection: "seq" as const, resolve: (v: unknown) => v },
  { tag, collection: "map" as const, resolve: (v: unknown) => v },
  { tag, resolve: (v: string) => v },
]);

export function parseYaml(text: string, file: string): unknown {
  try {
    return parse(text, { customTags: COMPOSE_TAGS, logLevel: "error" });
  } catch (e) {
    throw new SpecError(file, "", `invalid YAML: ${(e as Error).message}`);
  }
}

/**
 * Finds the spec (external, then `compose.env.yaml`, then a repo compose file with `x-env`), reads
 * every compose file it layers, and merges their services. Throws SpecError only when no spec can be
 * read at all; schema problems become findings.
 */
export async function loadSpec(src: SpecSource, fs: SpecFs): Promise<LoadedSpec> {
  const root = src.repoRoot;
  const candidates: { path: string; external: boolean }[] = [];
  if (src.externalSpec) candidates.push({ path: src.externalSpec, external: true });
  candidates.push({ path: join(root, "compose.env.yaml"), external: false });
  for (const f of REPO_COMPOSE_FILES) candidates.push({ path: join(root, f), external: false });

  let found: { path: string; external: boolean; text: string; doc: Record<string, unknown> } | undefined;
  for (const c of candidates) {
    const text = await fs.readFile(c.path);
    if (text === null) continue;
    const doc = asMap(parseYaml(text, c.path));
    // An external spec or compose.env.yaml must carry x-env; a plain repo compose file may not.
    if (doc["x-env"] === undefined) {
      if (c.external || c.path.endsWith("compose.env.yaml")) throw new SpecError(c.path, "x-env", "missing x-env block");
      continue;
    }
    found = { ...c, text, doc };
    break;
  }
  if (!found) throw new SpecError(root, "", "no environment spec found: add compose.env.yaml, an x-env key to compose.yaml, or projects.<p>.spec");

  const { xenv, findings } = normalize(found.doc["x-env"]);
  const files: Record<string, string> = { [found.path]: found.text };
  const services: Record<string, MergedService> = {};
  const topLevelFiles: LoadedSpec["topLevelFiles"] = [];
  const topLevelVolumes: LoadedSpec["topLevelVolumes"] = {};

  const includeFiles: string[] = [];
  const seen = new Set<string>([found.path]);
  // Included files are layered with -f (merge semantics) so the spec file can override their services.
  const visitIncludes = async (doc: Record<string, unknown>, file: string): Promise<void> => {
    for (const inc of includePaths(doc.include)) {
      const rel = toRepoRelative(root, inc);
      if (rel === null) {
        findings.push({ level: "error", rule: "spec.include_outside_repo", path: `${file}: include`, message: `${inc} is outside the repo; included files must live in the repo` });
        continue;
      }
      const abs = join(root, rel);
      if (seen.has(abs)) continue;
      seen.add(abs);
      const text = await fs.readFile(abs);
      if (text === null) {
        findings.push({ level: "error", rule: "spec.include_missing", path: `${file}: include`, message: `included file ${rel} not found` });
        continue;
      }
      files[abs] = text;
      const d = asMap(parseYaml(text, abs));
      await visitIncludes(d, abs);
      includeFiles.push(rel);
      mergeServices(services, d, root);
      collectTopLevel(d, root, topLevelFiles, topLevelVolumes);
    }
  };
  await visitIncludes(found.doc, found.path);
  mergeServices(services, found.doc, root);
  collectTopLevel(found.doc, root, topLevelFiles, topLevelVolumes);

  const extraFiles: string[] = [];
  for (const f of xenv.compose.files) {
    const rel = toRepoRelative(root, f);
    const text = rel === null ? null : await fs.readFile(join(root, rel));
    if (rel === null || text === null) {
      findings.push({ level: "error", rule: "spec.compose_file_missing", path: "x-env.compose.files", message: `${f} not found in the repo` });
      continue;
    }
    files[join(root, rel)] = text;
    extraFiles.push(rel);
    const d = asMap(parseYaml(text, f));
    mergeServices(services, d, root);
    collectTopLevel(d, root, topLevelFiles, topLevelVolumes);
  }

  await resolveExtends(services, root, fs, files, findings);

  const hostPaths: Record<string, string> = {};
  for (const p of hostPathCandidates(services, topLevelFiles, topLevelVolumes, root)) hostPaths[p] = await fs.realpath(p);

  const h = createHash("sha256");
  for (const k of Object.keys(files).sort()) h.update(`${k}\0${files[k]}\0`);

  return {
    root, specPath: found.path, external: found.external,
    specCompose: withoutInclude(found.text),
    includeFiles, extraFiles, services, topLevelFiles, topLevelVolumes, hostPaths, xenv, findings,
    hasDotEnv: (await fs.readFile(join(root, ".env"))) !== null,
    contentDigest: h.digest("hex"),
  };
}

/** Repo-relative POSIX path, or null if it escapes the repo. Relative inputs resolve against the root. */
export function toRepoRelative(root: string, p: string): string | null {
  const abs = isAbsolute(p) ? p : resolve(root, p);
  const rel = relative(root, abs).split("\\").join("/");
  if (rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel === "" ? "." : posix.normalize(rel);
}

/** The spec file without `include:`, keeping compose tags such as `!reset`. */
function withoutInclude(text: string): string {
  const doc = parseDocument(text, { customTags: COMPOSE_TAGS, logLevel: "error" });
  if (!doc.has("include")) return text;
  doc.delete("include");
  return doc.toString();
}

function asMap(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function includePaths(inc: unknown): string[] {
  if (!Array.isArray(inc)) return [];
  return inc.flatMap((e) => {
    if (typeof e === "string") return [e];
    const p = asMap(e).path;
    return typeof p === "string" ? [p] : Array.isArray(p) ? p.filter((x): x is string => typeof x === "string") : [];
  });
}

/** At most this many services in one `extends` chain; Compose refuses a cycle, and so does this. */
const MAX_EXTENDS = 10;

/**
 * Sets each service's `extended` (design §14.3): what its `extends` chain adds, read from the same file's services
 * or another file in the repo. A chain that leaves the repo, names a missing file or service, or loops is an error.
 */
async function resolveExtends(services: Record<string, MergedService>, root: string, fs: SpecFs, files: Record<string, string>, findings: Finding[]): Promise<void> {
  const docs = new Map<string, Record<string, unknown> | null>();
  const readDoc = async (abs: string) => {
    if (!docs.has(abs)) {
      const text = await fs.readFile(abs);
      if (text !== null) files[abs] = text;
      docs.set(abs, text === null ? null : asMap(parseYaml(text, abs)));
    }
    return docs.get(abs)!;
  };
  for (const s of Object.values(services)) {
    if (s.def.extends === undefined) continue;
    const fail = (message: string) => { findings.push({ level: "error", rule: "spec.extends", path: `services.${s.name}.extends`, message }); };
    let def: Record<string, unknown> = s.def as Record<string, unknown>;
    let dir = root;
    let fileDoc: Record<string, unknown> | null = null;
    let extended: unknown;
    for (let hop = 0; def.extends !== undefined; hop++) {
      if (hop >= MAX_EXTENDS) { fail(`the extends chain is longer than ${MAX_EXTENDS} services, or loops`); break; }
      const e = typeof def.extends === "string" ? { service: def.extends } : asMap(def.extends);
      if (typeof e.service !== "string") { fail("extends names no service"); break; }
      if (typeof e.file === "string") {
        const abs = resolveHostPath(dir, e.file);
        if (toRepoRelative(root, abs) === null || abs.startsWith("~")) { fail(`extends file ${e.file} is outside the repo; extended files must live in the repo`); break; }
        fileDoc = await readDoc(abs);
        if (!fileDoc) { fail(`extends file ${e.file} not found`); break; }
        dir = dirname(abs);
      }
      const base = fileDoc ? asMap(asMap(fileDoc.services)[e.service]) : asMap(services[e.service]?.def);
      if (!Object.keys(base).length) { fail(`extends names service ${e.service}, which isn't there`); break; }
      const { extends: _e, ...rest } = normalizeService(base) as Record<string, unknown>;
      extended = extended === undefined ? absolutePaths(rest, dir) : deepMerge(absolutePaths(rest, dir), extended);
      def = base;
    }
    if (extended !== undefined) s.extended = extended as ComposeService;
  }
}

/** A service definition with its host paths (bind sources, env files, build context) made absolute against `dir`. */
function absolutePaths(def: Record<string, unknown>, dir: string): Record<string, unknown> {
  const out = { ...def };
  const abs = (p: string) => resolveHostPath(dir, p);
  if (Array.isArray(out.volumes)) {
    out.volumes = out.volumes.map((v) => {
      const src = bindSource(v);
      if (src === null) return v;
      return typeof v === "string" ? `${abs(src)}${v.slice(src.length)}` : { ...asMap(v), source: abs(src) };
    });
  }
  if (out.env_file !== undefined) out.env_file = envFiles(out as ComposeService).map(abs);
  const b = out.build as ComposeBuild | undefined;
  if (b && typeof b.context === "string" && !/^[a-z]+:\/\//.test(b.context)) out.build = { ...b, context: abs(b.context) };
  return out;
}

function mergeServices(into: Record<string, MergedService>, doc: Record<string, unknown>, root: string): void {
  for (const [name, def] of Object.entries(asMap(doc.services))) {
    const d = normalizeService(asMap(def));
    const prev = into[name];
    into[name] = { name, baseDir: root, def: prev ? (deepMerge(prev.def, d) as ComposeService) : d };
  }
}

function normalizeService(d: Record<string, unknown>): ComposeService {
  const out = { ...d } as ComposeService;
  if (typeof out.build === "string") out.build = { context: out.build };
  if (Array.isArray(out.environment)) out.environment = listToMap(out.environment as string[]);
  if (Array.isArray(out.labels)) out.labels = listToMap(out.labels as string[]) as Record<string, string>;
  const b = out.build as ComposeBuild | undefined;
  if (b && Array.isArray(b.args)) out.build = { ...b, args: listToMap(b.args as string[]) };
  return out;
}

function listToMap(list: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const item of list) {
    const i = String(item).indexOf("=");
    if (i < 0) out[String(item)] = "";
    else out[String(item).slice(0, i)] = String(item).slice(i + 1);
  }
  return out;
}

/** Maps merge key by key; lists concatenate (deduplicated); scalars are replaced. */
/** A service as Compose will run it, for the policy lint: what `extends` brings in, with the service's own fields over it. */
export function withExtended(s: MergedService): ComposeService {
  return s.extended ? (deepMerge(s.extended, s.def) as ComposeService) : s.def;
}

function deepMerge(a: unknown, b: unknown): unknown {
  if (Array.isArray(a) && Array.isArray(b)) {
    const out = [...a];
    for (const x of b) if (!out.some((y) => JSON.stringify(y) === JSON.stringify(x))) out.push(x);
    return out;
  }
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const out: Record<string, unknown> = { ...(a as Record<string, unknown>) };
    for (const [k, v] of Object.entries(b as Record<string, unknown>)) out[k] = k in out ? deepMerge(out[k], v) : v;
    return out;
  }
  return b === undefined ? a : b;
}

function collectTopLevel(doc: Record<string, unknown>, root: string, out: LoadedSpec["topLevelFiles"], volumes: LoadedSpec["topLevelVolumes"]): void {
  for (const [name, v] of Object.entries(asMap(doc.volumes))) volumes[name] = deepMerge(volumes[name] ?? {}, asMap(v)) as Record<string, unknown>;
  for (const section of ["secrets", "configs"]) {
    for (const [name, v] of Object.entries(asMap(doc[section]))) {
      const file = asMap(v).file;
      if (typeof file === "string") out.push({ path: resolveHostPath(root, file), source: `${section}.${name}.file` });
    }
  }
}

/** Absolute host path for a compose path. `~` stays as written so the lint treats it as outside the repo. */
export function resolveHostPath(base: string, p: string): string {
  if (p.startsWith("~")) return p;
  return isAbsolute(p) ? p : resolve(base, p);
}

/** A short-syntax volume source is a host path when it starts with `.`, `/` or `~` (compose's rule). */
export function bindSource(v: unknown): string | null {
  if (typeof v === "string") {
    const src = v.split(":")[0] ?? "";
    return /^[./~]/.test(src) ? src : null;
  }
  const m = asMap(v);
  return m.type === "bind" && typeof m.source === "string" ? m.source : null;
}

/** The host path a named volume's `driver_opts` bind, as written, or null when it binds none. */
export function volumeDevice(v: Record<string, unknown>): string | null {
  const o = asMap(v.driver_opts);
  return typeof o.device === "string" ? o.device : null;
}

export function envFiles(def: ComposeService): string[] {
  const ef = def.env_file;
  if (ef === undefined) return [];
  const list = Array.isArray(ef) ? ef : [ef];
  return list.flatMap((e) => (typeof e === "string" ? [e] : typeof e?.path === "string" ? [e.path] : []));
}

function hostPathCandidates(services: Record<string, MergedService>, top: LoadedSpec["topLevelFiles"], volumes: LoadedSpec["topLevelVolumes"], root: string): string[] {
  const out = new Set<string>();
  for (const s of Object.values(services).map((m) => ({ ...m, def: withExtended(m) }))) {
    for (const v of s.def.volumes ?? []) {
      const src = bindSource(v);
      if (src && !src.startsWith("~")) out.add(resolveHostPath(s.baseDir, src));
    }
    for (const f of envFiles(s.def)) if (!f.startsWith("~")) out.add(resolveHostPath(s.baseDir, f));
    const ctx = (s.def.build as ComposeBuild | undefined)?.context;
    if (typeof ctx === "string" && !/^[a-z]+:\/\//.test(ctx) && !ctx.startsWith("~")) out.add(resolveHostPath(s.baseDir, ctx));
  }
  for (const t of top) if (!t.path.startsWith("~")) out.add(t.path);
  for (const v of Object.values(volumes)) {
    const device = volumeDevice(v);
    if (device && !device.startsWith("~")) out.add(resolveHostPath(root, device));
  }
  return [...out];
}
