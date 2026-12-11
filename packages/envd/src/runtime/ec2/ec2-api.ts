/**
 * The narrow slice of EC2 the runtime needs (design §15, M5), so tests use FakeEc2Api and only
 * `SdkEc2Api` touches AWS.
 */
import {
  CreateTagsCommand, DeleteSnapshotCommand, DeleteVolumeCommand, DeregisterImageCommand, DescribeImagesCommand, DescribeInstancesCommand,
  DescribeInstanceTypesCommand, DescribeSecurityGroupsCommand, DescribeSnapshotsCommand, DescribeSubnetsCommand, DescribeVolumesCommand, EC2Client,
  RegisterImageCommand, RunInstancesCommand, StartInstancesCommand,
  StopInstancesCommand, TerminateInstancesCommand, type Filter,
} from "@aws-sdk/client-ec2";

export type InstanceState = "pending" | "running" | "stopping" | "stopped" | "shutting-down" | "terminated";

export interface InstanceInfo {
  id: string;
  state: InstanceState;
  tags: Record<string, string>;
  launchedAt: number;
  /** When it last stopped, if the API says (StateTransitionReason). */
  stoppedAt?: number;
  instanceType?: string;
  /** The EBS volumes attached to it, its root among them. */
  volumeIds?: string[];
}

export interface LaunchRequest {
  /** Idempotency: the same token never launches a second instance. */
  clientToken: string;
  imageId: string;
  instanceType: string;
  subnetId: string;
  securityGroupId: string;
  instanceProfile: string;
  rootGb: number;
  userData: string;
  tags: Record<string, string>;
  /**
   * How a burstable type (t2, t3, t3a, t4g) is charged for CPU beyond its baseline: `standard` slows it down once
   * its credits are spent, `unlimited` bills the excess. Unset, the type's own default stands, which for t3 is
   * unlimited. Ignored for a type that isn't burstable, which EC2 refuses the setting for.
   */
  cpuCredits?: "standard" | "unlimited";
  /** What a shutdown from inside the instance does: stop by default; terminate for a VM that serves one build (GH-983). */
  shutdownBehavior?: "stop" | "terminate";
}

/** Whether an instance type earns CPU credits, and so takes a credit setting. */
export const burstable = (instanceType: string): boolean => /^t\d/.test(instanceType);

/** The tag the service's abuse guard puts on an instance it stopped. An executor never starts one that carries it. */
export const QUARANTINE_TAG = "pixie:quarantine";

export interface VolumeInfo {
  id: string;
  state: "creating" | "available" | "in-use" | "deleting" | "deleted" | "error";
  az: string;
  sizeGb: number;
  tags: Record<string, string>;
  /** The instance it is attached to, if any. */
  attachedTo?: string;
}

export interface InstanceTypeInfo { type: string; vcpus: number; memoryGb: number }

/**
 * What the builder VMs need beyond an environment VM (design §5.7 The builder VM): zones and types, and the data
 * volumes a builder kept between builds left behind, before GH-983, to find and delete.
 */
export interface Ec2BuilderApi extends Ec2Api {
  describeVolumes(ids: string[]): Promise<VolumeInfo[]>;
  /** Volumes carrying every given tag, any state but deleted. */
  findVolumes(tags: Record<string, string>): Promise<VolumeInfo[]>;
  /** Deletes a detached volume; one that is already gone counts as deleted. */
  deleteVolume(id: string): Promise<void>;
  /** Each subnet's availability zone. */
  subnetZones(subnetIds: string[]): Promise<Record<string, string>>;
  /** The x86_64 types of one family, e.g. every m7i size. */
  familyTypes(family: string): Promise<InstanceTypeInfo[]>;
}

export interface Ec2Api {
  launch(req: LaunchRequest): Promise<string>;
  describe(ids: string[]): Promise<InstanceInfo[]>;
  /** Instances carrying every given tag, any state but terminated. */
  findByTags(tags: Record<string, string>): Promise<InstanceInfo[]>;
  start(id: string): Promise<void>;
  stop(id: string): Promise<void>;
  terminate(id: string): Promise<void>;
  /** The newest image matching an owner and a name pattern. */
  latestImage(owner: string, namePattern: string): Promise<string>;
  /** Number of inbound rules on a security group (must be zero). */
  inboundRules(securityGroupId: string): Promise<number>;
  /** Sets tags on instances, volumes or snapshots (CreateTags). */
  tag(ids: string[], tags: Record<string, string>): Promise<void>;
  /** AWS's own time: the Date of the latest EC2 response, or null before any (design §12.5). */
  serverTime(): number | null;
}

