/** Flake policy (design §11.1, T9): a pass on a retry is `flaky`, never `pass`. */
import type { Verdict } from "./types.js";

export function scenarioVerdict(attempts: ("pass" | "fail" | "error")[]): Verdict {
  if (attempts.length === 0) return "error";
  if (attempts[0] === "pass") return "pass";
  if (attempts.includes("pass")) return "flaky";
  return attempts.every((a) => a === "error") ? "error" : "fail";
}

/** Should another attempt run? Only after a failure or error, and only while retries are left. */
export function shouldRetry(attempts: ("pass" | "fail" | "error")[], retries: number): boolean {
  return attempts.length > 0 && attempts[attempts.length - 1] !== "pass" && attempts.length <= retries;
}

/** The run's verdict: any fail or error fails it; flaky passes count as flaky. */
export function runVerdict(scenarios: Verdict[]): Verdict {
  if (scenarios.length === 0) return "error";
  if (scenarios.includes("error")) return "error";
  if (scenarios.includes("fail")) return "fail";
  if (scenarios.includes("flaky")) return "flaky";
  return "pass";
}
