/** I6 Runtime (design §5.6): every way of acting on the machine an env runs on. */
import type { CompiledEnv } from "@pixie/env-spec";
import type { HoldRenewal, JobEvent, JobPayloads } from "../protocol/jobs.js";
import type {
  ExecRequest, ExecResult, HostObservation, HostSpec, LogLine, LogsRequest, Peak, RuntimeHandle, ServiceObservation, SourceSnapshot, SweeperState, Upstream,
} from "../protocol/types.js";
import type { PluginHost } from "../plugins/api.js";

export type { HostObservation, HostSpec, RuntimeHandle, SourceSnapshot };

export interface RuntimeCaps {
  remote: boolean;
  sleep: boolean;
  selfExpiry: boolean;
  persistentVolumes: boolean;
  isolation: "container" | "vm";
}

export interface BootTicket {
  bootId: string;
  generation: number;
  startedAt: number;
  /** Where the boot writes its exit code on the host, for runtimes that use a marker file. */
  marker?: string;
}
export interface BootOutcome { bootId: string; exitCode: number; logTail: string[] }
export interface StackObservation { services: ServiceObservation[] }

/** Secret values resolved by the executor, by name. Never logged. */
export type ResolvedSecrets = Record<string, string>;

/** Given to every step: logging, cancellation, lease heartbeats (I4) and plugin hooks (I10). */
export interface StepContext {
  log(e: Omit<JobEvent, "at"> & { at?: number }): void;
  signal: AbortSignal;
  heartbeat(): Promise<void>;
  plugins: PluginHost;
  now(): number;
}

/** Below the adapters: how a runtime reaches its host. */
export interface HostTransport {
  /** `signal` kills the command when it aborts, e.g. a build whose job was cancelled by env_down. */
  run(argv: string[], opts?: { stdin?: string; timeoutMs?: number; cwd?: string; env?: Record<string, string>; signal?: AbortSignal }): Promise<ExecResult>;
  stream(argv: string[], signal: AbortSignal): AsyncIterable<string>;
  sync(src: SourceSnapshot, remoteDir: string): Promise<{ bytes: number }>;
  /** Starts `script` under sh, detached from this process and its connection, output appended to `logFile`. */
  detach(script: string, logFile: string): Promise<void>;
  writeFile(path: string, content: string, mode?: number): Promise<void>;
  removeDir(path: string): Promise<void>;
  /** A loopback port on this machine that reaches `remoteHost:remotePort` as the host sees it (127.0.0.1 by default). */
  forward(remotePort: number, remoteHost?: string): Promise<Upstream>;
  close(): Promise<void>;
}

export interface Runtime {
  readonly kind: string;
  readonly caps: RuntimeCaps;

  // Host lifecycle
  ensureHost(spec: HostSpec, ctx: StepContext): Promise<RuntimeHandle>;
  inspectHost(h: RuntimeHandle): Promise<HostObservation>;
  /** Returns the time it is armed until, or null when the runtime has no self-expiry. */
  armExpiry(h: RuntimeHandle, until: number): Promise<number | null>;
  sleepHost(h: RuntimeHandle, ctx: StepContext): Promise<void>;
  /** What a VM used since it booted; absent where the env has no VM of its own. */
  peak?(h: RuntimeHandle): Promise<Peak>;
  wakeHost(h: RuntimeHandle, ctx: StepContext): Promise<void>;
  destroyHost(h: RuntimeHandle, ctx: StepContext): Promise<void>;

  // Stack
  /** Where an env's stack root and compiled files live on its host. Static per runtime kind. */
  layout(envId: string, worktree: string): { root: string; compiledDir: string };
  syncSource(h: RuntimeHandle, src: SourceSnapshot, ctx: StepContext): Promise<{ treeId: string; bytes: number }>;
  stage(h: RuntimeHandle, compiled: CompiledEnv, secrets: ResolvedSecrets): Promise<void>;
  up(h: RuntimeHandle, compiled: CompiledEnv, req: { services?: string[]; generation: number }, ctx: StepContext): Promise<BootTicket>;
  /** Waits for the boot marker of this ticket. Never probes ports. */
  awaitBoot(h: RuntimeHandle, t: BootTicket, timeoutMs: number, ctx: StepContext): Promise<BootOutcome>;
  stackStatus(h: RuntimeHandle, compiled: CompiledEnv): Promise<StackObservation>;
  stopStack(h: RuntimeHandle, compiled: CompiledEnv): Promise<void>;
  down(h: RuntimeHandle, compiled: CompiledEnv | null, opts: { volumes: boolean | string[] }, ctx: StepContext): Promise<void>;

