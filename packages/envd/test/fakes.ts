import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { posix } from "node:path";
import type { CompiledEnv, SpecFs, TreeReader } from "@pixie/env-spec";
import { Api } from "../src/local/api.js";
import { GatewayRoutes } from "../src/local/events.js";
import { InProcessControl } from "../src/control/control-api.js";
import { Controller, type ControllerDeps, type ProjectSettings } from "../src/control/controller.js";
import type { VerifyManifestLike } from "../src/protocol/ipc.js";
import type { Workspace } from "../src/local/project.js";
import { DEFAULT_LIMITS, type Limits } from "../src/control/reconcile.js";
import { DEFAULT_LIFECYCLE_LIMITS } from "../src/control/ttl.js";
import { SqliteStore, sqliteStore } from "../src/control/store-sqlite.js";
import type { Store } from "../src/control/store.js";
import { ImageApiBuilder } from "../src/agent/build.js";
import { EnvImageRecords } from "../src/control/env-images.js";
import { BuildRequestStore, hostedRecords } from "../src/agent/build-requests.js";
import { Executor, type ExecutorDeps } from "../src/agent/executor.js";
import { EnvCompiler, type CompilerDeps } from "../src/agent/compile.js";
import { StepInputs } from "../src/agent/inputs.js";
import { EvidenceDir } from "../src/local/evidence.js";
import { LocalProjects } from "../src/local/project.js";
import { WorktreeIndex } from "../src/local/worktrees.js";
import { WorktreeSourceStore } from "../src/agent/source-store.js";
import type { LocalImageBuilder } from "../src/agent/build/local-builder.js";
import type { VmImageBuilder } from "../src/agent/build/vm-builder.js";
import { ImageService } from "../src/control/images.js";
import { requestHash, type BuildEnded, type BuildRequest } from "../src/protocol/images.js";
import { pathspecRegex } from "../src/agent/source.js";
import type { DataProvider } from "../src/data/types.js";
import type { EnvPlugin, PluginHost } from "../src/plugins/api.js";
import { jobError, type JobPayloads } from "../src/protocol/jobs.js";
import type {
  Clock, ExecRequest, ExecResult, Exposer, HostObservation, HostSpec, LogLine, Route, RuntimeHandle, ServiceObservation, SourceFingerprint,
  SourceSnapshot, SweeperState, Upstream,
} from "../src/protocol/types.js";
import type { BootOutcome, BootTicket, HostTransport, Runtime, RuntimeCaps, RuntimeReaper, StackObservation, StepContext } from "../src/runtime/types.js";

export class FakeClock implements Clock {
  constructor(public t = Date.UTC(2026, 9, 8, 12)) {}
  now(): number {
    return this.t;
  }
  advance(ms: number): void {
    this.t += ms;
  }
  /** Sleeping advances fake time and returns at once, so poll loops run instantly. */
  async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw signal.reason;
    this.t += ms;
    await Promise.resolve();
  }
}

/** An in-memory git: worktree → files. Tree ids hash the file set; ship_ignored files fold in. */
export class FakeGit implements Workspace {
  readonly repos = new Map<string, { files: Record<string, string>; ignored: Record<string, string>; head: Record<string, string>; branch: string }>();

  addRepo(root: string, files: Record<string, string>, branch = "feat/login"): void {
    this.repos.set(root, { files: { ...files }, ignored: {}, head: { ...files }, branch });
  }
  write(root: string, path: string, content: string): void {
    this.repos.get(root)!.files[path] = content;
  }
  writeIgnored(root: string, path: string, content: string): void {
    this.repos.get(root)!.ignored[path] = content;
  }
  private repoOf(p: string) {
    const root = [...this.repos.keys()].find((r) => p === r || p.startsWith(`${r}/`));
    if (!root) throw new Error(`${p} is not a git repo`);
    return { root, repo: this.repos.get(root)! };
  }
  async topLevel(cwd: string) {
    return this.repoOf(cwd).root;
  }
  async mainRepo(wt: string) {
    return this.repoOf(wt).root;
  }
  async realpath(p: string) {
    return p;
  }
  /** A build context's tree: the subtree's path under the tree it was cut from. */
  async subtree(_worktree: string, treeId: string, path: string) {
    return path === "." ? treeId : `${treeId}:${path}`;
  }
  private trees = new Map<string, Record<string, string>>();
  async fingerprint(worktree: string, shipIgnored: string[]): Promise<SourceFingerprint> {
    const { repo } = this.repoOf(worktree);
    const files = { ...repo.files };
    for (const f of shipIgnored) if (repo.ignored[f] !== undefined) files[f] = repo.ignored[f]!;
    const treeId = hash(JSON.stringify(Object.entries(files).sort()));
    this.trees.set(treeId, files);
    return { treeId, headSha: hash(JSON.stringify(Object.entries(repo.head).sort())), dirty: JSON.stringify(repo.files) !== JSON.stringify(repo.head), branch: repo.branch };
  }
  async files(_worktree: string, treeId: string) {
    return Object.entries(this.trees.get(treeId) ?? {}).map(([path, c]) => ({ path, bytes: Buffer.byteLength(c) }));
  }
  treeReader(): TreeReader {
    return {
      entries: async (treeId, pathspecs) => {
        const files = this.trees.get(treeId) ?? {};
        const res = pathspecs.map(pathspecRegex);
        return Object.entries(files).filter(([p]) => res.some((r) => r.test(p))).map(([path, c]) => ({ path, mode: "100644", oid: hash(c) }));
      },
    };
  }
  get specFs(): SpecFs {
    return {
      readFile: async (p) => {
        try {
          const { root, repo } = this.repoOf(p);
          const rel = posix.relative(root, p);
          return repo.files[rel] ?? repo.ignored[rel] ?? null;
        } catch {
          return null;
        }
      },
      realpath: async (p) => p,
    };
  }
}

