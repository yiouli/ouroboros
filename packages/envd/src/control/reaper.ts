/**
 * The reaper's decisions (design §8.3). Pure: tested with tables. Envs are always addressed by the
 * instance id stored in the database; tags are used only to find orphans.
 */

export interface ManagedInstance {
  id: string;
  state: string;
  tags: Record<string, string>;
  launchedAt: number;
  stoppedAt?: number;
}

export interface ReapEnv {
  id: string;
  name: string | null;
  slug: string;
  phase: string;
  /** The instance id stored in envs.handle. */
  instanceId: string | null;
  keep: boolean;
  /** The snapshot the env sleeps on, once a scan found its VM swept (design §12.5, Restore). */
  snapshotId?: string | null;
  /** A job of the env's is queued or running, so its VM may be changing under the scan. */
  busy?: boolean;
}

export interface ReapSnapshot { id: string; state: string; tags: Record<string, string> }

export interface ReapPolicy {
  /** Glob patterns over env names (and slugs), e.g. `nightly-*`. */
  protect: string[];
  keepTag: string;
  stoppedOlderThanDays: number;
  /** An orphan is stopped first and terminated once it has been seen for this long. */
  orphanGraceMs: number;
}

export interface ReapPlan {
  destroyEnvs: { envId: string; reason: string }[];
  stop: { id: string; reason: string }[];
  terminate: { id: string; reason: string }[];
  skipped: { id: string; reason: string }[];
  /** Every instance this scan classed as an orphan (stopped, terminated, or waiting out its grace). */
  orphans: string[];
  /** Builder data volumes no builders row names: reported for the operator, never deleted, as they hold the build cache. */
  orphanVolumes: { id: string; az: string; sizeGb: number; reason: string }[];
  /**
   * Envs whose VM the account sweeper removed: each sleeps on its completed snapshot until restorableUntil, or,
   * with none left, is destroyed (design §12.5, Restore). Empty when the scan couldn't list snapshots.
   */
  swept: { envId: string; snapshot: { id: string; restorableUntil: number } | null }[];
}

const SNAPSHOT_HOLD_MS = 3 * 86_400_000;

/** The phases in which an env may be launching a VM it hasn't recorded yet: provision, and a wake's restore. */
const BRINGING_UP: ReadonlySet<string> = new Set(["requested", "provisioning", "waking"]);

/** A snapshot's pixie:expires, as the sweeper reads it; its 3-day hold from now when unreadable. */
function snapshotUntil(s: ReapSnapshot, now: number): number {
  const v = s.tags["pixie:expires"];
  const ms = v && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(v) ? Date.parse(v) : NaN;
  return Number.isNaN(ms) ? now + SNAPSHOT_HOLD_MS : ms;
}

/**
 * Envs whose recorded VM no longer exists. Only envs with a VM recorded and no job in flight count, and an env
 * any live instance is tagged for isn't one. A pending snapshot means the sweeper hasn't finished: wait.
 */
export function sweptEnvs(instances: ManagedInstance[], envs: ReapEnv[], snapshots: ReapSnapshot[], now: number): ReapPlan["swept"] {
  const alive = new Set(instances.filter((i) => i.state !== "terminated" && i.state !== "shutting-down").map((i) => i.id));
  const out: ReapPlan["swept"] = [];
  for (const e of envs) {
    if (e.phase === "destroyed" || e.phase === "destroying" || e.phase === "requested" || e.phase === "provisioning" || e.busy || !e.instanceId) continue;
    if (alive.has(e.instanceId) || instances.some((i) => alive.has(i.id) && i.tags["pixie:env"] === e.id)) continue;
    const mine = snapshots.filter((s) => s.tags["pixie:env"] === e.id);
    if (e.snapshotId) {
      if (!mine.some((s) => s.id === e.snapshotId)) out.push({ envId: e.id, snapshot: null });
      continue;
    }
    const done = mine.filter((s) => s.state === "completed").sort((a, b) => snapshotUntil(b, now) - snapshotUntil(a, now))[0];
    if (done) out.push({ envId: e.id, snapshot: { id: done.id, restorableUntil: snapshotUntil(done, now) } });
    else if (!mine.some((s) => s.state === "pending")) out.push({ envId: e.id, snapshot: null });
  }
  return out;
}

export interface BuilderVolume { id: string; state: string; az: string; sizeGb: number }

