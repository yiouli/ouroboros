/**
 * The account sweeper's Lambda handler (design §12.5): reads the region's Pixie resources, plans with
 * planSweep, logs the plan, carries it out, and records the run in /pixie/sweeper/last-run. It keeps no
 * state, so a missed, doubled or redeployed run changes nothing. MODE is enforce by default; MODE=report
 * logs the plan and acts on nothing. Imports only the AWS SDK the nodejs22.x runtime ships, and rules.ts.
 * The hosted stack's sweeper (ACX-18) sets MACHINE, its executor's id, so it reads only that executor's
 * resources, as its role allows, and PARAMETER, the executor's own last-run parameter.
 */
import {
  CreateSnapshotCommand, CreateTagsCommand, DeleteSnapshotCommand, DeleteVolumeCommand, DescribeInstancesCommand, DescribeSnapshotsCommand,
  DescribeVolumesCommand, EC2Client, StopInstancesCommand, TerminateInstancesCommand, type Tag,
} from "@aws-sdk/client-ec2";
import { PutParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { planSweep, type SweepResource, type SweepStep } from "./rules.js";

export const LAST_RUN_PARAMETER = "/pixie/sweeper/last-run";

interface Client { send(command: unknown): Promise<any> }
export interface SweepDeps {
  ec2: Client;
  ssm: Client;
  now: () => number;
  mode: string | undefined;
  log: (line: string) => void;
  /** Hosted: only resources tagged pixie:machine=<this>. */
  machine?: string | undefined;
  /** Where the run is recorded; /pixie/sweeper/last-run by default. */
  parameter?: string | undefined;
}

/** What one run found and planned, as /pixie/sweeper/last-run records it. */
export interface SweepRun {
  at: string;
  mode: "report" | "enforce";
  instances: number;
  volumes: number;
  snapshots: number;
  steps: number;
}

const tagsOf = (tags: Tag[] | undefined) => Object.fromEntries((tags ?? []).map((t) => [t.Key ?? "", t.Value ?? ""]));

/** Every page of a Describe call. */
async function pages<T>(send: (token: string | undefined) => Promise<{ items: T[]; next?: string }>): Promise<T[]> {
  const out: T[] = [];
  let token: string | undefined;
  do {
    const page = await send(token);
    out.push(...page.items);
    token = page.next;
  } while (token);
  return out;
}

/** The region's resources tagged pixie:managed=true, as planSweep reads them. Terminated instances are gone. */
export async function readResources(ec2: Client, machine?: string): Promise<SweepResource[]> {
  const MANAGED = [{ Name: "tag:pixie:managed", Values: ["true"] }, ...(machine ? [{ Name: "tag:pixie:machine", Values: [machine] }] : [])];
  const instances = await pages(async (NextToken) => {
    const out = await ec2.send(new DescribeInstancesCommand({ Filters: [...MANAGED, { Name: "instance-state-name", Values: ["pending", "running", "stopping", "stopped"] }], NextToken }));
    return { items: (out.Reservations ?? []).flatMap((r: { Instances?: unknown[] }) => r.Instances ?? []), next: out.NextToken };
  });
  const volumes = await pages(async (NextToken) => {
    const out = await ec2.send(new DescribeVolumesCommand({ Filters: MANAGED, NextToken }));
    return { items: out.Volumes ?? [], next: out.NextToken };
  });
  const snapshots = await pages(async (NextToken) => {
    const out = await ec2.send(new DescribeSnapshotsCommand({ OwnerIds: ["self"], Filters: MANAGED, NextToken }));
    return { items: out.Snapshots ?? [], next: out.NextToken };
  });
  return [
    ...instances.map((i: any): SweepResource => {
      const root = (i.BlockDeviceMappings ?? []).find((b: any) => b.DeviceName === i.RootDeviceName)?.Ebs?.VolumeId;
      return { kind: "instance", id: i.InstanceId, state: i.State?.Name ?? "", tags: tagsOf(i.Tags), ...(root ? { rootVolumeId: root } : {}) };
    }),
    ...volumes.map((v: any): SweepResource => ({ kind: "volume", id: v.VolumeId, state: v.State ?? "", tags: tagsOf(v.Tags) })),
    ...snapshots.map((s: any): SweepResource => {
      const tags = tagsOf(s.Tags);
      return { kind: "snapshot", id: s.SnapshotId, state: s.State ?? "", tags, ...(tags["pixie:snapshot-of"] ? { snapshotOf: tags["pixie:snapshot-of"] } : {}) };
    }),
  ];
}

const target = (s: SweepStep) => ("id" in s ? s.id : s.instanceId);

/** One step of the plan, as one EC2 call. */
function command(s: SweepStep): unknown {
  switch (s.kind) {
    case "tag": return new CreateTagsCommand({ Resources: [s.id], Tags: [{ Key: "pixie:expires", Value: s.expires }] });
    case "stop": return new StopInstancesCommand({ InstanceIds: [s.id] });
    case "terminate": return new TerminateInstancesCommand({ InstanceIds: [s.id] });
    case "snapshot": return new CreateSnapshotCommand({
      VolumeId: s.volumeId, Description: `pixie: the root disk of ${s.instanceId}, kept 3 days`,
      TagSpecifications: [{ ResourceType: "snapshot", Tags: Object.entries(s.tags).map(([Key, Value]) => ({ Key, Value })) }],
    });
    case "deleteVolume": return new DeleteVolumeCommand({ VolumeId: s.id });
    case "deleteSnapshot": return new DeleteSnapshotCommand({ SnapshotId: s.id });
  }
}

/**
 * One run. Throws, recording nothing, when it can't read the region or any step fails, so the function's
 * errors alarm fires and envd sees no fresh success; a failed step is simply planned again next run.
 */
export async function sweep(d: SweepDeps): Promise<SweepRun> {
  const mode = d.mode ?? "enforce";
  if (mode !== "report" && mode !== "enforce") throw new Error(`MODE must be report or enforce, not ${mode}`);
  const now = d.now();
  const resources = await readResources(d.ec2, d.machine || undefined);
  const steps = planSweep(resources, now);
  d.log(JSON.stringify({ msg: "sweep plan", mode, steps: steps.map((s) => ({ ...s, target: target(s) })) }));
  if (mode === "enforce") {
    const failed: { kind: string; target: string; error: string }[] = [];
    for (const s of steps) {
      try {
        await d.ec2.send(command(s));
      } catch (err) {
        failed.push({ kind: s.kind, target: target(s), error: `${(err as Error).name}: ${(err as Error).message}` });
      }
    }
    if (failed.length) {
      d.log(JSON.stringify({ msg: "sweep steps failed", failed }));
      throw new Error(`${failed.length} of ${steps.length} sweep steps failed: ${failed.map((f) => `${f.kind} ${f.target}`).join(", ")}`);
    }
  }
  const count = (k: SweepResource["kind"]) => resources.filter((r) => r.kind === k).length;
  const run: SweepRun = { at: new Date(now).toISOString(), mode, instances: count("instance"), volumes: count("volume"), snapshots: count("snapshot"), steps: steps.length };
  await d.ssm.send(new PutParameterCommand({ Name: d.parameter || LAST_RUN_PARAMETER, Type: "String", Overwrite: true, Value: JSON.stringify(run) }));
  d.log(JSON.stringify({ msg: "sweep done", ...run }));
  return run;
}

export const handler = (): Promise<SweepRun> =>
  sweep({ ec2: new EC2Client({}), ssm: new SSMClient({}), now: Date.now, mode: process.env.MODE, log: (l) => console.log(l), machine: process.env.MACHINE, parameter: process.env.PARAMETER });
