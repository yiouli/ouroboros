/**
 * The account sweeper's rules (design §12.5): what to do with each Pixie resource in a region, from its
 * tags and state alone. Pure, and imports nothing else of envd, so the sweeper bundles on its own.
 */

export interface SweepResource {
  kind: "instance" | "volume" | "snapshot";
  id: string;
  /** EC2's state: running, stopped, available, pending, completed... */
  state: string;
  tags: Record<string, string>;
  /** Instances. */
  rootVolumeId?: string;
  /** Snapshots: the instance whose root it copies. */
  snapshotOf?: string;
}

export type SweepStep =
  | { kind: "tag"; id: string; expires: string }
  | { kind: "stop" | "terminate"; id: string }
  | { kind: "snapshot"; instanceId: string; volumeId: string; tags: Record<string, string> }
  | { kind: "deleteVolume" | "deleteSnapshot"; id: string };

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A snapshot's hold, from its creation: how long a swept environment stays restorable. */
export const SNAPSHOT_HOLD_MS = 3 * DAY;

/** `pixie:expires` as written: ISO 8601 UTC to the second (or millisecond). Anything else reads as missing. */
export function readExpires(v: string | undefined): number | null {
  if (!v || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(v)) return null;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? null : ms;
}

export const writeExpires = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** The hold a resource with no readable expiry gets: its pixie:hold, else its kind's default. */
function defaultHoldMs(r: SweepResource): number {
  const s = r.tags["pixie:hold"];
  if (s && /^\d+$/.test(s) && Number(s) > 0) return Number(s) * 1000;
  if (r.tags["pixie:role"] === "builder") return 14 * DAY;
  if (r.kind === "snapshot") return SNAPSHOT_HOLD_MS;
  return 2 * HOUR;
}

/**
 * At most one step per resource, in the order given. Only resources tagged pixie:managed=true are
 * considered, and no tag, Keep included, exempts one past its hold.
 */
export function planSweep(resources: SweepResource[], now: number): SweepStep[] {
  const managed = resources.filter((r) => r.tags["pixie:managed"] === "true");
  const snapshotsOf = new Map<string, SweepResource[]>();
  for (const r of managed) if (r.kind === "snapshot" && r.snapshotOf) snapshotsOf.set(r.snapshotOf, [...(snapshotsOf.get(r.snapshotOf) ?? []), r]);
  const steps: SweepStep[] = [];
  for (const r of managed) {
    const expires = readExpires(r.tags["pixie:expires"]);
    if (expires === null) {
      steps.push({ kind: "tag", id: r.id, expires: writeExpires(now + defaultHoldMs(r)) });
      continue;
    }
    if (expires > now) continue;
    const step = pastHold(r, snapshotsOf.get(r.id) ?? [], now);
    if (step) steps.push(step);
  }
  return steps;
}

function pastHold(r: SweepResource, snapshots: SweepResource[], now: number): SweepStep | null {
  if (r.kind === "volume") return r.state === "available" ? { kind: "deleteVolume", id: r.id } : null;
  if (r.kind === "snapshot") return r.state === "pending" ? null : { kind: "deleteSnapshot", id: r.id };
  // A builder VM serves one build and keeps nothing after it (GH-983): past its build's deadline it goes in any state.
  if (r.tags["pixie:role"] === "builder" && r.tags["pixie:build"]) return { kind: "terminate", id: r.id };
  if (r.state === "running") return { kind: "stop", id: r.id };
  if (r.state !== "stopped") return null;
  if (!r.tags["pixie:env"]) return { kind: "terminate", id: r.id };
  // An environment's disk is kept as a snapshot first; a failed one is taken again, a pending one waited for.
  if (snapshots.some((s) => s.state === "completed")) return { kind: "terminate", id: r.id };
  if (snapshots.some((s) => s.state === "pending")) return null;
  if (!r.rootVolumeId) return null;
  return {
    kind: "snapshot", instanceId: r.id, volumeId: r.rootVolumeId,
    tags: { ...r.tags, "pixie:snapshot-of": r.id, "pixie:hold": String(SNAPSHOT_HOLD_MS / 1000), "pixie:expires": writeExpires(now + SNAPSHOT_HOLD_MS) },
  };
}
