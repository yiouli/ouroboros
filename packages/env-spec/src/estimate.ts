/**
 * How big an environment's images will be, and what VM that takes, worked out from the worktree alone before any
 * image is built (docs/hosted-envd-service/auto-env-size.md). Every amount is uncompressed MB, set from real images.
 */
import { posix } from "node:path";
import { parse } from "yaml";
import { activeServices, buildInputs } from "./digest.js";
import type { LoadedSpec, SpecFs } from "./load.js";
import type { ComposeBuild } from "./types.js";

/** A file of the build context: its repo-relative path and size, as `git ls-tree -l` gives them. */
export interface ContextFile { path: string; bytes: number }

/** What a VM needs, in GB. */
export interface VmNeed { memoryGb: number; diskGb: number }

/** What the environment needs of its VM, and what each built service's builder VM needs, in GB. */
export interface EnvNeed extends VmNeed { builds?: Record<string, VmNeed> }

export interface EnvEstimate {
  /** Each running service's estimated image size, and for a built one what its build writes to disk, in MB. */
  services: Record<string, { imageMb: number; buildMb?: number; built: boolean }>;
  need: EnvNeed;
}

/** Public images by repository name: full, slim and alpine variants. Any other image counts OTHER_IMAGE_MB. */
const BASE_MB: Record<string, [full: number, slim: number, alpine: number]> = {
  alpine: [10, 10, 10], busybox: [5, 5, 5], debian: [120, 80, 80], ubuntu: [80, 80, 80],
  node: [1100, 330, 160], python: [1000, 150, 60], golang: [850, 850, 250], rust: [1500, 800, 800],
  postgres: [650, 650, 300], redis: [140, 140, 45], mysql: [600, 600, 600], mongo: [800, 800, 800],
  caddy: [50, 50, 50], nginx: [190, 190, 50], neo4j: [940, 940, 940],
};
const OTHER_IMAGE_MB = 300;
const SYSTEM_PACKAGE_MB = 50;
const PIP_PACKAGE_MB = 40;
const PIP_REQUIREMENTS_MB = 200;
const GLOBAL_NPM_PACKAGE_MB = 250;
/** An installed npm package, on average. */
const NODE_PACKAGE_MB = 1.2;
const BROWSER_MB = 600;
const BROWSER_DEPS_MB = 350;

/**
 * A pulled service's memory at rest, in GB, by its image's repository name; any other pulled image is
 * PULLED_MEMORY_GB. Measured on a pixie-swe environment at idle: neo4j held 545 MB and postgres 37 MB.
 */
const PULLED_MEMORY_GB: Record<string, number> = { neo4j: 1.0, mysql: 0.5, mongo: 0.5, postgres: 0.15, redis: 0.05 };
const OTHER_PULLED_MEMORY_GB = 0.1;
/** A built service at rest: pixie-swe's six held 1 to 313 MB each. */
const BUILT_MEMORY_GB = 0.2;
/** The OS, Docker and envd's agent: about 0.9 GB on a pixie-swe environment. */
const VM_MEMORY_GB = 1.0;
/** Room for what an agent runs in the environment, such as a test suite. */
const WORK_MEMORY_GB = 1.0;
/** A builder VM's OS, Docker and BuildKit. */
const BUILDER_DISK_GB = 10;
const BUILDER_MEMORY_GB = 2;

const MB = 1024 * 1024;

/** A public image's size, by its repository's last path part and its tag's variant. */
export function baseImageMb(ref: string): number {
  const { name, tag } = imageName(ref);
  const sizes = BASE_MB[name];
  if (!sizes) return OTHER_IMAGE_MB;
  return tag.includes("alpine") ? sizes[2] : tag.includes("slim") ? sizes[1] : sizes[0];
}

/** An image reference's repository name, its last path part, and its tag. */
function imageName(ref: string): { name: string; tag: string } {
  const at = ref.split("@")[0]!;
  const slash = at.lastIndexOf("/");
  const colon = at.lastIndexOf(":");
  return colon > slash ? { name: at.slice(slash + 1, colon), tag: at.slice(colon + 1) } : { name: at.slice(slash + 1), tag: "" };
}

/** Each running service's image size and the VM the environment needs, from the spec and the build context's files. */
export async function estimateEnv(spec: LoadedSpec, fs: SpecFs, files: ContextFile[]): Promise<EnvEstimate> {
  const services: EnvEstimate["services"] = {};
  const builds = new Map(buildInputs(spec, {}).map((b) => [b.service, b]));
  for (const name of activeServices(spec)) {
    const b = builds.get(name);
    if (!b) {
      services[name] = { imageMb: baseImageMb(spec.services[name]!.def.image ?? ""), built: false };
      continue;
    }
    const dockerfile = await fs.readFile(posix.join(spec.root, b.dockerfile));
    const ignore = await fs.readFile(posix.join(spec.root, b.context, ".dockerignore"));
    const inContext = contextFiles(files, b.context, ignore ?? "");
    const lock = await nodeLock(fs, posix.join(spec.root, b.context), inContext);
    const mb = dockerfileMb(dockerfile ?? "", inContext, lock, b.target);
    services[name] = { imageMb: Math.round(mb.image), buildMb: Math.round(mb.written), built: true };
  }
  return { services, need: needOf(spec, services) };
}

