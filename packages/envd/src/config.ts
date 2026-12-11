/** Operator config, `~/.pixie-env/config.yaml` (spec-reference.md, operator config). */
import { readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import { parseDuration, POLICY_FEATURES, type PolicyFeature } from "@pixie/env-spec";
import { parse, stringify } from "yaml";
import type { ControlConfig, ProjectSettings } from "./control/controller.js";
import { DEFAULT_LIMITS } from "./control/reconcile.js";
import { DEFAULT_LIFECYCLE_LIMITS } from "./control/ttl.js";
import type { LifecycleLimits } from "./protocol/lifecycle.js";
import { BUILDER_AMI, BUILDER_DEFAULTS, type BuilderParams } from "./runtime/ec2/builder-params.js";

export interface OperatorConfig {
  stateDir: string;
  gateway: { port: number; domain: string };
  /** The shared MCP endpoint's loopback port (design section 5.1). */
  mcp: { port: number };
  /** maxParallelJobs: limits.max_parallel_jobs, the executor's jobs at once, across environments (design §8.5). */
  limits: { maxActiveEnvs: number; maxParallelBuilds: number; maxParallelJobs: number; local: { maxEnvs: number; minFreeMemGb: number } };
  audit: { retainDays: number };
  /** The image verify_run's Playwright runs in; `{version}` is the worktree's @playwright/test version. */
  verify: { playwrightImage?: string };
  /**
   * Public addresses (design §9.5): the public listener's port, and the pixie.ai connector `pixie-env public login`
   * registered, absent until it has run.
   */
  public: { port: number; pixie?: { control: string; connector: string; domain: string; ca?: string } };
  machineId: string;
  owner: string;
  /**
   * registries.ecr: where image API push outputs go, the repository prefixes it serves, the prefix environments'
   * images go under, and how many days ECR keeps a tagged image after its push (design §5.7 The registry).
   */
  registries: { ecr: { registry?: string; prefixes: string[]; envPrefix: string; imageDays: number } };
  /** sweeper.skip_regions: regions the operator opted out of the account sweeper (design §12.5). */
  sweeper: { skipRegions: string[] };
  /** builders.<region>: the builder VM of each region, with its defaults applied. */
  builders: Record<string, BuilderParams>;
  /** executor: the account executor's own settings, hosted (design §7.4): who may open relay sessions. */
  executor: { evidenceDays: number; tenants?: TenantLimits };
  projects: Record<string, ProjectSettings & {
    /** The project's plugin; defaults to <state dir>/projects/<name>/plugin.ts. */
    plugin: string;
    reap: { protect: string[]; keepTag: string; stoppedOlderThanDays: number };
  }>;
  /**
   * The hosted service this machine connected to (docs/hosted-envd-service, one machine in both places): a worktree
   * no local project names runs there. `pixie-env connect` writes it, and a `mode: client` file reads as one.
   */
  hosted?: HostedBlock;
}

/** `hosted`: the client config's fields under one key. */
export interface HostedBlock {
  control: { url: string; org: string };
  idp: ClientConfig["idp"];
  executorPins: Record<string, string>;
  machineId?: string;
  ca?: string;
  /** A `mode: client` file's worktree hints, project → repo, kept so that file reads as before. */
  hints?: Record<string, { repo?: string }>;
}

export function defaultStateDir(): string {
  return process.env.PIXIE_ENV_HOME ?? join(homedir(), ".pixie-env");
}

const expand = (p: string) => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);

/** Parses config YAML with defaults. Unknown keys are ignored; wrong types throw with the key. */
/**
 * `executor.tenants` (docs/hosted-envd-service/config-reference.md): with it, the executor serves every organization
 * its control plane sends it work for, and these bound what any of them may ask: the instance types a host or a
 * builder may be, the largest disk, and the lifecycle limits a project's own entry would set.
 */
export interface TenantLimits { instanceTypes: string[]; builderTypes: string[]; maxRootGb: number; lifecycle: LifecycleLimits }