const hash = (s: string) => createHash("sha1").update(s).digest("hex");

/** A scriptable runtime. `fail[method]` returns an error to throw for a given call number (1-based). */
export class FakeRuntime implements Runtime {
  readonly kind: string;
  readonly caps: RuntimeCaps;
  calls: { method: string; args: unknown[] }[] = [];
  hosts = new Map<string, { state: HostObservation["state"]; expiry: number | null; spec: HostSpec }>();
  imageSet = new Set<string>();
  bootExit = 0;
  /** A failed boot's log tail. */
  bootLog = ["service api failed to start"];
  fail: Partial<Record<string, (n: number) => Error | undefined>> = {};
  /** When set, `up` waits for this promise (or the step's abort). */
  hold: { up?: Promise<void>; build?: Promise<void>; provision?: Promise<void> } = {};
  /** ensureHost calls running now, and the most at once. */
  provisioning = 0;
  peakProvisioning = 0;
  /** Overrides for service observations. */
  serviceState: (c: CompiledEnv, bootStartedAt: number) => ServiceObservation[] = defaultServices;
  armsExpiry = true;
  private n: Record<string, number> = {};
  private boots = new Map<string, number>();
  readonly transportRuns: string[][] = [];
  /** Scripted answers for transport commands; undefined falls through to the defaults. */
  transportAnswer: (argv: string[]) => ExecResult | undefined = () => undefined;

  /** Cloud instances the remote fake "manages", for reaper tests. */
  cloud = new Map<string, { id: string; state: string; tags: Record<string, string>; launchedAt: number; stoppedAt?: number }>();
  /** AWS's clock for renewals, when a test sets it apart from envd's. */
  awsNow?: number;
  /** Builder data volumes the remote fake "manages", for the reaper's orphan-volume report. */
  volumes = new Map<string, { id: string; state: string; az: string; sizeGb: number; tags: Record<string, string> }>();
  /** The region's account sweeper as a reap scan reads it; null when this fake doesn't check it (design §12.5). */
  sweeperState: SweeperState | null = null;
  /** This machine's snapshots as a reap scan lists them; null when this fake can't list them (design §12.5, Restore). */
  snapshotList: { id: string; state: string; tags: Record<string, string> }[] | null = null;
  readonly reaper?: RuntimeReaper;

  constructor(private readonly clock: FakeClock, opts: { kind?: string; remote?: boolean } = {}) {
    this.kind = opts.kind ?? "local-compose";
    this.caps = { remote: !!opts.remote, sleep: true, selfExpiry: !!opts.remote, persistentVolumes: true, isolation: opts.remote ? "vm" : "container" };
    if (opts.remote) {
      this.reaper = {
        managed: async () => {
          this.hit("managed");
          return [...this.cloud.values()].filter((i) => i.state !== "terminated").map((i) => ({ ...i }));
        },
        builderVolumes: async () => {
          this.hit("builderVolumes");
          return [...this.volumes.values()].map((v) => ({ ...v }));
        },
        // Writes pixie:expires on the cloud fake from `awsNow`, AWS's clock, which a test may set apart from envd's.
        renew: async (_s, holds) => {
          this.hit("renew", holds);
          const at = this.awsNow ?? this.clock.now();
          const live = [...this.cloud.values()].filter((i) => i.state !== "terminated");
          const envs = holds.envs.filter((h) => live.some((i) => i.tags["pixie:env"] === h.envId)).map((h) => ({ envId: h.envId, until: at + h.remainingMs }));
          for (const e of envs) {
            const hold = String((holds.envs.find((h) => h.envId === e.envId)!.holdMs ?? 0) / 1000);
            for (const i of live) if (i.tags["pixie:env"] === e.envId) Object.assign(i.tags, { "pixie:hold": hold, "pixie:expires": new Date(e.until).toISOString() });
          }
          return { envs, ...(holds.builderRemainingMs !== undefined ? { builderUntil: at + holds.builderRemainingMs } : {}) };
        },
        snapshots: async () => {
          this.hit("snapshots");
          return this.snapshotList?.map((s) => ({ ...s })) ?? null;
        },
        sweeper: async (scope) => {
          this.hit("sweeper", scope);
          return this.sweeperState;
        },
        stop: async (_s, id) => {
          this.cloud.get(id)!.state = "stopped";
          this.cloud.get(id)!.stoppedAt = this.clock.now();
        },
        terminate: async (_s, id) => {
          this.cloud.get(id)!.state = "terminated";
        },
      };
    }
  }

  private hit(method: string, ...args: unknown[]): void {
    this.calls.push({ method, args });
    const n = (this.n[method] = (this.n[method] ?? 0) + 1);
    const err = this.fail[method]?.(n);
    if (err) throw err;
  }
  count(method: string): number {
    return this.calls.filter((c) => c.method === method).length;
  }

