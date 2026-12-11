/** Idle and hard deadlines, and the operator's lifecycle limits (design §8.1, §12.1). Pure. */

export interface LifecycleTtl { idleTtlMs: number; maxTtlMs: number }

export const DEFAULT_TTL: LifecycleTtl = { idleTtlMs: 15 * 60_000, maxTtlMs: 72 * 3_600_000 };

/** A new env's deadlines; the idle one never passes the hard one, since nothing is kept yet. */
export function deadlines(createdAt: number, lastActivityAt: number, ttl: LifecycleTtl): { idle: number; hard: number } {
  const hard = createdAt + ttl.maxTtlMs;
  return { idle: Math.min(lastActivityAt + ttl.idleTtlMs, hard), hard };
}

/** The most a spec's lifecycle, or env_up's hold, may ask for (operator config `projects.<p>.lifecycle`). */
export interface LifecycleLimits { maxIdleTtlMs: number; maxTtlMs: number; allowOnMaxSleep: boolean; maxHoldMs: number }

/** How long an env outlives its machine's last renewal when env_up names no hold (design §12.5). */
export const DEFAULT_HOLD_MS = 2 * 3_600_000;

export const DEFAULT_LIFECYCLE_LIMITS: LifecycleLimits = { maxIdleTtlMs: DEFAULT_TTL.idleTtlMs, maxTtlMs: DEFAULT_TTL.maxTtlMs, allowOnMaxSleep: false, maxHoldMs: 7 * 24 * 3_600_000 };

/**
 * The lifecycle an env runs with (design §12.1): the spec's, but an agent can edit the spec, so it can
 * only shorten the operator's limits, and `on_max: sleep` applies only when the operator allows it.
 */
export function capLifecycle<T extends LifecycleTtl & { onMax: "sleep" | "destroy" }>(spec: T, limits: LifecycleLimits): T {
  return {
    ...spec,
    idleTtlMs: Math.min(spec.idleTtlMs, limits.maxIdleTtlMs),
    maxTtlMs: Math.min(spec.maxTtlMs, limits.maxTtlMs),
    onMax: spec.onMax === "sleep" && !limits.allowOnMaxSleep ? "destroy" : spec.onMax,
  };
}

/**
 * `env_extend`: push the idle deadline to `hours` from now, at most the env's idle TTL from now, and
 * never past the hard deadline unless the operator set keep.
 */
export function extendIdle(now: number, hours: number, idleTtlMs: number, hard: number | null, keep: boolean): number {
  const want = now + Math.min(hours * 3_600_000, idleTtlMs);
  return hard !== null && !keep ? Math.min(want, hard) : want;
}

/** When a remote host's self-stop timer should fire: the idle deadline plus a grace period. */
export function hostExpiry(idleDeadline: number, graceMs: number): number {
  return idleDeadline + graceMs;
}