export function parseConfig(text: string, stateDir = defaultStateDir()): OperatorConfig {
  const raw = (parse(text) ?? {}) as Record<string, any>;
  // A file in the older `mode: client` shape is a hosted block and no local projects: its `projects` are hints.
  if (raw.mode === "client") {
    const c = parseClientConfig(text);
    const { projects: _hints, mode: _mode, control: _c, idp: _i, executor_pins: _p, machine_id: _m, ca: _ca, ...rest } = raw;
    const hosted: HostedBlock = { control: c.control, idp: c.idp, executorPins: c.executorPins, ...(c.machineId ? { machineId: c.machineId } : {}),
      ...(c.ca ? { ca: c.ca } : {}), ...(Object.keys(c.projects).length ? { hints: c.projects } : {}) };
    return { ...parseConfig(stringify(rest), stateDir), hosted };
  }
  const num = (v: unknown, d: number, key: string): number => {
    if (v === undefined) return d;
    if (typeof v !== "number") throw new Error(`config: ${key} must be a number`);
    return v;
  };
  const dur = (v: unknown, d: number, key: string): number => {
    if (v === undefined) return d;
    const ms = parseDuration(v);
    if (ms === null) throw new Error(`config: ${key} must be a duration such as 4h or 3d`);
    return ms;
  };
  const bool = (v: unknown, d: boolean, key: string): boolean => {
    if (v === undefined) return d;
    if (typeof v !== "boolean") throw new Error(`config: ${key} must be true or false`);
    return v;
  };
  const projects: OperatorConfig["projects"] = {};
  for (const [name, p] of Object.entries((raw.projects ?? {}) as Record<string, any>)) {
    const rt = p.runtimes ?? {};
    const gates: Record<string, { specSha256: string }> = {};
    for (const [s, g] of Object.entries((p.verify?.gates ?? {}) as Record<string, any>)) gates[s] = { specSha256: String(g?.spec_sha256 ?? "") };
    projects[name] = {
      name,
      // Relative paths are the profile's own: under ~/.pixie-env, or under the hosted profile's prefix (design §7.4).
      ...(p.repo ? { repo: resolve(stateDir, expand(p.repo)) } : {}),
      ...(p.spec ? { spec: resolve(stateDir, expand(p.spec)) } : {}),
      plugin: p.plugin ? resolve(stateDir, expand(p.plugin)) : join(stateDir, "projects", name, "plugin.ts"),
      runtimes: { ...(rt.default ? { default: rt.default } : {}), allowed: rt.allowed ?? ["local-compose"], params: {} },
      secrets: p.secrets ?? {},
      ...(p.build_ssh_key ? { buildSshKey: String(p.build_ssh_key) } : {}),
      pricing: p.pricing ?? {},
      reap: { protect: p.reap?.protect ?? [], keepTag: p.reap?.keep_tag ?? "Keep", stoppedOlderThanDays: num(p.reap?.stopped_older_than_days, 7, `projects.${name}.reap.stopped_older_than_days`) },
      gates,
      allow: allowList(p.allow, `projects.${name}.allow`),
      lifecycle: {
        maxIdleTtlMs: dur(p.lifecycle?.max_idle_ttl, DEFAULT_LIFECYCLE_LIMITS.maxIdleTtlMs, `projects.${name}.lifecycle.max_idle_ttl`),
        maxTtlMs: dur(p.lifecycle?.max_ttl, DEFAULT_LIFECYCLE_LIMITS.maxTtlMs, `projects.${name}.lifecycle.max_ttl`),
        allowOnMaxSleep: bool(p.lifecycle?.allow_on_max_sleep, DEFAULT_LIFECYCLE_LIMITS.allowOnMaxSleep, `projects.${name}.lifecycle.allow_on_max_sleep`),
        maxHoldMs: dur(p.lifecycle?.max_hold, DEFAULT_LIFECYCLE_LIMITS.maxHoldMs, `projects.${name}.lifecycle.max_hold`),
      },
    };
  }
  /** `executor.tenants`: an executor with it has no projects of its own, since each organization's are made from these. */
  const tenantLimits = (t: Record<string, any>): TenantLimits => {
    const types = (v: unknown, key: string): string[] => {
      if (!Array.isArray(v) || !v.length || v.some((x) => typeof x !== "string")) throw new Error(`config: ${key} must list at least one instance type`);
      return v as string[];
    };
    if (Object.keys(projects).length) throw new Error("config: executor.tenants and projects can't be combined");
    return {
      instanceTypes: types(t?.instance_types, "executor.tenants.instance_types"), builderTypes: types(t?.builder_types, "executor.tenants.builder_types"),
      maxRootGb: num(t?.max_root_gb, 100, "executor.tenants.max_root_gb"),
      lifecycle: {
        maxIdleTtlMs: dur(t?.lifecycle?.max_idle_ttl, DEFAULT_LIFECYCLE_LIMITS.maxIdleTtlMs, "executor.tenants.lifecycle.max_idle_ttl"),
        maxTtlMs: dur(t?.lifecycle?.max_ttl, DEFAULT_LIFECYCLE_LIMITS.maxTtlMs, "executor.tenants.lifecycle.max_ttl"),
        allowOnMaxSleep: bool(t?.lifecycle?.allow_on_max_sleep, DEFAULT_LIFECYCLE_LIMITS.allowOnMaxSleep, "executor.tenants.lifecycle.allow_on_max_sleep"),
        maxHoldMs: dur(t?.lifecycle?.max_hold, DEFAULT_LIFECYCLE_LIMITS.maxHoldMs, "executor.tenants.lifecycle.max_hold"),
      },
    };
  };
  const maxParallelBuilds = num(raw.limits?.max_parallel_builds, DEFAULT_LIMITS.maxParallelBuilds, "limits.max_parallel_builds");
  const registry = raw.registries?.ecr?.registry ? String(raw.registries.ecr.registry) : undefined;
  const prefixes = prefixList(raw.registries?.ecr?.prefixes);
  const envPrefix = String(raw.registries?.ecr?.env_prefix ?? "pixie/");
  // Checked when the operator names it; a profile serving only the image API's prefixes keeps loading, and an env build there is refused naming the prefix.
  if (raw.registries?.ecr?.env_prefix !== undefined && !prefixes.includes(envPrefix)) throw new Error(`config: registries.ecr.env_prefix ${envPrefix} must be one of registries.ecr.prefixes (${prefixes.join(", ")})`);
  return {
    stateDir,
    builders: builderList(raw.builders, maxParallelBuilds, num),
    gateway: { port: num(raw.gateway?.port, 7480, "gateway.port"), domain: raw.gateway?.domain ?? "localhost" },
    mcp: { port: num(raw.mcp?.port, 7481, "mcp.port") },
    limits: {
      maxActiveEnvs: num(raw.limits?.max_active_envs, DEFAULT_LIMITS.maxActiveEnvs, "limits.max_active_envs"),
      maxParallelBuilds,
      maxParallelJobs: positiveLimit(num(raw.limits?.max_parallel_jobs, 8, "limits.max_parallel_jobs"), "limits.max_parallel_jobs"),
      local: { maxEnvs: num(raw.limits?.local?.max_envs, 2, "limits.local.max_envs"), minFreeMemGb: num(raw.limits?.local?.min_free_mem_gb, 8, "limits.local.min_free_mem_gb") },
    },
    audit: { retainDays: num(raw.audit?.retain_days, 90, "audit.retain_days") },
    verify: raw.verify?.playwright_image ? { playwrightImage: String(raw.verify.playwright_image) } : {},
    public: publicConfig(raw.public, num),
    machineId: raw.machine_id ?? hostname(),
    registries: { ecr: {
      ...(registry ? { registry } : {}), prefixes, envPrefix,
      imageDays: wholeDays(num(raw.registries?.ecr?.image_days, 14, "registries.ecr.image_days"), "registries.ecr.image_days"),
    } },
    owner: raw.owner ?? process.env.USER ?? "operator",
    sweeper: { skipRegions: regionList(raw.sweeper?.skip_regions) },
    executor: {
      evidenceDays: num(raw.executor?.evidence_days, 30, "executor.evidence_days"),
      ...(raw.executor?.tenants !== undefined ? { tenants: tenantLimits(raw.executor.tenants) } : {}),
    },
    projects,
    ...(raw.hosted !== undefined && raw.hosted !== null ? { hosted: hostedBlock(raw.hosted) } : {}),
  };
}