export interface SnapshotInfo { id: string; state: string; tags: Record<string, string> }

/** Waking an environment from the snapshot the account sweeper took of its disk (design §12.5, Restore). */
export interface Ec2RestoreApi extends Ec2Api {
  /** Snapshots this account owns carrying every given tag. */
  findSnapshots(tags: Record<string, string>): Promise<SnapshotInfo[]>;
  /** A private image whose root is the snapshot, tagged; the existing image of that name on a retry. */
  registerImage(r: { name: string; snapshotId: string; architecture: "x86_64" | "arm64"; tags: Record<string, string> }): Promise<string>;
  /** The private image of that name, or null. */
  imageByName(name: string): Promise<string | null>;
  deregisterImage(id: string): Promise<void>;
  deleteSnapshot(id: string): Promise<void>;
}

/** pixie:expires as the account sweeper reads it: ISO 8601 UTC, to the second (design §12.5). */
export function expiresTag(until: number): string {
  return new Date(until).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Errors that mean "try another subnet or later": capacity, not configuration. */
export function isCapacityError(err: unknown): boolean {
  const name = (err as { name?: string; Code?: string })?.name ?? (err as { Code?: string })?.Code ?? "";
  return ["InsufficientInstanceCapacity", "InsufficientCapacity", "Unsupported", "InsufficientHostCapacity"].includes(name);
}

export function isCredentialsError(err: unknown): boolean {
  const name = (err as { name?: string })?.name ?? "";
  return /CredentialsProviderError|ExpiredToken|UnrecognizedClient|InvalidClientTokenId|SSO|TokenRefreshRequired/.test(name) ||
    /expired|sso session|could not load credentials/i.test(String((err as Error)?.message ?? ""));
}

export class SdkEc2Api implements Ec2BuilderApi, Ec2RestoreApi {
  private readonly client: EC2Client;
  private lastDate: number | null = null;

  constructor(opts: { region: string }) {
    this.client = new EC2Client({ region: opts.region });
    // Holds are written from AWS's clock, not this machine's, so a machine whose clock runs slow can't write a short one.
    this.client.middlewareStack.add((next) => async (args) => {
      const out = await next(args);
      const date = (out.response as { headers?: Record<string, string> } | undefined)?.headers?.date;
      const t = date ? Date.parse(date) : NaN;
      if (!Number.isNaN(t)) this.lastDate = t;
      return out;
    }, { step: "deserialize", name: "pixieServerTime" });
  }

  serverTime(): number | null {
    return this.lastDate;
  }

  async tag(ids: string[], tags: Record<string, string>): Promise<void> {
    if (!ids.length) return;
    await this.client.send(new CreateTagsCommand({ Resources: ids, Tags: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })) }));
  }

  async launch(r: LaunchRequest): Promise<string> {
    const tags = Object.entries(r.tags).map(([Key, Value]) => ({ Key, Value }));
    const out = await this.client.send(new RunInstancesCommand({
      ClientToken: r.clientToken,
      ImageId: r.imageId,
      InstanceType: r.instanceType as never,
      MinCount: 1,
      MaxCount: 1,
      // Zero-inbound SG, SSM only (design §13). Whether it gets a public address is the subnet's: a default VPC's
      // public subnets map one (self-hosted, with no NAT, a VM reaches SSM and its registries through it); the account
      // stack's private subnets map none and egress through its NAT, so no connection into a VM can start outside the
      // account (design §14.4, acceptance check 13).
      NetworkInterfaces: [{ DeviceIndex: 0, SubnetId: r.subnetId, Groups: [r.securityGroupId] }],
      IamInstanceProfile: { Name: r.instanceProfile },
      // IMDSv2 with hop limit 1: containers can't reach instance credentials.
      MetadataOptions: { HttpTokens: "required", HttpPutResponseHopLimit: 1, HttpEndpoint: "enabled" },
      BlockDeviceMappings: [{ DeviceName: "/dev/sda1", Ebs: { VolumeSize: r.rootGb, VolumeType: "gp3", Encrypted: true, DeleteOnTermination: true } }],
      // The self-stop timer stops (not terminates), so the disk and data survive; a builder's VM serves one build and goes.
      InstanceInitiatedShutdownBehavior: r.shutdownBehavior ?? "stop",
      ...(r.cpuCredits && burstable(r.instanceType) ? { CreditSpecification: { CpuCredits: r.cpuCredits } } : {}),
      UserData: Buffer.from(r.userData).toString("base64"),
      TagSpecifications: [{ ResourceType: "instance", Tags: tags }, { ResourceType: "volume", Tags: tags }],
    }));
    const id = out.Instances?.[0]?.InstanceId;
    if (!id) throw new Error("RunInstances returned no instance");
    return id;
  }

  async describe(ids: string[]): Promise<InstanceInfo[]> {
    if (!ids.length) return [];
    try {
      return this.collect(await this.client.send(new DescribeInstancesCommand({ InstanceIds: ids })));
    } catch (err) {
      if ((err as { name?: string }).name === "InvalidInstanceID.NotFound") return [];
      throw err;
    }
  }

  async findByTags(tags: Record<string, string>): Promise<InstanceInfo[]> {
    const Filters: Filter[] = Object.entries(tags).map(([k, v]) => ({ Name: `tag:${k}`, Values: [v] }));
    Filters.push({ Name: "instance-state-name", Values: ["pending", "running", "stopping", "stopped"] });
    const out: InstanceInfo[] = [];
    let NextToken: string | undefined;
    do {
      const page = await this.client.send(new DescribeInstancesCommand({ Filters, NextToken }));
      out.push(...this.collect(page));
      NextToken = page.NextToken;
    } while (NextToken);
    return out;
  }

  private collect(page: { Reservations?: { Instances?: unknown[] }[] }): InstanceInfo[] {
    const out: InstanceInfo[] = [];
    for (const r of page.Reservations ?? []) {
      for (const i of (r.Instances ?? []) as {
        InstanceId?: string; State?: { Name?: string }; Tags?: { Key?: string; Value?: string }[]; LaunchTime?: Date; StateTransitionReason?: string; InstanceType?: string;
        BlockDeviceMappings?: { Ebs?: { VolumeId?: string } }[];
      }[]) {
        const volumeIds = (i.BlockDeviceMappings ?? []).flatMap((b) => (b.Ebs?.VolumeId ? [b.Ebs.VolumeId] : []));
        const stopped = /\((\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) GMT\)/.exec(i.StateTransitionReason ?? "")?.[1];
        out.push({
          id: i.InstanceId!, state: (i.State?.Name ?? "pending") as InstanceState,
          tags: Object.fromEntries((i.Tags ?? []).map((t) => [t.Key ?? "", t.Value ?? ""])),
          launchedAt: i.LaunchTime?.getTime() ?? 0,
          ...(stopped ? { stoppedAt: Date.parse(`${stopped.replace(" ", "T")}Z`) } : {}),
          ...(i.InstanceType ? { instanceType: i.InstanceType } : {}),
          ...(volumeIds.length ? { volumeIds } : {}),
        });
      }
    }
    return out;
  }

  async start(id: string): Promise<void> {
    await this.client.send(new StartInstancesCommand({ InstanceIds: [id] }));
  }
  async stop(id: string): Promise<void> {
    await this.client.send(new StopInstancesCommand({ InstanceIds: [id] }));
  }
  async terminate(id: string): Promise<void> {
    await this.client.send(new TerminateInstancesCommand({ InstanceIds: [id] }));
  }

  async latestImage(owner: string, namePattern: string): Promise<string> {
    const out = await this.client.send(new DescribeImagesCommand({ Owners: [owner], Filters: [{ Name: "name", Values: [namePattern] }, { Name: "state", Values: ["available"] }] }));
    const newest = [...(out.Images ?? [])].sort((a, b) => String(b.CreationDate).localeCompare(String(a.CreationDate)))[0];
    if (!newest?.ImageId) throw new Error(`no image owned by ${owner} matches ${namePattern}`);
    return newest.ImageId;
  }

  async findSnapshots(tags: Record<string, string>): Promise<SnapshotInfo[]> {
    const Filters: Filter[] = Object.entries(tags).map(([k, v]) => ({ Name: `tag:${k}`, Values: [v] }));
    const out: SnapshotInfo[] = [];
    let NextToken: string | undefined;
    do {
      const page = await this.client.send(new DescribeSnapshotsCommand({ OwnerIds: ["self"], Filters, NextToken }));
      for (const s of page.Snapshots ?? []) out.push({ id: s.SnapshotId!, state: s.State ?? "", tags: Object.fromEntries((s.Tags ?? []).map((t) => [t.Key ?? "", t.Value ?? ""])) });
      NextToken = page.NextToken;
    } while (NextToken);
    return out;
  }

  async imageByName(name: string): Promise<string | null> {
    const out = await this.client.send(new DescribeImagesCommand({ Owners: ["self"], Filters: [{ Name: "name", Values: [name] }] }));
    return out.Images?.find((i) => i.State !== "deregistered")?.ImageId ?? null;
  }

  async registerImage(r: { name: string; snapshotId: string; architecture: "x86_64" | "arm64"; tags: Record<string, string> }): Promise<string> {
    const existing = await this.imageByName(r.name);
    if (existing) return existing;
    const out = await this.client.send(new RegisterImageCommand({
      Name: r.name, Architecture: r.architecture, RootDeviceName: "/dev/sda1", VirtualizationType: "hvm", EnaSupport: true,
      BlockDeviceMappings: [{ DeviceName: "/dev/sda1", Ebs: { SnapshotId: r.snapshotId, VolumeType: "gp3", DeleteOnTermination: true } }],
      TagSpecifications: [{ ResourceType: "image", Tags: Object.entries(r.tags).map(([Key, Value]) => ({ Key, Value })) }],
    }));
    if (!out.ImageId) throw new Error("RegisterImage returned no image");
    return out.ImageId;
  }

  async deregisterImage(id: string): Promise<void> {
    await this.client.send(new DeregisterImageCommand({ ImageId: id }));
  }

  async deleteSnapshot(id: string): Promise<void> {
    await this.client.send(new DeleteSnapshotCommand({ SnapshotId: id }));
  }

  async inboundRules(securityGroupId: string): Promise<number> {
    const out = await this.client.send(new DescribeSecurityGroupsCommand({ GroupIds: [securityGroupId] }));
    return out.SecurityGroups?.[0]?.IpPermissions?.length ?? 0;
  }

  async describeVolumes(ids: string[]): Promise<VolumeInfo[]> {
    if (!ids.length) return [];
    try {
      return this.volumes((await this.client.send(new DescribeVolumesCommand({ VolumeIds: ids }))).Volumes ?? []);
    } catch (err) {
      if ((err as { name?: string }).name === "InvalidVolume.NotFound") return [];
      throw err;
    }
  }

  async findVolumes(tags: Record<string, string>): Promise<VolumeInfo[]> {
    const Filters: Filter[] = Object.entries(tags).map(([k, v]) => ({ Name: `tag:${k}`, Values: [v] }));
    const out: VolumeInfo[] = [];
    let NextToken: string | undefined;
    do {
      const page = await this.client.send(new DescribeVolumesCommand({ Filters, NextToken }));
      out.push(...this.volumes(page.Volumes ?? []));
      NextToken = page.NextToken;
    } while (NextToken);
    return out.filter((v) => v.state !== "deleted" && v.state !== "deleting");
  }

  private volumes(vs: { VolumeId?: string; State?: string; AvailabilityZone?: string; Size?: number; Tags?: { Key?: string; Value?: string }[]; Attachments?: { InstanceId?: string; State?: string }[] }[]): VolumeInfo[] {
    return vs.map((v) => {
      const att = v.Attachments?.find((a) => a.State === "attached" || a.State === "attaching");
      return {
        id: v.VolumeId!, state: (v.State ?? "creating") as VolumeInfo["state"], az: v.AvailabilityZone ?? "", sizeGb: v.Size ?? 0,
        tags: Object.fromEntries((v.Tags ?? []).map((t) => [t.Key ?? "", t.Value ?? ""])), ...(att?.InstanceId ? { attachedTo: att.InstanceId } : {}),
      };
    });
  }

  async deleteVolume(id: string): Promise<void> {
    try {
      await this.client.send(new DeleteVolumeCommand({ VolumeId: id }));
    } catch (err) {
      if ((err as { name?: string }).name !== "InvalidVolume.NotFound") throw err;
    }
  }



  async subnetZones(subnetIds: string[]): Promise<Record<string, string>> {
    const out = await this.client.send(new DescribeSubnetsCommand({ SubnetIds: subnetIds }));
    return Object.fromEntries((out.Subnets ?? []).map((s) => [s.SubnetId!, s.AvailabilityZone!]));
  }

  async familyTypes(family: string): Promise<InstanceTypeInfo[]> {
    const out: InstanceTypeInfo[] = [];
    let NextToken: string | undefined;
    do {
      const page = await this.client.send(new DescribeInstanceTypesCommand({
        Filters: [{ Name: "instance-type", Values: [`${family}.*`] }, { Name: "processor-info.supported-architecture", Values: ["x86_64"] }], NextToken,
      }));
      for (const t of page.InstanceTypes ?? []) {
        if (t.InstanceType && !t.BareMetal) out.push({ type: t.InstanceType, vcpus: t.VCpuInfo?.DefaultVCpus ?? 0, memoryGb: (t.MemoryInfo?.SizeInMiB ?? 0) / 1024 });
      }
      NextToken = page.NextToken;
    } while (NextToken);
    return out;
  }


}
