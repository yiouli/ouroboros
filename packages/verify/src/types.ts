/** I11 Verification (design §5.11). @pixie/verify depends on nothing in envd, so CI can use it too. */

export type Verdict = "pass" | "fail" | "flaky" | "error";

export interface EnvFingerprint {
  headSha: string;
  treeId: string;
  dirty: boolean;
  specDigest: string;
  images: Record<string, string>;
  data: Record<string, { provider: string; templateVersion: string }>;
}

export interface DataStateLike { provider: string; templateVersion: string; seededAt: number; outputs: Record<string, string> }

/**
 * A command to run with the worktree as its working directory. `@WORK@` in argv and env stands for a
 * scratch directory outside the worktree (so nothing changes the worktree's tree id), where `files`
 * are placed and from whose `artifacts/` subdirectory the results are collected.
 */
export interface IsolatedRun {
  argv: string[];
  env: Record<string, string>;
  /** Files to place in the work dir before running, e.g. a generated config. */
  files?: Record<string, string>;
  timeoutMs: number;
}

export const WORK = "@WORK@";

export function resolveWork(run: IsolatedRun, work: string): IsolatedRun {
  const r = (s: string) => s.split(WORK).join(work);
  return { ...run, argv: run.argv.map(r), env: Object.fromEntries(Object.entries(run.env).map(([k, v]) => [k, r(v)])) };
}

export interface IsolatedResult {
  code: number;
  stdout: string;
  stderr: string;
  /** Files the run left in its artifacts dir, copied back: relative path → content. */
  artifacts: Record<string, Buffer>;
}

/** Everything a runner may need from an environment. */
export interface VerifyTarget {
  envId: string;
  urls: Record<string, string>;
  fingerprint(): Promise<EnvFingerprint>;
  /** Result rows as text, without a header row. */
  sql(service: string, db: string, query: string): Promise<string[][]>;
  exec(service: string, argv: string[]): Promise<{ code: number; stdout: string; stderr: string }>;
  logs(since: number, until: number): Promise<Record<string, string>>;
  resetData(): Promise<DataStateLike>;
  /** HTTP to the env's URLs. Defaults to global fetch; envd routes through its gateway. */
  fetch?(url: string, init?: RequestInit): Promise<Response>;
  /**
   * Runs a command next to the environment, isolated from the operator's machine (envd: a container
   * on the env's network). When absent, runners that need it run the command locally (trusted CI).
   */
  runIsolated?(run: IsolatedRun, signal: AbortSignal): Promise<IsolatedResult>;
  /** The worktree path, for runners that read spec files (CI and local). */
  root?: string;
}

/** The scenario shape from the spec (`@pixie/env-spec` ScenarioSpec, duplicated to keep this package standalone). */
export interface Scenario {
  name: string;
  runner: "playwright" | "http" | "command";
  spec?: string;
  service?: string;
  argv?: string[];
  requests?: { route: string; method: string; path: string; body?: unknown; expect: number[] }[];
  resetData: boolean;
  gate: boolean;
  retries: number;
  expect: ExpectCheck[];
}

export type ExpectCheck =
  | { kind: "sql"; sql: string; service?: string; db?: string; equals: unknown; withinMs: number }
  | { kind: "http"; route: string; path: string; status?: number; jsonPath?: string; equals?: unknown; withinMs: number };

export interface DbDiffConfig { service: string; database: string; tables: string[]; ignoreColumns: string[]; maxRows: number }

export interface AttemptResult { verdict: "pass" | "fail" | "error"; failedAssertion?: string; artifacts: string[] }

export interface EvidenceWriter {
  /** Writes a file under the current attempt's directory; returns its path relative to the bundle. */
  attemptFile(name: string, content: string | Buffer): Promise<string>;
}

export interface ScenarioRunner {
  readonly kind: "playwright" | "http" | "command";
  run(s: Scenario, t: VerifyTarget, out: EvidenceWriter, signal: AbortSignal, ctx: RunnerContext): Promise<AttemptResult>;
}

export interface RunnerContext {
  timeoutMs: number;
}

export interface VerifyRequest {
  runId: string;
  env: { id: string; slug: string; project: string; runtime: string };
  scenarios: Scenario[];
  dbDiff?: DbDiffConfig;
  /** sha256 of each scenario's spec file now, and the hash a person approved (design §11.4). */
  specSha256: Record<string, string>;
  approvedSha256: Record<string, string>;
  /** Where the bundle goes: <evidenceDir>/<runId>/. */
  evidenceDir: string;
  scenarioTimeoutMs?: number;
}

export interface AttemptRecord {
  verdict: "pass" | "fail" | "error";
  failedAssertion?: string;
  startedAt: number;
  durationMs: number;
  artifacts: string[];
}

export interface ScenarioRecord {
  name: string;
  /** true: an approved gate. "unapproved": a gate whose spec changed since approval; it cannot pass the gate. */
  gate: boolean | "unapproved";
  specSha256?: string;
  verdict: Verdict;
  attempts: AttemptRecord[];
  dbDiff?: string;
}

export interface EvidenceManifest {
  schema: 1;
  runId: string;
  env: { id: string; slug: string; project: string; runtime: string };
  fingerprint: EnvFingerprint;
  scenarios: ScenarioRecord[];
  verdict: Verdict;
  startedAt: number;
  finishedAt: number;
}

export interface Clock { now(): number; sleep(ms: number, signal?: AbortSignal): Promise<void> }

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); reject(signal.reason); }, { once: true });
  }),
};