  layout(envId: string, worktree: string) {
    return this.caps.remote ? { root: `/srv/pixie/${envId}/src`, compiledDir: `/srv/pixie/${envId}/compiled` } : { root: worktree, compiledDir: `/state/envs/${envId}/compiled` };
  }
  async ensureHost(spec: HostSpec, ctx?: StepContext): Promise<RuntimeHandle> {
    this.hit("ensureHost", spec);
    this.provisioning++;
    this.peakProvisioning = Math.max(this.peakProvisioning, this.provisioning);
    try {
      if (this.hold.provision) await (ctx ? abortable(this.hold.provision, ctx.signal) : this.hold.provision);
    } finally {
      this.provisioning--;
    }
    const id = `host-${spec.envId}`;
    if (!this.hosts.has(id)) this.hosts.set(id, { state: "running", expiry: null, spec });
    if (this.caps.remote && !this.cloud.has(id)) this.cloud.set(id, { id, state: "running", tags: { ...spec.tags, "pixie:project": spec.project }, launchedAt: this.clock.now() });
    return { kind: this.kind, id, project: spec.project };
  }
  async liveHosts(): Promise<string[]> {
    return [...this.hosts.values()].filter((x) => x.state === "running").map((x) => x.spec.envId);
  }
  async inspectHost(h: RuntimeHandle): Promise<HostObservation> {
    const host = this.hosts.get(h.id);
    return host ? { state: host.state, bootstrapped: true, expiryArmedUntil: this.caps.selfExpiry ? host.expiry : null } : { state: "missing", bootstrapped: false, expiryArmedUntil: null };
  }
  async armExpiry(h: RuntimeHandle, until: number): Promise<number | null> {
    this.hit("armExpiry", until);
    const host = this.hosts.get(h.id);
    if (host && this.armsExpiry && this.caps.selfExpiry) host.expiry = until;
    return this.caps.selfExpiry && this.armsExpiry ? until : null;
  }
  async sleepHost(h: RuntimeHandle) {
    this.hit("sleepHost");
    this.hosts.get(h.id)!.state = "stopped";
    const c = this.cloud.get(h.id);
    if (c) Object.assign(c, { state: "stopped", stoppedAt: this.clock.now() });
  }
  async wakeHost(h: RuntimeHandle) {
    this.hit("wakeHost");
    this.hosts.get(h.id)!.state = "running";
  }
  async destroyHost(h: RuntimeHandle) {
    this.hit("destroyHost");
    const host = this.hosts.get(h.id);
    if (host) host.state = "terminated";
  }
  /** The last snapshot syncSource got, as the sync step handed it over. */
  lastSync: SourceSnapshot | null = null;
  async syncSource(_h: RuntimeHandle, src: SourceSnapshot) {
    this.hit("syncSource", src.treeId);
    this.lastSync = src;
    return { treeId: src.treeId, bytes: 1234 };
  }
  async stage(_h: RuntimeHandle, _c: CompiledEnv, secrets: Record<string, string>) {
    this.hit("stage", Object.keys(secrets));
  }
  /** The allow list each boot's compile carried, for the rendered policy check. */
  upPolicies: (CompiledEnv["policy"] | undefined)[] = [];
  /** The services each boot named to compose up; undefined is every service. */
  readonly upServices: (string[] | undefined)[] = [];
  async up(_h: RuntimeHandle, c: CompiledEnv, req: { generation: number; services?: string[] }, ctx: StepContext): Promise<BootTicket> {
    this.hit("up", req.generation);
    this.upServices.push(req.services);
    this.upPolicies.push(c.policy);
    if (this.hold.up) await abortable(this.hold.up, ctx.signal);
    const bootId = `boot-${this.calls.length}`;
    this.boots.set(bootId, this.clock.now());
    return { bootId, generation: req.generation, startedAt: this.clock.now() };
  }
  /** Boots that end as these say, in turn, before bootExit applies again. */
  readonly nextBoots: { exitCode: number; logTail: string[] }[] = [];
  async awaitBoot(_h: RuntimeHandle, t: BootTicket): Promise<BootOutcome> {
    this.hit("awaitBoot", t.bootId);
    this.lastBootStart = t.startedAt;
    const next = this.nextBoots.shift();
    if (next) return { bootId: t.bootId, ...next };
    return { bootId: t.bootId, exitCode: this.bootExit, logTail: this.bootExit ? this.bootLog : [] };
  }
  lastBootStart = 0;
  async stackStatus(_h: RuntimeHandle, c: CompiledEnv): Promise<StackObservation> {
    this.hit("stackStatus");
    return { services: this.serviceState(c, this.lastBootStart) };
  }
  async stopStack() {
    this.hit("stopStack");
  }
  async down() {
    this.hit("down");
  }
  execs: ExecRequest[] = [];
  execResult: (req: ExecRequest) => ExecResult = (req) => ({ code: 0, stdout: `ran ${req.argv.join(" ")}`, stderr: "", truncated: false });
  forwards: { service: string; port: number }[] = [];
  async forwardService(_h: RuntimeHandle, _c: CompiledEnv, service: string, port: number) {
    this.forwards.push({ service, port });
    return { host: "127.0.0.1" as const, port: 40_000 + this.forwards.length };
  }