/** `hosted`, read with the client config's rules: the same keys, under one. */
function hostedBlock(h: unknown): HostedBlock {
  if (!h || typeof h !== "object" || Array.isArray(h)) throw new Error("config: hosted must hold the hosted service's settings (run pixie-env connect)");
  const c = clientFields(h as Record<string, any>, "hosted.");
  return { control: c.control, idp: c.idp, executorPins: c.executorPins, ...(c.machineId ? { machineId: c.machineId } : {}), ...(c.ca ? { ca: c.ca } : {}) };
}

/** The client config the hosted side's parts take (sign-in, relay, pins), from a config with a hosted block. */
export function clientConfigOf(cfg: OperatorConfig): ClientConfig {
  const h = cfg.hosted;
  if (!h) throw new Error("config: this machine isn't connected to a hosted service (run pixie-env connect)");
  return { mode: "client", control: h.control, idp: h.idp, executorPins: h.executorPins, ...(h.machineId ? { machineId: h.machineId } : {}),
    gateway: cfg.gateway, mcp: cfg.mcp, projects: h.hints ?? {}, ...(h.ca ? { ca: h.ca } : {}) };
}

/** `public` (spec-reference.md): the listener's port, and the connector `pixie-env public login` wrote, all its fields or none. */
function publicConfig(raw: any, num: (v: unknown, d: number, path: string) => number): OperatorConfig["public"] {
  const port = num(raw?.port, 7483, "public.port");
  const p = raw?.pixie;
  if (!p) return { port };
  for (const k of ["control", "connector", "domain"]) if (typeof p[k] !== "string" || !p[k]) throw new Error(`config: public.pixie.${k}: run pixie-env public login again`);
  if (!/^pc-[0-9a-f]{8}$/.test(p.connector)) throw new Error(`config: public.pixie.connector: ${p.connector} isn't a connector id; run pixie-env public login again`);
  return { port, pixie: { control: p.control, connector: p.connector, domain: p.domain, ...(typeof p.ca === "string" ? { ca: p.ca } : {}) } };
}