/** The builder data volumes that no builders row names (design §12.3). */
export function orphanBuilderVolumes(volumes: BuilderVolume[], named: ReadonlySet<string>): ReapPlan["orphanVolumes"] {
  return volumes.filter((v) => v.state !== "deleting" && v.state !== "deleted" && !named.has(v.id))
    .map((v) => ({ id: v.id, az: v.az, sizeGb: v.sizeGb, reason: "builder data volume no builders row names; kept, as it holds a build cache: delete it once it isn't needed" }));
}

/** Which instances a scan covers: its project's, and those of projects no scan of this scope covers. */
export interface ReapScope {
  project: string;
  /** Projects with a reap scan for the same machine, region and profile, this one included. */
  covered: ReadonlySet<string>;
}

export function globMatch(pattern: string, s: string): boolean {
  const re = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
  return re.test(s);
}

/**
 * @param firstSeen when each orphan was first seen (from earlier scans); orphans not in it are new.
 * @param scope scans run per project but list every instance of the machine: an instance tagged with another
 *   project that a scan of the same scope covers is left to that scan. Without a scope, every instance counts.
 */
export function planReap(instances: ManagedInstance[], envs: ReapEnv[], now: number, policy: ReapPolicy, firstSeen: Record<string, number>, scope?: ReapScope): ReapPlan {
  const plan: ReapPlan = { destroyEnvs: [], stop: [], terminate: [], skipped: [], orphans: [], orphanVolumes: [], swept: [] };
  const live = envs.filter((e) => e.phase !== "destroyed");
  const byInstance = new Map(live.filter((e) => e.instanceId).map((e) => [e.instanceId!, e]));
  const byId = new Map(live.map((e) => [e.id, e]));
  const alive = new Set(instances.filter((i) => i.state !== "terminated" && i.state !== "shutting-down").map((i) => i.id));
  const protectedName = (names: (string | null | undefined)[]) => names.some((n) => n && policy.protect.some((p) => globMatch(p, n)));

  for (const i of instances) {
    if (i.state === "terminated" || i.state === "shutting-down") continue;
    const owner = i.tags["pixie:project"];
    if (scope && owner !== undefined && owner !== scope.project && scope.covered.has(owner)) continue;
    const env = byInstance.get(i.id);
    const names = [env?.name, env?.slug, i.tags["pixie:name"], i.tags.Name?.replace(/^pixie-/, "")];
    // The builder VM holds no environment, so it has no env record; it stops itself (design §12.3).
    if (i.tags["pixie:role"] === "builder") {
      plan.skipped.push({ id: i.id, reason: "the builder VM" });
      continue;
    }
    if (policy.keepTag in i.tags) {
      plan.skipped.push({ id: i.id, reason: `tagged ${policy.keepTag}` });
      continue;
    }
    if (protectedName(names)) {
      plan.skipped.push({ id: i.id, reason: "protected name" });
      continue;
    }
    const tagged = byId.get(i.tags["pixie:env"] ?? "");
    const recordedAlive = tagged?.instanceId ? alive.has(tagged.instanceId) : false;
    if (!env && tagged && !recordedAlive && BRINGING_UP.has(tagged.phase)) {
      // An env's instance id is stored once its host is up: the instance it is bootstrapping (a first one, a
      // replacement for one that is gone, or one a wake restores from a snapshot) isn't an orphan. Once the env
      // has another live instance, or left those phases without recording it, a tagged instance is.
      plan.skipped.push({ id: i.id, reason: `${tagged.phase === "waking" ? "waking" : "provisioning"} for ${tagged.id}` });
      continue;
    }
    if (!env) {
      plan.orphans.push(i.id);
      const seen = firstSeen[i.id];
      if (i.state === "running" || i.state === "pending") plan.stop.push({ id: i.id, reason: "orphan: no env record" });
      else if (i.state === "stopped" && seen !== undefined && now - seen >= policy.orphanGraceMs) plan.terminate.push({ id: i.id, reason: "orphan past its grace period" });
      continue;
    }
    // keep holds off max_ttl, not this: the long-sleeper rule exists to catch kept envs (design Part 1.4).
    const days = policy.stoppedOlderThanDays * 86_400_000;
    if (env.phase === "sleeping" && i.state === "stopped" && i.stoppedAt !== undefined && now - i.stoppedAt > days) {
      plan.destroyEnvs.push({ envId: env.id, reason: `asleep longer than ${policy.stoppedOlderThanDays} days` });
    }
  }
  return plan;
}