  async exec(_h: RuntimeHandle, _c: CompiledEnv | null, req: ExecRequest): Promise<ExecResult> {
    this.hit("exec", req.service, req.argv);
    this.execs.push(req);
    return this.execResult(req);
  }
  async *logs(): AsyncIterable<LogLine> {
    yield { at: this.clock.now(), service: "api", line: "listening on 3003" };
    yield { at: this.clock.now(), service: "api", line: "DATABASE_URL=postgres://app:hunter2@db/app" };
  }
  async upstream(): Promise<Upstream> {
    return { host: "127.0.0.1", port: 49152 };
  }
  async transport(): Promise<HostTransport> {
    const runs = this.transportRuns;
    const images = this.imageSet;
    const files = this.files;
    const contents = this.fileContents;
    const hold = this.hold;
    const answer = (a: string[]) => this.transportAnswer(a);
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this;
    return {
      async run(argv, opts) {
        runs.push(argv);
        const scripted = answer(argv);
        if (scripted) return scripted;
        if (argv[0] === "docker" && argv[1] === "compose" && argv.includes("build")) {
          if (hold.build) {
            if (!opts?.signal) await hold.build;
            else await abortable(hold.build, opts.signal).catch(() => void (self.buildAborted = true));
            if (opts?.signal?.aborted) return { code: 130, stdout: "", stderr: "aborted", truncated: false };
          }
          const svcs = argv.slice(argv.indexOf("build") + 1);
          return { code: 0, stdout: `built ${svcs.join(",")}`, stderr: "", truncated: false };
        }
        if (argv[0] === "docker" && argv[1] === "image") {
          images.add(argv[argv.length - 1]!);
          return { code: 0, stdout: `sha256:${hash(argv[argv.length - 1]!)}`, stderr: "", truncated: false };
        }
        if (argv[0] === "test") return { code: files.has(argv[2]!) ? 0 : 1, stdout: "", stderr: "", truncated: false };
        return { code: 0, stdout: "", stderr: "", truncated: false };
      },
      async *stream() {},
      async sync() {
        return { bytes: 0 };
      },
      async detach(script) {
        runs.push(["sh", "-c", script]);
      },
      async writeFile(path, content) {
        files.add(path);
        contents.set(path, content);
      },
      async removeDir() {},
      async forward() {
        return { host: "127.0.0.1", port: 1 };
      },
      async close() {},
    };
  }
  /** Set when a held `docker compose build` was stopped by its step's abort signal. */
  buildAborted = false;
  readonly files = new Set<string>();
  /** What each written file holds, e.g. the overlay start pins images in. */
  readonly fileContents = new Map<string, string>();
  async images(): Promise<Set<string>> {
    return new Set(this.imageSet);
  }
}

function abortable(p: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    p.then(resolve, reject);
  });
}

export function defaultServices(c: CompiledEnv, bootStartedAt: number): ServiceObservation[] {
  const names = new Set([...c.builds.map((b) => b.service), ...c.ready.healthy, ...c.ready.completed, ...c.routes.map((r) => r.service)]);
  return [...names].map((name) => c.ready.completed.includes(name)
    ? { name, state: "exited" as const, exitCode: 0, startedAt: bootStartedAt, image: c.images[name] ?? name }
    : { name, state: "running" as const, health: "healthy" as const, startedAt: bootStartedAt, image: c.images[name] ?? name });
}

export class FakePlugins implements PluginHost {
  calls: string[] = [];
  constructor(public plugin: EnvPlugin | null = null) {}
  get() {
    return this.plugin;
  }
  context() {
    return { secret: async () => "s", log: { info() {}, warn() {}, error() {} }, fetch: globalThis.fetch };
  }
}

export class FakeExposer implements Exposer {
  readonly kind = "local-gateway" as const;
  routes = new Map<string, Route[]>();
  sleeping = new Map<string, boolean>();
  wakeOnRequest = new Map<string, boolean>();
  private cbs: ((id: string) => void)[] = [];
  register(id: string, routes: Route[]) {
    this.routes.set(id, routes);
  }
  unregister(id: string) {
    this.routes.delete(id);
  }
  setSleeping(id: string, s: boolean, wakeOnRequest = false) {
    this.sleeping.set(id, s);
    this.wakeOnRequest.set(id, wakeOnRequest);
  }
  urls(id: string) {
    return Object.fromEntries((this.routes.get(id) ?? []).map((r) => [r.name, `http://${r.hostname}:7480`]));
  }
  onActivity(cb: (id: string) => void) {
    this.cbs.push(cb);
  }
  hit(id: string) {
    for (const cb of this.cbs) cb(id);
  }
}

export const fakeData = (): DataProvider & { provisioned: number; resets: number } => ({
  kind: "migrate",
  provisioned: 0,
  resets: 0,
  async provision(ctx) {
    this.provisioned++;
    return { provider: "migrate", templateVersion: `g${ctx.generation}`, seededAt: ctx.step.now(), outputs: {} };
  },
  async reset(ctx) {
    this.resets++;
    return { provider: "migrate", templateVersion: `g${ctx.generation}`, seededAt: ctx.step.now(), outputs: {} };
  },
  async release() {},
});

export const WT = "/work/shop-feat-login";

