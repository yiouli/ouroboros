/**
 * Maps what a finished build left behind to an outcome and a reason (design §5.7): the runner's
 * status, its exit code, the cgroup's memory.events and the log tail. Only machine faults are
 * recognized here; whether a failed step is the caller's fault or the machine's stays with the caller.
 */
import { REASON_OUTCOME, type BuildOutcome, type Reason } from "../../protocol/images.js";

export interface Finished {
  /** What the runner says stopped it (RunnerResult.status). */
  status: "ok" | "cancelled" | "deadline" | "context" | "push" | "service" | "memory_floor";
  exitCode: number;
  /** memory.events' oom_kill for the build's cgroup; undefined when the builder couldn't read it. */
  oomKill?: number;
  /** Whether envd asked the build to stop; a stop it didn't ask for after an OOM kill is the OOM's. */
  cancelRequested?: boolean;
  logTail: string[];
  /** Why a build envd couldn't start ended, for when the builder's log couldn't take it. */
  detail?: string;
}

/** ECR's refusal of a push to an immutable tag that already holds an image, as docker push prints it. */
export const TAG_EXISTS = /ImageTagAlreadyExistsException|tag invalid: The image tag '[^']*' already exists|cannot be overwritten because the (?:tag is immutable|repository is immutable)/;

export interface Classified { outcome: BuildOutcome; reason: Reason; exitCode?: number; failedStep?: string; detail?: string }

/** Machine-fault patterns in buildx's log, checked in order. */
const MACHINE: [RegExp, Reason][] = [
  [/Cannot connect to the Docker daemon|error during connect|docker\.sock: connect: (?:connection refused|no such file)|context deadline exceeded.*buildkit/i, "daemon_unavailable"],
  [/no space left on device/i, "disk_full"],
  // buildx --push reports the registry's refusal or absence as "failed to push <ref>".
  [/failed to push |error pushing |push access denied|server message: denied/i, "push_failed"],
  [/toomanyrequests|pixie: pulling .* failed|failed to resolve source metadata|failed to (?:copy|fetch) .*(?:layer|blob)|unexpected status from (?:GET|HEAD) request/i, "base_pull_failed"],
];

export function classify(f: Finished): Classified {
  const of = (reason: Reason, more: Omit<Classified, "outcome" | "reason"> = {}): Classified => ({ outcome: REASON_OUTCOME[reason], reason, ...more });
  const detail = lastError(f.logTail) ?? f.detail?.slice(0, 500);
  if (f.status === "memory_floor") return of("memory_floor", { detail: "the builder's available memory fell below its floor, and this was the newest build" });
  if (f.status === "cancelled") {
    // `cancelled` is only ever a caller's or env_down's (design §5.7): a stop envd didn't ask for is the machine's.
    if (f.cancelRequested) return of("caller");
    if ((f.oomKill ?? 0) > 0) {
      const step = failedStep(f.logTail) ?? runningStep(f.logTail);
      return of("oom_killed", { exitCode: 137, ...(step?.name ? { failedStep: step.name } : {}) });
    }
    return of("host_lost", { detail: "the build was stopped without a cancel from envd, as when the builder stops itself after 30 minutes without contact" });
  }
  if (f.status === "deadline") return of("deadline", detail ? { detail } : {});
  // A context the builder couldn't write for want of space is its full disk, not the context (GH-978).
  if (f.status === "context") return of(/no space left on device/i.test(detail ?? "") ? "disk_full" : "context_unavailable", detail ? { detail } : {});
  if (f.status === "service") return of("service_unavailable", detail ? { detail } : {});
  if (f.status === "push") return of("push_failed", detail ? { detail } : {});
  if (f.exitCode === 0) return of("built");
  const step = failedStep(f.logTail);
  // With an OOM kill counted in the build's own slot while it ran, the build was killed for memory
  // when buildx reports it as a 137, as BuildKit's ENOMEM, or not at all; a step that failed with
  // an exit code of its own failed for its own reason.
  const enomem = f.logTail.some((l) => /did not complete successfully: cannot allocate memory|ResourceExhausted/.test(l));
  if ((f.oomKill ?? 0) > 0 && (f.exitCode === 137 || step?.exitCode === 137 || enomem || !step)) {
    const name = (step ?? runningStep(f.logTail))?.name;
    return of("oom_killed", { exitCode: 137, ...(name ? { failedStep: name } : {}) });
  }
  const text = f.logTail.join("\n");
  for (const [re, reason] of MACHINE) {
    if (!re.test(text)) continue;
    // A rate limit is named as such, so a caller can tell Docker Hub's limit from a missing image.
    const limited = reason === "base_pull_failed" ? f.logTail.findLast((l) => /toomanyrequests/i.test(l))?.trim().slice(0, 500) : undefined;
    const d = limited && !detail?.includes("toomanyrequests") ? limited : detail;
    return of(reason, d ? { detail: d } : {});
  }
  // With Docker's containerd image store, buildx pushes in a step of its own, whose error names no push.
  if (step?.name?.startsWith("pushing ")) return of("push_failed", detail ? { detail } : {});
  return of("step_failed", { exitCode: step?.exitCode ?? f.exitCode, ...(step?.name ? { failedStep: step.name } : {}), ...(detail ? { detail } : {}) });
}

/**
 * The Dockerfile step that failed and its exit code, from `--progress=plain` output: the step is
 * the `#N [i/n] …` line of the vertex whose `#N ERROR` line reports the exit code.
 */
export function failedStep(log: string[]): { name?: string; exitCode?: number } | null {
  for (let i = log.length - 1; i >= 0; i--) {
    const m = /^#(\d+) ERROR: (.*)$/.exec(log[i]!);
    if (!m) continue;
    const code = /exit code: (\d+)/.exec(m[2]!);
    // The vertex's first line names it: "[2/3] RUN …", or "pushing <ref> with docker". Its later lines are output, DONE or ERROR.
    const head = log.find((l) => l.startsWith(`#${m[1]} `) && !/^#\d+ (?:\d|DONE|ERROR|CACHED|sha256:|extracting|resolve )/.test(l));
    return { ...(head ? { name: head.slice(`#${m[1]} `.length) } : {}), ...(code ? { exitCode: Number(code[1]) } : {}) };
  }
  return null;
}

/** The last Dockerfile step the log shows starting, for a build stopped before any step reported an error. */
function runningStep(log: string[]): { name: string } | null {
  for (let i = log.length - 1; i >= 0; i--) {
    const m = /^#\d+ (\[\d+\/\d+\] .*)$/.exec(log[i]!);
    if (m) return { name: m[1]! };
  }
  return null;
}

function lastError(log: string[]): string | undefined {
  // buildx's own errors, and the lines the builder writes when a build can't start.
  for (let i = log.length - 1; i >= 0; i--) if (/^ERROR:|error:|^pixie: (?!docker buildx build|cancelled|context sent)/i.test(log[i]!)) return log[i]!.trim().slice(0, 500);
  return undefined;
}