/** How many npm packages an install puts in node_modules, given its --filter values (none installs every one). */
type NodeLock = (filters: string[]) => number;

/**
 * The context's lockfile, read as the install sees it. A pnpm workspace's install with filters takes the filtered
 * packages' closure: their dependencies, the workspace packages they link and those packages' own. Another lockfile
 * counts its entries.
 */
async function nodeLock(fs: SpecFs, dir: string, files: ContextFile[]): Promise<NodeLock | null> {
  const has = (f: string) => files.some((x) => x.path === f);
  if (has("package-lock.json")) {
    const packages = Object.keys((JSON.parse((await fs.readFile(posix.join(dir, "package-lock.json"))) ?? "{}") as { packages?: object }).packages ?? {});
    return () => packages.filter((k) => k.includes("node_modules/")).length;
  }
  if (has("yarn.lock")) {
    const entries = ((await fs.readFile(posix.join(dir, "yarn.lock"))) ?? "").split("\n").filter((l) => /^\S.*:$/.test(l)).length;
    return () => entries;
  }
  if (!has("pnpm-lock.yaml")) return null;
  type Deps = Record<string, { version: string }>;
  const lock = (parse((await fs.readFile(posix.join(dir, "pnpm-lock.yaml"))) ?? "") ?? {}) as {
    importers?: Record<string, { dependencies?: Deps; devDependencies?: Deps; optionalDependencies?: Deps }>;
    snapshots?: Record<string, { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> }>;
  };
  const importers = lock.importers ?? {};
  const byName = new Map<string, string>();
  for (const k of Object.keys(importers)) {
    const pkg = await fs.readFile(posix.join(dir, k, "package.json"));
    if (pkg) byName.set((JSON.parse(pkg) as { name?: string }).name ?? k, k);
  }
  return (filters) => {
    const roots = filters.length ? filters.map((f) => byName.get(f.replace(/\.\.\.$/, ""))).filter((k): k is string => !!k) : Object.keys(importers);
    const seen = new Set<string>();
    const linked = new Set<string>();
    const todo: string[] = [];
    while (roots.length) {
      const k = roots.pop()!;
      if (linked.has(k)) continue;
      linked.add(k);
      const i = importers[k] ?? {};
      for (const [n, d] of Object.entries({ ...i.dependencies, ...i.devDependencies, ...i.optionalDependencies })) {
        if (d.version.startsWith("link:")) roots.push(posix.normalize(posix.join(k, d.version.slice(5))));
        else todo.push(`${n}@${d.version}`);
      }
    }
    while (todo.length) {
      const p = todo.pop()!;
      if (seen.has(p)) continue;
      seen.add(p);
      const snap = lock.snapshots?.[p];
      for (const [n, v] of Object.entries({ ...snap?.dependencies, ...snap?.optionalDependencies })) todo.push(`${n}@${v}`);
    }
    return seen.size;
  };
}

/**
 * Memory: what the services hold at rest, by kind and not by image size (a 3 GB image held 93 MB), plus the VM's own
 * and room for the agent's commands. Disk: 6 GB for the OS, one and a half times the images (the pulled layers and
 * their unpacked copy) and 2 GB for each named volume. A build's disk is its builder's own plus twice what its stages
 * write (the layers pulled and those each stage makes, kept until the build ends); its memory grows with the image.
 */
function needOf(spec: LoadedSpec, services: EnvEstimate["services"]): EnvNeed {
  let memoryGb = VM_MEMORY_GB + WORK_MEMORY_GB;
  let imagesGb = 0;
  const builds: Record<string, VmNeed> = {};
  for (const [name, s] of Object.entries(services)) {
    const gb = s.imageMb / 1024;
    memoryGb += s.built ? BUILT_MEMORY_GB : PULLED_MEMORY_GB[imageName(spec.services[name]!.def.image ?? "").name] ?? OTHER_PULLED_MEMORY_GB;
    imagesGb += gb;
    if (s.buildMb !== undefined) builds[name] = { memoryGb: up(BUILDER_MEMORY_GB + gb), diskGb: up(BUILDER_DISK_GB + (2 * s.buildMb) / 1024) };
  }
  const volumes = new Set<string>();
  for (const name of Object.keys(services)) {
    for (const v of spec.services[name]!.def.volumes ?? []) {
      const source = typeof v === "string" ? v.split(":")[0]! : String((v as { source?: unknown }).source ?? "");
      if (/^[A-Za-z0-9][\w.-]*$/.test(source) && (typeof v === "string" ? v.includes(":") : (v as { type?: unknown }).type === "volume")) volumes.add(source);
    }
  }
  return { memoryGb: up(memoryGb), diskGb: up(6 + imagesGb * 1.5 + volumes.size * 2), ...(Object.keys(builds).length ? { builds } : {}) };
}

/** Rounded up to a tenth, ignoring what floating point adds past it. */
const up = (n: number): number => Math.ceil(n * 10 - 1e-9) / 10;