export const SPEC = `include: [compose.yaml]
x-env:
  version: 1
  project: shop
  expose:
    web: { service: web, port: 3000 }
    api: { service: api, port: 3003 }
  build:
    api: { paths: ["api/**"] }
    web: { paths: ["web/**"] }
    migrate: { paths: ["api/**"] }
  data:
    postgres: { provider: migrate, migrate_service: migrate }
  secrets:
    STRIPE_KEY: { target: api, required: false }
  hooks:
    after_up: ["api: ./bin/warm"]
  ready:
    completed: [migrate]
    healthy: [api, web]
    probes: [{ route: api, path: /healthz, expect: 200 }]
services:
  web:
    build: { args: { API_URL: "\${ENV_URL_api}" } }
`;

export const COMPOSE = `services:
  web: { build: { context: web } }
  api: { build: { context: api } }
  migrate: { build: { context: api, target: migrate } }
  postgres: { image: postgres:16 }
`;

export interface HarnessOptions {
  remote?: boolean;
  /** The controller's store answers each call only after a turn of the event loop, as a store across a network does. */
  slowStore?: boolean;
  /** The control plane's store in place of the in-memory SQLite one, such as the hosted Postgres store. */
  controlStore?: Store;
  /** Hosted: build requests the relay delivered, for image_build jobs without one. */
  buildRequests?: ExecutorDeps["buildRequests"];
  /** The image API as the hosted control plane runs it: content-free requests with the client's hash, jobs without requests. */
  hostedImages?: boolean;
  /** Hosted: where a verify run's result directory goes once written (the stack's bucket). */
  evidenceSink?: ExecutorDeps["evidenceSink"];
  /** The hosted control plane's controller deps: which executor a job is offered to, and owners' check-ins. */
  hosted?: Pick<ControllerDeps, "offers" | "checkIns" | "sizeHost">;
  limits?: Partial<Limits>;
  /** Limits the controller reads at each decision, laid over `limits`. */
  liveLimits?: () => Partial<Limits>;
  /** Whether a reap scan could find anything, asked before each round's scans. */
  reapDue?: () => Promise<boolean>;
  project?: Partial<ProjectSettings>;
  /** The project as the executor's own settings have it, when they differ from the controller's (a shared executor's tenant defaults). */
  executorProject?: Partial<ProjectSettings>;
  plugin?: EnvPlugin | null;
  probe?: (url: string) => number;
  secrets?: Record<string, string>;
  runners?: import("@pixie/verify").ScenarioRunner[];
  /** The public-tunnel exposer the executor keeps public names registered in (design §9.5). */
  publicExposer?: ExecutorDeps["publicExposer"];
  /** The public exposer's provider state the controller reports (design §9.5). */
  publicState?: () => { connected: boolean; error?: string } | null;
  /** The control plane's pixie.ai domain for an env, and why an account can't have public addresses (design §9.5). */
  pixieDomainOf?: () => string | null;
  publicReason?: () => { reason: "plan" | "not_signed_in"; hint: string } | null;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  /** Posts a run's commit statuses: the harness hands it the manifest from the run's result directory. */
  reportStatuses?: (envKey: string, manifest: VerifyManifestLike, bundlePath: string) => Promise<string[]>;
  /** The migrate provider to run instead of the counting fake, e.g. the real MigrateProvider. */
  migrate?: DataProvider;
  /** Data providers' outputs the compiler needs before the first boot (the daemon wires each provider's plannedOutputs). */
  plannedData?: CompilerDeps["plannedData"];
  /** A real workspace and its worktree in place of the in-memory FakeGit and WT, e.g. GitWorkspace on a git repository. */
  workspace?: Workspace & { subtree(worktree: string, treeId: string, path: string): Promise<string>; treeReader(worktree: string): TreeReader };
  worktree?: string;
  /** How often the executor heartbeats a running job's lease on its own (default 5 ms). */
  heartbeatMs?: number;
  /** How often the executor checks a starting host's self-stop timer (the executor's own default when unset). */
  rearmMs?: number;
  /** How many jobs the executor's own loop runs at once (default 4). */
  maxParallel?: number;
  /** registries.ecr.env_prefix, the prefix environments' images go under. */
  envImagePrefix?: string;
  /** More projects next to `shop`; the harness returns the list, so a test can change the configuration. */
  extraProjects?: ProjectSettings[];
  /** The executor's own limits (operator profile), apart from the control plane's. */
  executorLimits?: { maxActiveEnvs: number; maxLocalEnvs: number };
  /** This machine's free memory in bytes, for the control plane's free-memory guard. */
  freeMem?: () => number;
  /** builders.<region>: how long the control plane holds each region's builder, abandon_days (design §12.5). */
  builders?: Record<string, { holdMs: number }>;
  /** The image API's settings; the executor's local builder is the harness's FakeImageBuilder. */
  images?: {
    registry?: string; prefixes?: string[]; maxParallelBuilds?: number; memoryGb?: number;
    /** builders.<region>: each region's builder VM is the harness's second FakeImageBuilder, `vmBuilder`. */
    builders?: Record<string, { maxParallelBuilds: number; instanceType: string }>;
  };
}

/**
 * The local builder's stand-in. Each build ends as `next(payload)` says (built by default), at once,
 * or when the test calls release(buildId); a cancel ends a held build as cancelled.
 */
export class FakeImageBuilder {
  readonly builds: JobPayloads["image_build"][] = [];
  readonly held = new Set<string>();
  private readonly waiting = new Map<string, () => void>();
  /** Manifest digests the registry or Docker still holds. */
  readonly present = new Set<string>();
  next: (p: JobPayloads["image_build"]) => Partial<BuildEnded> = () => ({});
  readonly services = { stop: async () => true };
  stops = 0;