  // Used by I5, I7 and I8
  exec(h: RuntimeHandle, compiled: CompiledEnv | null, req: ExecRequest): Promise<ExecResult>;
  /** `pixie-env forward`: a loopback port on this machine reaching a service's port inside the stack, for a tcp route. */
  forwardService?(h: RuntimeHandle, compiled: CompiledEnv, service: string, port: number): Promise<Upstream>;
  logs(h: RuntimeHandle, compiled: CompiledEnv | null, req: LogsRequest): AsyncIterable<LogLine>;
  upstream(h: RuntimeHandle): Promise<Upstream>;
  transport(h: RuntimeHandle): Promise<HostTransport>;
  /** Image refs present on the host, for the build plan. */
  images(h: RuntimeHandle): Promise<Set<string>>;
  /** Cloud resources this machine manages, for the reaper. Only remote runtimes have it. */
  reaper?: RuntimeReaper;
  /**
   * The envs whose hosts are running on this runtime for machine `machineId`, as the runtime itself
   * sees them, for the executor's own limits (design §8.5). `spec` says where to look (its region).
   */
  liveHosts?(spec: HostSpec, machineId: string): Promise<string[]>;
}

export interface ManagedResource { id: string; state: string; tags: Record<string, string>; launchedAt: number; stoppedAt?: number }

/** A snapshot of this machine's, such as the one the account sweeper took of a lost environment's disk. */
export interface ManagedSnapshot { id: string; state: string; tags: Record<string, string> }

export interface ManagedVolume { id: string; state: string; az: string; sizeGb: number; tags: Record<string, string>; attachedTo?: string }

export interface RuntimeReaper {
  managed(scope: { region: string; machineId: string; tenant?: string }): Promise<ManagedResource[]>;
  /** Writes each held env's and the builder's pixie:expires, AWS's time plus the remaining hold, and pixie:hold, the hold's length. */
  renew?(scope: { region: string; machineId: string; tenant?: string }, holds: NonNullable<JobPayloads["reap_scan"]["holds"]>): Promise<HoldRenewal>;
  /** The region's account sweeper, from /pixie/sweeper/last-run (design §12.5); null when this envd doesn't check it. */
  sweeper?(scope: { region: string }): Promise<SweeperState | null>;
  /** This machine's snapshots (design §12.5, Restore); null when this runtime can't list them. */
  snapshots?(scope: { region: string; machineId: string; tenant?: string }): Promise<ManagedSnapshot[] | null>;
  /** This machine's builder data volumes (tagged pixie:role=builder), which hold the build cache. */
  builderVolumes?(scope: { region: string; machineId: string; tenant?: string }): Promise<ManagedVolume[]>;
  stop(scope: { region: string }, id: string): Promise<void>;
  terminate(scope: { region: string }, id: string): Promise<void>;
}

/**
 * Key files kept outside the machine (design §13.5, ACX-4): on the account executor, Secrets Manager under
 * `pixie-env/<executor id>/<name>`, so a replacement instance finds every environment's and the builder's SSH keys,
 * and its own relay and TLS keys, without enrolling again. Each secret holds a directory's named files.
 */
export interface SecretFiles {
  /** Writes the files the secret holds into `dir` (0600), leaving files already there; false when there's no secret. */
  restore(name: string, dir: string): Promise<boolean>;
  /** Stores `files` of `dir` as the secret, replacing what it held. */
  save(name: string, dir: string, files: string[]): Promise<void>;
  remove(name: string): Promise<void>;
}