/** `builders.<region>` (spec-reference.md): the builder VM of each region, with its defaults applied. */
function builderList(v: unknown, maxParallelBuilds: number, num: (v: unknown, d: number, key: string) => number): Record<string, BuilderParams> {
  if (v !== undefined && (!v || typeof v !== "object" || Array.isArray(v))) throw new Error("config: builders must map regions to builder settings");
  const out: Record<string, BuilderParams> = {};
  for (const [region, raw] of Object.entries((v ?? {}) as Record<string, Record<string, unknown> | null>)) {
    const b = raw ?? {};
    const key = (k: string) => `builders.${region}.${k}`;
    const subnets = b.subnets;
    const sg = b.security_group;
    if (!Array.isArray(subnets) || !subnets.length || subnets.some((s) => typeof s !== "string")) throw new Error(`config: ${key("subnets")} must list subnets`);
    if (typeof sg !== "string" || !sg) throw new Error(`config: ${key("security_group")} is required`);
    const positive = (k: string, d: number) => {
      const n = num(b[k], d, key(k));
      if (!(n > 0) || !Number.isInteger(n)) throw new Error(`config: ${key(k)} must be a positive whole number`);
      return n;
    };
    // abandon_hours is the short form, for throwaway machines such as test runs': a fraction of a day in abandon_days.
    const abandonDays = () => {
      if (b.abandon_hours === undefined) return positive("abandon_days", BUILDER_DEFAULTS.abandon_days);
      if (b.abandon_days !== undefined) throw new Error(`config: set one of ${key("abandon_days")} and ${key("abandon_hours")}`);
      return positive("abandon_hours", 0) / 24;
    };
    const poolSize = () => {
      const n = num(b.pool_size, BUILDER_DEFAULTS.pool_size, key("pool_size"));
      if (!(n >= 0) || !Number.isInteger(n)) throw new Error(`config: ${key("pool_size")} must be a whole number, 0 or more`);
      return n;
    };
    out[region] = {
      region,
      instance_type: String(b.instance_type ?? BUILDER_DEFAULTS.instance_type),
      // data_gb and idle_minutes, a kept builder's, are ignored: each build's VM has its own disk and ends with it (GH-983).
      root_gb: positive("root_gb", BUILDER_DEFAULTS.root_gb),
      abandon_days: abandonDays(),
      subnets: subnets as string[], security_group: sg,
      instance_profile: String(b.instance_profile ?? BUILDER_DEFAULTS.instance_profile),
      ami: (b.ami ?? BUILDER_AMI) as BuilderParams["ami"],
      max_parallel_builds: positive("max_parallel_builds", maxParallelBuilds),
      pool_size: poolSize(),
    };
  }
  return out;
}