  async stop(): Promise<boolean> {
    this.stops++;
    return true;
  }

  async stopService(): Promise<boolean> {
    return true;
  }

  /** Holds every build, as held does one key's. */
  holdAll = false;

  async build(p: JobPayloads["image_build"], ctx: StepContext): Promise<BuildEnded> {
    this.builds.push(p);
    if (this.holdAll || this.held.has(p.request.key ?? (("load" in p.request.output && p.request.output.load.ref) || ""))) {
      await new Promise<void>((resolve) => {
        this.waiting.set(p.buildId, resolve);
        ctx.signal.addEventListener("abort", () => resolve());
      });
      if (ctx.signal.aborted) return { outcome: "cancelled", reason: "caller", startedAt: 1, endedAt: 2 };
    }
    // The manifest's digest and the image config's differ, as a registry's do: a pin must name the manifest's.
    const digest = `sha256:${createHash("sha256").update(p.buildId).digest("hex")}`;
    const config = `sha256:${createHash("sha256").update(`${p.buildId}:config`).digest("hex")}`;
    const out: BuildEnded = { outcome: "built", reason: "built", manifestDigest: digest, configDigest: config, startedAt: 1, endedAt: 2, ...this.next(p) };
    if (out.outcome === "built" && !("discard" in p.request.output)) this.present.add(out.manifestDigest!);
    if (out.outcome !== "built") delete out.manifestDigest;
    return out;
  }

  release(buildId: string): void {
    this.waiting.get(buildId)?.();
  }

  async content(buildId: string) {
    return { logTail: [`#1 building ${buildId}`], logBytes: 20, builderVersion: "fake" };
  }

  async log(buildId: string, req: { fromByte?: number }) {
    const data = `#1 building ${buildId}\n`.slice(req.fromByte ?? 0);
    return { data, nextByte: (req.fromByte ?? 0) + data.length, done: true };
  }

  async check(images: { manifestDigest: string }[], readFiles?: { path: string }[]) {
    return images.map((i) => ({ present: this.present.has(i.manifestDigest), ...(readFiles ? { files: Object.fromEntries(readFiles.map((f) => [f.path, `read ${f.path}`])) } : {}) }));
  }

  async status(counts: { running: number; queued: number }) {
    return { state: "running" as const, ...counts, services: [] };
  }
}

/** The registry a remote harness's builds push to. */
export const HARNESS_REGISTRY = "123456789012.dkr.ecr.us-west-2.amazonaws.com";

