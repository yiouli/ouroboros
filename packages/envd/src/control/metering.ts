/** Env-hours and cost (design §8.4) from the usage table's phase intervals. */
import type { Phase } from "../protocol/types.js";
import type { UsageRow } from "./store.js";

/** Phases that keep compute running. Sleeping VMs bill only for disk, which phase 1 doesn't price. */
export const BILLED_PHASES: readonly Phase[] = ["provisioning", "syncing", "building", "starting", "seeding", "ready", "waking", "destroying", "failed"];

export interface UsageReport {
  since: number;
  until: number;
  byProject: Record<string, { hoursByPhase: Partial<Record<Phase, number>>; billedHours: number; costUsd: number }>;
  totalCostUsd: number;
  passingVerifyRuns: number;
  costPerPassingRun: number | null;
}

/**
 * Sums phase intervals clipped to [since, until]. Cost is billed hours times the per-hour price of
 * the interval's instance type (`unit.instanceType`) in its project's prices; local envs cost nothing.
 */
export function usageReport(rows: UsageRow[], since: number, until: number, pricing: Record<string, Record<string, number>>, passingVerifyRuns = 0): UsageReport {
  const byProject: UsageReport["byProject"] = {};
  let total = 0;
  for (const r of rows) {
    const start = Math.max(r.started_at, since);
    const end = Math.min(r.ended_at ?? until, until);
    if (end <= start) continue;
    const hours = (end - start) / 3_600_000;
    const p = (byProject[r.project] ??= { hoursByPhase: {}, billedHours: 0, costUsd: 0 });
    p.hoursByPhase[r.phase] = (p.hoursByPhase[r.phase] ?? 0) + hours;
    if (!BILLED_PHASES.includes(r.phase)) continue;
    p.billedHours += hours;
    const type = (r.unit as { instanceType?: string } | null)?.instanceType;
    const cost = type ? hours * (pricing[r.project]?.[type] ?? 0) : 0;
    p.costUsd += cost;
    total += cost;
  }
  return {
    since, until, byProject, totalCostUsd: total, passingVerifyRuns,
    costPerPassingRun: passingVerifyRuns > 0 ? total / passingVerifyRuns : null,
  };
}