/** `sweeper.skip_regions`: region names. Default none. */
function regionList(v: unknown): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new Error("config: sweeper.skip_regions must list regions, such as [eu-west-1]");
  return v as string[];
}

function wholeDays(n: number, key: string): number {
  if (!(n > 0) || !Number.isInteger(n)) throw new Error(`config: ${key} must be a positive whole number`);
  return n;
}

function positiveLimit(n: number, key: string): number {
  if (!(n > 0) || !Number.isInteger(n)) throw new Error(`config: ${key} must be a positive whole number`);
  return n;
}

/** ECR's rule for repository names, path by path, for a prefix that ends in `/`. */
const ECR_PREFIX = /^(?:[a-z0-9]+(?:(?:\.|_|__|-+)[a-z0-9]+)*\/)+$/;

/** `registries.ecr.prefixes`: repository prefixes, each ending in `/`. Default `[pixie/]`. */
function prefixList(v: unknown): string[] {
  if (v === undefined) return ["pixie/"];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !x.endsWith("/"))) throw new Error("config: registries.ecr.prefixes must list prefixes ending in /");
  const bad = (v as string[]).filter((x) => !ECR_PREFIX.test(x));
  if (bad.length) throw new Error(`config: registries.ecr.prefixes ${bad.join(", ")} can't start an ECR repository name: lowercase letters, digits, and . _ - between them`);
  return v as string[];
}

/** `projects.<p>.allow`: the policy lint's feature names only, so a typo can't silently allow nothing. */
function allowList(v: unknown, key: string): PolicyFeature[] {
  if (v === undefined) return [];
  const known = POLICY_FEATURES as readonly string[];
  if (!Array.isArray(v) || v.some((x) => !known.includes(x))) throw new Error(`config: ${key} must list features from: ${known.join(", ")}`);
  return v as PolicyFeature[];
}