/** The real controller, executor, builder and API around fakes, on an in-memory SQLite store. */
export function harness(opts: HarnessOptions = {}) {
  const clock = new FakeClock();
  const git = new FakeGit();
  git.addRepo(WT, { "compose.env.yaml": SPEC, "compose.yaml": COMPOSE, "api/index.ts": "v1", "api/Dockerfile": "FROM node", "web/page.tsx": "v1", "web/Dockerfile": "FROM node" });
  const runtimeKind = opts.remote ? "ec2" : "local-compose";
  // An env on EC2 builds on its region's builder VM and pulls from the registry, so a remote harness has both.
  const imageOpts = opts.images ?? (opts.remote ? { registry: HARNESS_REGISTRY, builders: { "us-west-2": { maxParallelBuilds: 2, instanceType: "m7i.4xlarge" } } } : undefined);
  const runtime = new FakeRuntime(clock, { kind: runtimeKind, remote: opts.remote });
  // With a builder and only local projects, envd still has the EC2 runtime, whose reaper renews the builder's hold.
  const ec2 = !opts.remote && opts.builders ? new FakeRuntime(clock, { kind: "ec2", remote: true }) : null;
  const store = new SqliteStore(":memory:");
  /** The control plane's view of the store: one adapter, so every part takes turns on its transactions. */
  const controlStore = opts.controlStore ?? (opts.slowStore ? slowStore(sqliteStore(store)) : sqliteStore(store));
  const exposer = new FakeExposer();
  const project: ProjectSettings = {
    name: "shop", repo: opts.worktree ?? WT, runtimes: { default: runtimeKind, allowed: [runtimeKind], params: opts.remote ? { ec2: { instance_type: "m7i.2xlarge", region: "us-west-2" } } : {} },
    secrets: { STRIPE_KEY: "env:STRIPE_KEY" }, allow: [], lifecycle: DEFAULT_LIFECYCLE_LIMITS, ...opts.project,
  };
  const projects = [...(opts.extraProjects ?? [])];
  const executorProject = opts.executorProject ? { ...project, ...opts.executorProject } : project;
  const plugins = new FakePlugins(opts.plugin ?? null);
  const data = fakeData();
  let executor: Executor;
  const imageBuilder = new FakeImageBuilder();
  const vmBuilder = new FakeImageBuilder();
  let ctl: Controller | null = null;
  const images = new ImageService({
    store: controlStore, clock, rpc: { buildContent: (id, rg) => executor.buildContent(id, rg), buildLog: (id, r, rg) => executor.buildLog(id, r, rg), imageCheck: (rg, i, f) => executor.imageCheck(rg, i, f),
      builderStatus: (rg, c) => executor.builderStatus(rg, c), builderStop: (rg) => executor.builderStop(rg), builderServiceStop: (rg, p, n) => executor.builderServiceStop(rg, p, n) },
    config: { ...(imageOpts?.registry ? { registry: imageOpts.registry } : {}), prefixes: imageOpts?.prefixes ?? ["pixie/", "rbb/"], maxParallelBuilds: imageOpts?.maxParallelBuilds ?? 3,
      projects: () => [project, ...projects], machineId: "m1", ...(imageOpts?.builders ? { builders: imageOpts.builders } : {}) },
    memoryGb: () => imageOpts?.memoryGb ?? 64, onEnqueued: () => ctl?.emit("enqueued"), ownsRepo: async (p, repo) => repo === p.repo,
    ...(opts.hostedImages ? { hosted: true } : {}),
  });
  const stateDir = mkdtempSync(join(tmpdir(), "pixie-h-"));
  // The workspace the harness reads worktrees through: the in-memory FakeGit, or a real one on a git repository.
  const ws = opts.workspace ?? git;
  const sources = new WorktreeSourceStore(ws);
  const evidence = new EvidenceDir(join(stateDir, "evidence"));
  const runtimesByKind: Record<string, Runtime> = { [runtimeKind]: runtime, ...(ec2 ? { ec2 } : {}) };
  const layout = (rt: string, id: string, wt: string) => runtimesByKind[rt]!.layout(id, wt);
  const compiler = new EnvCompiler({
    projects: () => [executorProject, ...projects], sources, specFs: ws.specFs, treeReader: (wt) => ws.treeReader(wt), layout,
    envsDir: join(stateDir, "envs"), envImagePrefix: opts.envImagePrefix ?? "pixie/",
    ...(opts.plannedData ? { plannedData: opts.plannedData } : {}),
  });
  const inputs = new StepInputs({ compiler, projects: () => [executorProject, ...projects], specFs: ws.specFs, layout });
  const controller = new Controller({
    store: controlStore, clock, sources, ...(opts.publicState ? { publicState: opts.publicState } : {}), ...(opts.pixieDomainOf ? { pixieDomainOf: opts.pixieDomainOf } : {}), ...(opts.publicReason ? { publicReason: opts.publicReason } : {}),
    config: {
      gateway: { port: 7480, domain: "localhost" }, limits: { ...DEFAULT_LIMITS, ...opts.limits }, machineId: "m1", owner: "alice", projects: () => [project, ...projects],
      ...(opts.envImagePrefix ? { envImagePrefix: opts.envImagePrefix } : {}),
      ...(opts.builders ? { builders: opts.builders } : {}),
    },
    runtimes: Object.fromEntries([runtime, ...(ec2 ? [ec2] : [])].map((r) => [r.kind, { caps: r.caps, reaps: !!r.reaper, paths: (id: string, wt: string) => r.layout(id, wt) }])),
    rpc: {
      exec: (...a) => executor.exec(...a), logs: (...a) => executor.logs(...a), upstream: (...a) => executor.upstream(...a),
      scenarios: (...a) => executor.scenarios(...a), sqlDefaults: (...a) => executor.sqlDefaults(...a), forward: (...a) => executor.forward(...a),
    },
    backoffBaseMs: 1_000,
    ...(opts.liveLimits ? { limits: opts.liveLimits } : {}),
    ...(opts.reapDue ? { reapDue: opts.reapDue } : {}),
    ...(opts.freeMem ? { freeMem: opts.freeMem } : {}),
    ...(opts.reportStatuses ? { reportStatuses: (key: string, runId: string) => opts.reportStatuses!(key, evidence.manifest(runId) as VerifyManifestLike, evidence.bundlePath(runId)) } : {}),
    images,
    ...opts.hosted,
  });
  ctl = controller;
  const probeLog: string[] = [];
  // Hosted, the executor role's own records: the request stays with it, and the registry is what vmBuilder still holds.
  const hostedRequests = new BuildRequestStore(join(stateDir, "build-requests"));
  const ownRequests = new Map<string, BuildRequest>();
  const keepingRequests = (r: EnvImageRecords): EnvImageRecords => Object.assign(Object.create(r) as EnvImageRecords, {
    request: (envId: string, generation: number, req: BuildRequest) => {
      ownRequests.set(requestHash(req), req);
      return r.request(envId, generation, req);
    },
  });
  const envRecords = new EnvImageRecords({ images, store: controlStore });
  const records = opts.hostedImages ? hostedRecords(envRecords, hostedRequests, async (_repo, _tag, digest) => vmBuilder.present.has(digest)) : keepingRequests(envRecords);
  const executorDeps = (): ExecutorDeps => ({
    source: controller, agentId: "agent-1", directory: controller, runtimes: runtimesByKind, inputs, compiler,
    builder: new ImageApiBuilder({ records, trees: ws }), data: { migrate: opts.migrate ?? data },
    evidenceDir: join(stateDir, "evidence"), verifyClock: clock, ...(opts.evidenceSink ? { evidenceSink: opts.evidenceSink } : {}),
    ...(opts.executorLimits ? { limits: { ...opts.executorLimits, machineId: "m1" } } : {}),
    ...(opts.runners ? { runners: opts.runners } : {}), ...(opts.fetch ? { fetch: opts.fetch } : {}), ...(opts.publicExposer ? { publicExposer: opts.publicExposer } : {}),
    plugins, heartbeatMs: opts.heartbeatMs ?? 5, ...(opts.rearmMs ? { rearmMs: opts.rearmMs } : {}), images: imageBuilder as unknown as LocalImageBuilder, buildRequests: opts.buildRequests ?? (opts.hostedImages ? hostedRequests : { get: (h: string) => ownRequests.get(h) ?? null }), ...(opts.maxParallel ? { maxParallel: opts.maxParallel } : {}),
    builders: (region) => (imageOpts?.builders?.[region] ? vmBuilder as unknown as VmImageBuilder : null), secrets: async (ref) => (opts.secrets ?? {})[ref.replace(/^env:/, "")] ?? null, clock, pollMs: 1_000,
    probe: async (url) => {
      probeLog.push(url);
      return opts.probe ? opts.probe(url) : 200;
    },
  });
  executor = new Executor(executorDeps());
  const worktrees = new WorktreeIndex(store.db, () => clock.now());
  const localProjects = new LocalProjects({
    workspace: ws, projects: () => [project, ...projects], machineId: "m1", runtimes: Object.keys(runtimesByKind), sources, worktrees,
    evidence,
    resolveSecret: async (ref) => (opts.secrets ?? {})[ref.replace(/^env:/, "")] ?? null,
    plugins,
  });
  /** env_up as the local API runs it: the worktree becomes metadata, then the control plane decides (design §5.12). */
  const local = Object.assign(localProjects, {
    up: async (principal: string, req: { worktree?: string; name?: string; project?: string; runtime?: string; hold?: string; public?: boolean; services?: string[] }, guard?: Parameters<Controller["up"]>[2]) =>
      controller.up(principal, await localProjects.prepareUp(req), guard),
  });
  const control = new InProcessControl({ controller, store: controlStore, clock, images, projects: () => [project, ...projects], executorId: "agent-1" });
  const api = new Api({ control, tokens: store, rpc: executor, clock, local });
  // The local API's gateway side follows the control plane's events; a drain waits until it has applied them all.
  const gatewayRoutes = new GatewayRoutes({ control, exposer, rpc: executor, clock });
  gatewayRoutes.start();
  const drain = executor.drain.bind(executor);
  executor.drain = async (...a: Parameters<typeof drain>) => {
    const kinds = await drain(...a);
    await gatewayRoutes.until((store.db.prepare("SELECT coalesce(max(id), 0) AS n FROM events").get() as { n: number }).n);
    return kinds;
  };
  /** env_status as the local API answers it: `behind` against the tree the worktree holds now. */
  const liveStatus = async (envId: string) => {
    const e = store.getEnv(envId)!;
    const tree = e.phase === "destroyed" ? null : await localProjects.currentTree(e.env_key, e.observed.summary?.shipIgnored ?? []);
    return controller.status(envId, tree ?? undefined);
  };
  const admin = api.authenticate(api.mint({ principal: "user:alice", envs: "all", verbs: "admin" }).token);
  /** The executor's compile of an env's newest synced generation (design §5.4): the control plane holds none. */
  const compiled = (envId: string): CompiledEnv => {
    const dir = join(stateDir, "envs", envId, "generations");
    const latest = readdirSync(dir).map((f) => Number(f.replace(/\.json$/, ""))).filter(Number.isFinite).sort((a, b) => b - a)[0];
    return JSON.parse(readFileSync(join(dir, `${latest}.json`), "utf8")) as CompiledEnv;
  };
  /** An executor that has run no job, as a replacement one is (design §5.5). */
  const freshExecutor = () => new Executor({ ...executorDeps(), agentId: "agent-2" });
  return { freshExecutor, clock, git, runtime, ec2, store, controlStore, control, gatewayRoutes, exposer, controller, local, worktrees, liveStatus, executor, api, admin, plugins, data, probeLog, project, projects, stateDir, images, imageBuilder, vmBuilder, compiled, sources };
}

