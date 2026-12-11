/**
 * A run of one case and the parts that make it (docs/ouroboros/implementation.md, section 12.5):
 * the record a run leaves, the runner that runs a case's block, the target it runs against and the
 * folder that holds its evidence.
 */
import type { BlockerKind, CaseDef, Level, Mode, TargetKind } from "./case.js";
import type { Clock } from "./types.js";

export type RunVerdict = "pass" | "fail" | "flaky" | "error" | "blocked";
export const RUN_VERDICTS: readonly RunVerdict[] = ["pass", "fail", "flaky", "error", "blocked"];
export type EvidenceKind = "log" | "exchange" | "clip" | "trace" | "screenshot" | "timeline"
  | "report" | "numbers" | "profile" | "account" | "file";
export const RUN_SCHEMA = "ouroboros/run@1";

export interface EvidenceCheck { name: string; ok: boolean; detail?: string }
export interface EvidenceFile {
  kind: EvidenceKind;
  /** Relative to the run's folder. */
  path: string;
  /** Whether the proof step uploads it. */
  publish: boolean;
  checks: EvidenceCheck[];
}
export interface StepRecord {
  id: string;
  role: "setup" | "action" | "expectation" | "never";
  status: "ok" | "failed" | "skipped";
  expected?: string;
  seen?: string;
  /** The ISO time the runner read what it saw. */
  at?: string;
  tookMs?: number;
  allowedMs?: number;
}
export interface RunBefore { counts: boolean; on: "base" | "environment" | "broken"; how?: string; why?: string }
export interface RunRecord {
  schema: typeof RUN_SCHEMA;
  /** `r-<8 hex>`. */
  id: string;
  case: string;
  defHash: string;
  /** HEAD when it ran. */
  commit: string;
  /** The tree it ran on, working changes included. */
  tree: string;
  /** The proof fingerprint of that tree against the base. */
  fingerprint: string;
  /** The merge base with the branch the work targets. */
  base: string;
  target: { name: string; kind: TargetKind };
  settings: Record<string, string | number | boolean>;
  verdict: RunVerdict;
  /** The level it ran at. */
  level: Level;
  /** For a sampled runner, pooled per item. */
  samples?: { item: string; passed: number; of: number }[];
  /** Set when the run was asked for fewer samples than the case declares, so it never counts as an after. */
  samplesCap?: number;
  /** Why an `error` says nothing about the product: the runner hit its timeout, or waited too long for a lock. */
  void?: "timeout" | "lock";
  /** Set when the run ran the case's broken version: the definition it ran on, and how the broken version ended. */
  teeth?: RunTeeth;
  /** The number a `bench` or `profile` run read and held to its budget, the median of its samples. */
  measured?: number;
  failedStep?: string;
  steps: StepRecord[];
  evidence: EvidenceFile[];
  blocked?: { kind: BlockerKind; detail: string };
  before?: RunBefore;
  /** One line for the Proof row, such as "Fails, with total 40.00". */
  summary: string;
  startedAt: string;
  finishedAt: string;
}
/** The broken version a run ran: `fails` as it must, or `passes`, which the `report` check turns into an `error`. */
export interface RunTeeth { defHash: string; broken: "fails" | "passes" }
export interface RunnerResult {
  verdict: "pass" | "fail" | "error";
  failedStep?: string;
  steps: StepRecord[];
  summary: string;
  /** Set on an `error` the runner's own timeout ended. */
  void?: "timeout" | "lock";
  /** For a sampled runner, pooled per item. */
  samples?: { item: string; passed: number; of: number }[];
  /** Set when the runner ran the case's broken version. */
  teeth?: Pick<RunTeeth, "broken">;
  /** The number a `bench` or `profile` run held to its budget. */
  measured?: number;
  /** For each clip the runner kept, what the clip checks hold it to. */
  clips?: ClipFacts[];
}
/** What a clip is held to: the profile's proof fields, and the ffmpeg to measure with. */
export interface ClipRules {
  /** A clip smaller than this is a failed capture. */
  minBytes: number;
  /** The shortest hold after an action, in milliseconds. */
  dwellMs: number;
  /** The longest still, in milliseconds. */
  maxDwellMs: number;
  /** How far before the end the frame is that must come after the last assertion held. */
  endframeSeconds: number;
  /** The ffmpeg to measure with; default `ffmpeg` on PATH, then Playwright's. */
  ffmpeg?: string;
}
export const DEFAULT_CLIP_RULES: ClipRules = { minBytes: 50_000, dwellMs: 3000, maxDwellMs: 5000, endframeSeconds: 1.5 };
/** What the runner knows of the page a clip recorded, which the clip checks read. Times are epoch milliseconds. */
export interface ClipFacts {
  /** The clip's path in the run's folder. */
  path: string;
  rules: ClipRules;
  /** When the page opened and closed. */
  startMs: number;
  endMs: number;
  /** How many actions the page took, each of which must be followed by a hold. */
  actions: number;
  /** When the last assertion held; absent when none did. */
  lastAssertionMs?: number;
  /** The hold the runner adds after the last step, which the last still may also take. */
  endHoldMs: number;
  /** The case's `claim_on_screen`: no assertion reads the claim, so the recording judge must. */
  claimOnScreen: boolean;
  onScreen?: { verdict: "yes" | "no"; why: string };
}
export interface RunContext {
  timeoutMs: number;
  signal: AbortSignal;
  clock: Clock;
  drivers: Map<string, Driver>;
  /** `{out}` and every value an earlier step or request saved. */
  vars: Record<string, string>;
  outDir: string;
  /** Asks a judge with no tools; the engine answers it. */
  judge(brief: string, files: string[]): Promise<{ verdict: "yes" | "no"; why: string }>;
  /** The samples asked for, when fewer than the case declares; a sampled runner runs this many. */
  samples?: number;
  /** Whether a runner with a broken version runs it this time (run-case.ts, `teethDue`). */
  teeth: boolean;
  /** The before run's number and target, which `budget.max_regression` is measured against. */
  baseline?: { value: number; target: string };
  /** Set by the timeline runner for a driver's call: the step, when it began on `clock`, and the evidence kinds it captures. */
  step?: StepContext;
}
export interface StepContext { id: string; since: number; capture: EvidenceKind[] }
export interface CaseRunner {
  readonly name: string;
  readonly modes: Mode[];
  /** Names `ob tools ensure` installs, such as "chromium". */
  readonly tools?: string[];
  /** True for a runner whose block declares samples, which `--samples` cuts down. */
  readonly sampled?: boolean;
  run(c: CaseDef, t: RunTarget, out: RunEvidence, ctx: RunContext): Promise<RunnerResult>;
}
export interface Observation { ok: boolean; seen: string; at: string; value?: unknown; evidence?: { kind: EvidenceKind; path: string }[] }
export interface Driver {
  readonly name: string;
  /** Names `ob tools ensure` installs before a case whose steps call this driver. */
  readonly tools?: string[];
  /** What a call takes as an action and as an observation, for an agent that picks its own calls; a side it leaves out is one it does not offer. */
  readonly about?: { act?: string; observe?: string };
  act(call: unknown, t: RunTarget, out: RunEvidence, ctx: RunContext): Promise<Observation>;
  observe(call: unknown, t: RunTarget, out: RunEvidence, ctx: RunContext): Promise<Observation>;
  /** Ends what the driver kept open for the run whose folder this is, such as a browser page. */
  finish?(out: RunEvidence): Promise<void>;
}
export interface ExecOptions { service?: string; cwd?: string; env?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal }
export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  /** The command ran past its timeout and was killed. */
  timedOut?: boolean;
  /** The command could not be started at all, such as a program that is not installed. */
  notStarted?: string;
}
export interface RunTarget {
  name: string;
  kind: TargetKind;
  /** The checkout the case's paths resolve against. */
  root: string;
  urls: Record<string, string>;
  /** Starts what the target needs before the runner acts, and throws when it never becomes ready. */
  start?(signal: AbortSignal): Promise<void>;
  exec(argv: string[], opts?: ExecOptions): Promise<ExecResult>;
  logs(since: Date, until: Date): Promise<Record<string, string>>;
  stop(): Promise<void>;
}
/** The run's folder; distinct from the scenario `EvidenceWriter` of types.ts. */
export interface RunEvidence {
  readonly dir: string;
  /** Returns the path relative to `dir`. */
  write(kind: EvidenceKind, name: string, data: string | Uint8Array, publish?: boolean): string;
  /** A file the target wrote, copied in. */
  adopt(kind: EvidenceKind, path: string, publish?: boolean): string;
  /** A file the target wrote straight into the folder, such as one under `{out}`, kept where it is. */
  claim(kind: EvidenceKind, name: string, publish?: boolean): string;
}
export interface Registry { runners: Map<string, CaseRunner>; drivers: Map<string, Driver> }