export function loadConfig(stateDir = defaultStateDir()): OperatorConfig {
  let text = "";
  try {
    text = readFileSync(join(stateDir, "config.yaml"), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  return parseConfig(text, stateDir);
}

/** The control plane's view of the operator config. */
export function controlConfig(cfg: OperatorConfig): ControlConfig {
  return {
    gateway: cfg.gateway,
    limits: { ...DEFAULT_LIMITS, maxActiveEnvs: cfg.limits.maxActiveEnvs, maxLocalEnvs: cfg.limits.local.maxEnvs, maxParallelBuilds: cfg.limits.maxParallelBuilds, minFreeMemGb: cfg.limits.local.minFreeMemGb },
    machineId: cfg.machineId,
    owner: cfg.owner,
    projects: () => Object.values(cfg.projects),
    envImagePrefix: cfg.registries.ecr.envPrefix,
  };
}

/** A hosted machine's client config, `~/.pixie-env/config.yaml` with `mode: client` (design §7.5). */
export interface ClientConfig {
  mode: "client";
  /** `org` is empty between `pixie-env connect` and the first login, which learns it from the service, with the account's `email`. */
  control: { url: string; org: string; email?: string };
  /**
   * `login`, written by `pixie-env connect` from a service's document, says how to sign in to that service: with one
   * client, whose access token opens the control plane's session, on a fixed loopback port or through a page that
   * shows the code to paste.
   */
  idp: { issuer: string; clients: { control: string }; login: ServiceLogin };
  /**
   * Each executor's key as the control plane first reported it, by executor id: pinned at first use, and refused when
   * it later differs. envd refuses any other executor key.
   */
  executorPins: Record<string, string>;
  /** This machine's id once its first `pixie-env login` registered its relay key. */
  machineId?: string;
  gateway: { port: number; domain: string };
  /** The shared MCP endpoint's loopback port, as in the local role (design section 5.1). */
  mcp: { port: number };
  /** Optional worktree hints: the control plane also matches repository remotes. */
  projects: Record<string, { repo?: string }>;
  /** A CA to trust for the control plane, for a staging deployment with a private one. */
  ca?: string;
}

/** How to sign in to a hosted service, from its service document (docs/hosted-envd-service/config-reference.md). */
export interface ServiceLogin { scope: string; redirectPort?: number; codePage?: string }

/**
 * Whether a state directory's config.yaml is in the older `mode: client` shape. Kept for that file: envd starts the
 * same daemon for every config, and a `hosted` block, not the mode, says the machine is connected.
 */
export function configMode(stateDir = defaultStateDir()): "local" | "client" {
  try {
    return (parse(readFileSync(join(stateDir, "config.yaml"), "utf8")) as { mode?: string } | null)?.mode === "client" ? "client" : "local";
  } catch {
    return "local";
  }
}

const FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}$/;

/**
 * The client config of a machine connected to a hosted service: from its `hosted` block, or from a file in the older
 * `mode: client` shape, whose `projects` are worktree hints.
 */
export function parseClientConfig(text: string): ClientConfig {
  const raw = (parse(text) ?? {}) as Record<string, any>;
  const block = raw.mode !== "client" && raw.hosted && typeof raw.hosted === "object";
  const c = clientFields(block ? raw.hosted : raw, block ? "hosted." : "");
  const projects: ClientConfig["projects"] = {};
  if (!block) for (const [n, p] of Object.entries((raw.projects ?? {}) as Record<string, any>)) projects[n] = p?.repo ? { repo: resolve(expand(String(p.repo))) } : {};
  return {
    mode: "client", control: c.control, idp: c.idp, executorPins: c.executorPins, ...(c.machineId ? { machineId: c.machineId } : {}),
    gateway: { port: typeof raw.gateway?.port === "number" ? raw.gateway.port : 7480, domain: raw.gateway?.domain ?? "localhost" },
    mcp: { port: typeof raw.mcp?.port === "number" ? raw.mcp.port : 7481 },
    projects,
    ...(c.ca ? { ca: c.ca } : {}),
  };
}

/** The hosted service's fields, at the top of a `mode: client` file or under `hosted` (`at` is the key's prefix). */
function clientFields(raw: Record<string, any>, at: string): Pick<ClientConfig, "control" | "idp" | "executorPins" | "machineId" | "ca"> {
  const str = (v: unknown, key: string): string => {
    if (typeof v !== "string" || !v) throw new Error(`config: ${at}${key} is required in a client config (run pixie-env connect)`);
    return v;
  };
  const pins = (raw.executor_pins ?? {}) as Record<string, string>;
  if (typeof pins !== "object" || Array.isArray(pins) || Object.values(pins).some((k) => typeof k !== "string" || !FINGERPRINT.test(k))) {
    throw new Error(`config: ${at}executor_pins must map executor ids to SHA256: fingerprints`);
  }
  const l = raw.idp?.login as Record<string, unknown> | undefined;
  if (!l || typeof l !== "object") throw new Error(`config: ${at}idp.login is required in a client config (run pixie-env connect)`);
  const login: ServiceLogin = {
    scope: typeof l.scope === "string" ? l.scope : "openid email",
    ...(typeof l.redirect_port === "number" ? { redirectPort: l.redirect_port } : {}), ...(typeof l.code_page === "string" ? { codePage: l.code_page } : {}),
  };
  return {
    // A machine that connected to a service has no organization until its first login.
    control: { url: str(raw.control?.url, "control.url"), org: raw.control?.org === undefined || raw.control?.org === null ? "" : str(raw.control?.org, "control.org"),
      ...(typeof raw.control?.email === "string" ? { email: raw.control.email } : {}) },
    idp: { issuer: str(raw.idp?.issuer, "idp.issuer"), clients: { control: str(raw.idp?.clients?.control, "idp.clients.control") }, login },
    executorPins: pins,
    ...(typeof raw.machine_id === "string" ? { machineId: raw.machine_id } : {}),
    ...(typeof raw.ca === "string" ? { ca: raw.ca } : {}),
  };
}