/** A store whose every answer waits a turn of the event loop, so a caller that doesn't await it sees nothing. */
export function slowStore(s: Store): Store {
  const wrap = (x: Store): Store => new Proxy(x, {
    get: (t, k) => {
      const f = (t as unknown as Record<PropertyKey, unknown>)[k];
      if (typeof f !== "function") return f;
      if (k === "tx") return (fn: (i: Store) => Promise<unknown>) => t.tx((i) => fn(wrap(i)));
      return async (...a: unknown[]) => {
        await new Promise((r) => setImmediate(r));
        return (f as (...x: unknown[]) => unknown).apply(t, a);
      };
    },
  });
  return wrap(s);
}

/** Jobs of each kind run so far, oldest first. */
export function jobKinds(store: SqliteStore, envId: string): string[] {
  return (store.db.prepare("SELECT kind, state FROM jobs WHERE env_id = ? ORDER BY created_at, rowid").all(envId) as { kind: string; state: string }[])
    .map((j) => (j.state === "succeeded" ? j.kind : `${j.kind}:${j.state}`));
}

export { jobError };

/** A public-tunnel exposer that records what the executor registers (design §9.5). */
export class FakePublicExposer {
  readonly names = new Map<string, { route: string; hostname: string }[]>();
  readonly sleeping = new Map<string, boolean>();
  register(envId: string, names: { route: string; hostname: string }[]): void {
    this.names.set(envId, names);
  }
  unregister(envId: string): void {
    this.names.delete(envId);
    this.sleeping.delete(envId);
  }
  setSleeping(envId: string, sleeping: boolean): void {
    this.sleeping.set(envId, sleeping);
  }
}
