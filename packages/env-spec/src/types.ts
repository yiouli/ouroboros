/** Types for the normalized `x-env` overlay and the compiler's output. Field reference: docs/environments/spec-reference.md. */

export type RuntimeKind = "local-compose" | "ec2";
export const RUNTIME_KINDS: readonly RuntimeKind[] = ["local-compose", "ec2"];

/** A compose service as read from YAML. Only the fields the compiler and policy lint look at are typed. */
export interface ComposeService {
  image?: string;
  build?: string | ComposeBuild;
  ports?: unknown[];
  volumes?: unknown[];
  env_file?: string | (string | { path: string })[];
  environment?: Record<string, unknown> | string[];
  labels?: Record<string, string> | string[];
  networks?: string[] | Record<string, unknown>;
  network_mode?: string;
  pid?: string;
  ipc?: string;
  privileged?: boolean;
  devices?: unknown[];
  cap_add?: string[];
  healthcheck?: unknown;
  profiles?: string[];
  secrets?: unknown[];
  ssh?: string[] | Record<string, string>;
  extra_hosts?: string[] | Record<string, string>;
  network?: string;
  additional_contexts?: string[] | Record<string, string>;
  [k: string]: unknown;
}

export interface ComposeBuild {
  context?: string;
  dockerfile?: string;
  target?: string;
  args?: Record<string, unknown> | string[];
  secrets?: unknown[];
  ssh?: string[] | Record<string, string>;
  extra_hosts?: string[] | Record<string, string>;
  network?: string;
  additional_contexts?: string[] | Record<string, string>;
  [k: string]: unknown;
}

/** A service after merging every compose file, with the directory its relative paths resolve against. */
export interface MergedService {
  name: string;
  def: ComposeService;
  /** Absolute directory relative paths in this service resolve against (compose semantics). */
  baseDir: string;
  /**
   * What `extends` brings in, its chain resolved and its relative paths made absolute: the policy lint reads it with
   * `def`, since Compose merges it in at `up` (design §14.3). Compiling uses `def` alone and lets Compose merge.
   */
  extended?: ComposeService;
}

export interface ExposeRule {
  service: string;
  port: number;
  kind: "http" | "tcp";
  websocket: boolean;
  mode: "subdomain" | "port";
  /** Gets an internet address while the agent asks for public access, in a project that names a provider (design §9.5). Never on `tcp` routes. */
  public: boolean;
}

/** What a VM is claimed to need: its vCPUs, memory and disk, in GB. A hosted service sizes the VM by it. */
export interface Footprint { cpus?: number; memoryGb?: number; diskGb?: number }

/** The environment's runner claim and each built service's builder claim, as a hosted service gets them. */
export interface Claims { runner?: Footprint; builds?: Record<string, Footprint> }

export interface BuildRule {
  /** Git pathspec globs, relative to the repo root. Empty means "the build context". */
  paths: string[];
  shareWith?: string;
  /** The builder VM this service's build claims. */
  resources?: Footprint;
}

export type DataProviderKind = "migrate" | "pg-template";

export interface DataSpec {
  name: string;
  provider: DataProviderKind;
  migrateService?: string;
  seed: ServiceCommand[];
  resetVolumes: string[];
  template?: string;
  templateVersion?: string;
  db?: string;
  server?: string;
}

export interface ServiceCommand { service: string; command: string }

export interface CloudSpec { name: string; mode: "localstack"; service: string; init: string[] }

export interface SecretSpec { name: string; targets: string[]; required: boolean; asEnv: boolean }

export interface ProbeSpec { route: string; path: string; expect: number[] }

export interface ReadySpec {
  completed: string[];
  healthy: string[];
  probes: ProbeSpec[];
  timeoutMs: number;
}

export interface LifecycleSpec {
  idleTtlMs: number;
  maxTtlMs: number;
  onIdle: "sleep" | "destroy";
  onMax: "sleep" | "destroy";
  wakeOnRequest: boolean;
}

export type ExpectSpec =
  | { kind: "sql"; sql: string; service?: string; db?: string; equals: unknown; withinMs: number }
  | { kind: "http"; route: string; path: string; status?: number; jsonPath?: string; equals?: unknown; withinMs: number };

export interface HttpRequestSpec { route: string; method: string; path: string; body?: unknown; expect: number[] }

export interface ScenarioSpec {
  name: string;
  runner: "playwright" | "http" | "command";
  spec?: string;
  service?: string;
  argv?: string[];
  requests?: HttpRequestSpec[];
  resetData: boolean;
  gate: boolean;
  retries: number;
  expect: ExpectSpec[];
}

export interface DbDiffSpec {
  service: string;
  database: string;
  tables: string[];
  ignoreColumns: string[];
  maxRows: number;
}

export interface VerifySpec {
  dbDiff?: DbDiffSpec;
  scenarios: Record<string, ScenarioSpec>;
}

/** The `x-env` block after defaults are applied. */
export interface XEnv {
  version: 1;
  project: string;
  /** resources is the runner claim: the environment VM's. */
  runtime: { default: RuntimeKind; resources: Footprint };
  compose: { files: string[]; profiles: string[] };
  sync: { exclude: string[]; shipIgnored: string[] };
  expose: Record<string, ExposeRule>;
  /** The project's provider of public addresses (design §9.5): `pixie`, or `none`, which keeps every env off the internet. */
  public: { provider: "pixie" | "none" };
  build: Record<string, BuildRule>;
  data: Record<string, DataSpec>;
  cloud: Record<string, CloudSpec>;
  secrets: Record<string, SecretSpec>;
  hooks: { afterUp: ServiceCommand[] };
  ready: ReadySpec;
  lifecycle: LifecycleSpec;
  verify: VerifySpec;
}