/** The context's files that reach the builder: under the context, less what its .dockerignore leaves out, context-relative. */
function contextFiles(files: ContextFile[], context: string, dockerignore: string): ContextFile[] {
  const prefix = context === "." ? "" : `${context}/`;
  const rules = dockerignore.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))
    .map((l) => ({ keep: l.startsWith("!"), re: globRe(l.replace(/^!/, "").replace(/^\/+|\/+$/g, "")) }));
  const out: ContextFile[] = [];
  for (const f of files) {
    if (!f.path.startsWith(prefix)) continue;
    const path = f.path.slice(prefix.length);
    let ignored = false;
    for (const r of rules) if (r.re.test(path)) ignored = !r.keep;
    if (!ignored) out.push({ path, bytes: f.bytes });
  }
  return out;
}

/** A glob as Docker reads it: `**` any depth, `*` and `?` within one path part; a match on a directory covers what is under it. */
function globRe(glob: string): RegExp {
  const body = glob.split("/").map((part) => part === "**" ? "\u0000" : part.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]"))
    .join("/").replace(/\u0000\//g, "(?:.*/)?").replace(/\/\u0000/g, "(?:/.*)?").replace(/\u0000/g, ".*");
  return new RegExp(`^${body}(?:/.*)?$`);
}

/**
 * The final stage's size (its base, the context files it copies and what its RUN steps install), and what the build
 * writes in all: each pulled base and each stage's own layers.
 */
function dockerfileMb(text: string, files: ContextFile[], lock: NodeLock | null, target?: string): { image: number; written: number } {
  const lines = text.replace(/\\\r?\n/g, " ").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  const stages = new Map<string, number>();
  let mb = 0;
  let written = 0;
  let stage = "";
  for (const line of lines) {
    const [op, ...rest] = line.split(/\s+/);
    const args = rest.filter((a) => !a.startsWith("--"));
    let added = 0;
    switch (op!.toUpperCase()) {
      case "FROM": {
        if (stage) stages.set(stage, mb);
        if (target && stage === target) return { image: mb, written };
        const as = args.findIndex((a) => a.toUpperCase() === "AS");
        stage = as >= 0 ? args[as + 1]!.toLowerCase() : "";
        const earlier = stages.get(args[0]!.toLowerCase());
        mb = earlier ?? baseImageMb(args[0]!);
        if (earlier === undefined) written += mb;
        break;
      }
      case "COPY":
      case "ADD":
        if (!rest.some((a) => a.startsWith("--from="))) added = copiedMb(args.slice(0, -1), files);
        break;
      case "RUN":
        added = installedMb(rest.join(" "), lock);
        break;
    }
    mb += added;
    written += added;
  }
  return { image: mb, written };
}

function copiedMb(sources: string[], files: ContextFile[]): number {
  let bytes = 0;
  for (const src of sources) {
    const s = posix.normalize(src).replace(/^\.\/?/, "").replace(/\/+$/, "");
    const re = s ? globRe(s) : /^/;
    for (const f of files) if (re.test(f.path)) bytes += f.bytes;
  }
  return bytes / MB;
}

/** What one RUN step installs, by the commands it chains. */
function installedMb(run: string, lock: NodeLock | null): number {
  let mb = 0;
  for (const all of run.split(/&&|\|\||;/).map((c) => c.trim().split(/\s+/))) {
    // Leading NAME=value words set the command's environment.
    const cmd = all.filter((w, i) => all.slice(0, i + 1).some((x) => !/^[A-Za-z_]\w*=/.test(x)));
    const words = cmd.filter((w) => !w.startsWith("-")).map((w) => w.replace(/^["']|["']$/g, ""));
    const after = (w: string) => words.slice(words.indexOf(w) + 1);
    const tool = words[0];
    if (["apt-get", "apt", "apk", "dnf", "yum"].includes(tool!) && (words.includes("install") || words.includes("add"))) {
      mb += after(words.includes("install") ? "install" : "add").length * SYSTEM_PACKAGE_MB;
    } else if ((tool === "pip" || tool === "pip3") && words[1] === "install") {
      mb += cmd.includes("-r") ? PIP_REQUIREMENTS_MB : after("install").length * PIP_PACKAGE_MB;
    } else if ((tool === "npm" || tool === "pnpm" || tool === "yarn") && cmd.includes("-g")) {
      mb += after(words[1]!).length * GLOBAL_NPM_PACKAGE_MB;
    } else if ((tool === "pnpm" && words[1] === "install") || (tool === "npm" && (words[1] === "ci" || (words[1] === "install" && words.length === 2))) || (tool === "yarn" && words.length <= 2)) {
      const filters = cmd.flatMap((w, i) => (w === "--filter" ? [cmd[i + 1]!] : w.startsWith("--filter=") ? [w.slice(9)] : [])).map((f) => f.replace(/^["']|["']$/g, ""));
      if (lock) mb += lock(filters) * NODE_PACKAGE_MB;
    } else if (words.includes("playwright") && words.includes("install")) {
      mb += after("install").length * BROWSER_MB + (cmd.includes("--with-deps") ? BROWSER_DEPS_MB : 0);
    }
  }
  return mb;
}