/** A schema, policy or lint problem. `path` is a dotted path into the spec, e.g. `x-env.expose.web.port`. */
export interface Finding {
  level: "error" | "warning";
  rule: string;
  path: string;
  message: string;
}

/** Input to the builder (design §5.7): one per service that gets a pinned image. */
export interface BuildInput {
  service: string;
  /** Repo-relative build context (`.` for the root). */
  context: string;
  /** Repo-relative Dockerfile path. */
  dockerfile: string;
  target?: string;
  /** Build args with URL tokens substituted. Part of the digest. */
  args: Record<string, string>;
  /** Git pathspecs (with `:(glob)` magic) whose tree entries feed the digest. */
  pathspecs: string[];
  /** Another service whose image this one reuses; it is not built itself. */
  shareWith?: string;
  /** `build.secrets`: each mount's id and the secret it names. */
  secrets?: { id: string; source: string }[];
  /** `build.ssh`: the ids of the SSH agents the build asks for. */
  ssh?: string[];
  /** `build.extra_hosts`, host to address. */
  extraHosts?: Record<string, string>;
  /** `build.network` as the Compose file writes it. */
  network?: string;
  /** `build.additional_contexts`, name to a repo-relative path, or to the value as written when it isn't a path. */
  namedContexts?: Record<string, string>;
}

export interface CompiledRoute {
  name: string;
  /** Unset for `tcp` routes, which are reached with `pixie-env forward`. */
  hostname?: string;
  service: string;
  port: number;
  kind: "http" | "tcp";
  /** Set on a public route; `publicHostname` while public access is on (design §9.5). */
  public?: true;
  publicHostname?: string;
}

export interface CompiledSecret { name: string; targets: string[]; required: boolean; asEnv: boolean }

export interface CompileContext {
  envId: string;
  slug: string;
  generation: number;
  runtime: RuntimeKind;
  gateway: { port: number; domain: string };
  /** Where the stack runs on its host: the worktree (local) or the synced copy (remote). */
  paths: { root: string; compiledDir: string };
  /** Data-provider outputs from I8, e.g. `{ postgres: { url: "…" } }`. */
  dataOutputs: Record<string, Record<string, string>>;
  /** Secret names the operator has values for. Names only, never values. */
  secretNames: string[];
  /** Build digest per service, from `computeDigests`. A built service without one is pinned to `:unbuilt`. */
  digests: Record<string, string>;
  /** Repository prefix of the env's images, `registries.ecr.env_prefix` (default `pixie/`). */
  imagePrefix?: string;
  /** Public routes' names, `<route>-<token>.<domain>`, while public access is on (design §9.5). */
  public?: { token: string; domain: string };
}

export interface CompiledEnv {
  project: string;
  /**
   * What the operator allows the project (`projects.<p>.allow`), which the executor sets after compiling: the runtime
   * checks Compose's rendered model against it before every boot (design §14.3). Unset allows nothing.
   */
  policy?: { allow: readonly ("privileged" | "host_namespaces" | "docker_sock" | "devices" | "cap_add" | "outside_mounts")[] };
  /** `-p <slug> --project-directory … -f … --env-file … --profile …`; append the compose command. */
  composeArgs: string[];
  /** Files to write under `paths.compiledDir`, keyed by relative path. */
  files: Record<string, string>;
  routes: CompiledRoute[];
  /** The spec's provider of public addresses, when it names one (design §9.5). */
  publicProvider?: "pixie";
  /** Route name → URL, http routes only. */
  urls: Record<string, string>;
  /** Every token written to env.vars. */
  vars: Record<string, string>;
  builds: BuildInput[];
  /** Image ref per built service, `pixie/<project>-<service>:<digest>`. */
  images: Record<string, string>;
  ready: ReadySpec;
  data: Record<string, DataSpec>;
  cloud: Record<string, CloudSpec>;
  secrets: CompiledSecret[];
  hooks: { afterUp: ServiceCommand[] };
  verify: VerifySpec;
  sync: { exclude: string[]; shipIgnored: string[] };
  lifecycle: LifecycleSpec;
  /** The stack's active services, sorted. */
  services: string[];
  /** The services `pixie-env up --services` asked for, with what they depend on: the only ones the start step names. */
  selected?: string[];
  /** Digest of every spec input; goes into the evidence fingerprint. */
  specDigest: string;
}

/**
 * All the control plane keeps from a compile (design §5.3): enough to schedule, route and report, and nothing of
 * the spec's content. `urls` are the http routes' addresses, which follow from their hostnames and the gateway.
 */
export interface CompiledSummary {
  specDigest: string;
  routes: { name: string; hostname?: string; kind: "http" | "tcp"; public?: true }[];
  /** Set when the spec names pixie.ai as its provider of public addresses (design §9.5). */
  publicProvider?: "pixie";
  urls: Record<string, string>;
  lifecycle: LifecycleSpec;
  /** Names, for env_rebuild and env_logs validation. */
  services: string[];
  /** The services with a build, which env_rebuild may name. */
  builds: string[];
  /** The verifier's checks (scenarios) by name, for its tools. */
  checks: string[];
  /** Paths the local API must fingerprint and send. */
  shipIgnored: string[];
}

/** Build digests come from git, not the filesystem, so dirty and untracked files count exactly. */
export interface TreeReader {
  entries(treeId: string, pathspecs: string[]): Promise<{ path: string; mode: string; oid: string }[]>;
}
