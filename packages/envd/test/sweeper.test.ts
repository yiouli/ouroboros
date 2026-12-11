/**
 * The account sweeper's rules (design §12.5): planSweep is a pure function of the Pixie resources in a
 * region and the time, one step at most per resource, one row of the section's table per case.
 */
import { describe, expect, it } from "vitest";
import { sweep } from "../src/sweeper/handler.js";
import { planSweep, type SweepResource } from "../src/sweeper/rules.js";

const NOW = Date.UTC(2026, 9, 29, 12);
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const HOUR = 3_600_000;
const PAST = iso(NOW - HOUR);
const FUTURE = iso(NOW + HOUR);
const base = { "pixie:managed": "true", "pixie:machine": "m1" };

const instance = (o: Partial<SweepResource> & { tags?: Record<string, string> }): SweepResource =>
  ({ kind: "instance", id: "i-1", state: "running", rootVolumeId: "vol-root", ...o, tags: { ...base, ...o.tags } });
const volume = (o: Partial<SweepResource> & { tags?: Record<string, string> }): SweepResource =>
  ({ kind: "volume", id: "vol-1", state: "available", ...o, tags: { ...base, ...o.tags } });
const snapshot = (o: Partial<SweepResource> & { tags?: Record<string, string> }): SweepResource =>
  ({ kind: "snapshot", id: "snap-1", state: "completed", ...o, tags: { ...base, ...o.tags } });

describe("planSweep: a resource with no readable pixie:expires (SWP-2)", () => {
  it("is given now plus its pixie:hold, and nothing else happens to it that run", () => {
    expect(planSweep([instance({ state: "stopped", tags: { "pixie:hold": "600" } })], NOW)).toEqual([{ kind: "tag", id: "i-1", expires: iso(NOW + 600_000) }]);
  });

  it("falls back to its kind's default when pixie:hold is missing or unreadable: 14 days for the builder, 3 days for a snapshot, 2 hours otherwise", () => {
    const steps = planSweep([
      instance({ id: "i-env", tags: { "pixie:env": "env_1" } }),
      instance({ id: "i-bld", state: "stopped", tags: { "pixie:role": "builder", "pixie:hold": "soon" } }),
      volume({ id: "vol-bld", tags: { "pixie:role": "builder" } }),
      volume({ id: "vol-x" }),
      snapshot({ id: "snap-x" }),
    ], NOW);
    expect(steps).toEqual([
      { kind: "tag", id: "i-env", expires: iso(NOW + 2 * HOUR) },
      { kind: "tag", id: "i-bld", expires: iso(NOW + 14 * 24 * HOUR) },
      { kind: "tag", id: "vol-bld", expires: iso(NOW + 14 * 24 * HOUR) },
      { kind: "tag", id: "vol-x", expires: iso(NOW + 2 * HOUR) },
      { kind: "tag", id: "snap-x", expires: iso(NOW + 3 * 24 * HOUR) },
    ]);
  });

  it("reads a malformed pixie:expires as missing, so it never deletes anything early", () => {
    for (const bad of ["tomorrow", "2026-10-28", "2026-10-28 11:00:00", "2026-13-40T99:00:00Z", ""]) {
      expect(planSweep([volume({ tags: { "pixie:expires": bad, "pixie:hold": "60" } })], NOW), bad).toEqual([{ kind: "tag", id: "vol-1", expires: iso(NOW + 60_000) }]);
    }
  });
});

describe("planSweep: past its hold (SWP-1)", () => {
  it("stops a running instance", () => {
    expect(planSweep([instance({ tags: { "pixie:expires": PAST, "pixie:env": "env_1" } })], NOW)).toEqual([{ kind: "stop", id: "i-1" }]);
  });

  it("snapshots a stopped environment's root, tagged with the instance's tags, pixie:snapshot-of and a 3-day hold", () => {
    const tags = { ...base, "pixie:env": "env_1", "pixie:expires": PAST, "pixie:hold": "7200", Name: "pixie-env_1" };
    expect(planSweep([instance({ state: "stopped", tags })], NOW)).toEqual([{
      kind: "snapshot", instanceId: "i-1", volumeId: "vol-root",
      tags: { ...tags, "pixie:snapshot-of": "i-1", "pixie:hold": "259200", "pixie:expires": iso(NOW + 72 * HOUR) },
    }]);
  });

  it("terminates a stopped environment once its snapshot has completed, and leaves the snapshot to its own hold", () => {
    const steps = planSweep([
      instance({ state: "stopped", tags: { "pixie:env": "env_1", "pixie:expires": PAST } }),
      snapshot({ snapshotOf: "i-1", tags: { "pixie:env": "env_1", "pixie:expires": iso(NOW + 72 * HOUR) } }),
    ], NOW);
    expect(steps).toEqual([{ kind: "terminate", id: "i-1" }]);
  });

  it("terminates a stopped instance without pixie:env, such as the builder, with no snapshot", () => {
    expect(planSweep([instance({ state: "stopped", tags: { "pixie:role": "builder", "pixie:expires": PAST } })], NOW)).toEqual([{ kind: "terminate", id: "i-1" }]);
  });

  it("terminates a per-build builder past its hold in any live state, since it keeps nothing worth stopping for (GH-983)", () => {
    const build = { "pixie:role": "builder", "pixie:build": "bld_1", "pixie:expires": PAST };
    expect(planSweep([instance({ state: "running", tags: build }), instance({ id: "i-2", state: "pending", tags: build })], NOW))
      .toEqual([{ kind: "terminate", id: "i-1" }, { kind: "terminate", id: "i-2" }]);
    expect(planSweep([instance({ state: "running", tags: { ...build, "pixie:expires": FUTURE } })], NOW)).toEqual([]);
  });

  it("terminates a pool's stopped builder past its hold, and stops one past it that still runs (GH-983)", () => {
    const pool = { "pixie:role": "builder", "pixie:pool": "ready", "pixie:expires": PAST };
    expect(planSweep([instance({ state: "stopped", tags: pool }), instance({ id: "i-2", state: "running", tags: pool })], NOW))
      .toEqual([{ kind: "terminate", id: "i-1" }, { kind: "stop", id: "i-2" }]);
    expect(planSweep([instance({ state: "stopped", tags: { ...pool, "pixie:expires": FUTURE } })], NOW)).toEqual([]);
  });

  it("deletes an available volume, and leaves one still attached", () => {
    expect(planSweep([volume({ tags: { "pixie:role": "builder", "pixie:expires": PAST } }), volume({ id: "vol-2", state: "in-use", tags: { "pixie:expires": PAST } })], NOW))
      .toEqual([{ kind: "deleteVolume", id: "vol-1" }]);
  });

  it("deletes a snapshot past its own hold", () => {
    expect(planSweep([snapshot({ snapshotOf: "i-gone", tags: { "pixie:expires": PAST } })], NOW)).toEqual([{ kind: "deleteSnapshot", id: "snap-1" }]);
  });

  it("does nothing to a resource still inside its hold, or to an instance between states", () => {
    expect(planSweep([
      instance({ tags: { "pixie:expires": FUTURE } }),
      instance({ id: "i-2", state: "stopped", tags: { "pixie:env": "env_2", "pixie:expires": FUTURE } }),
      instance({ id: "i-3", state: "stopping", tags: { "pixie:expires": PAST } }),
      instance({ id: "i-4", state: "pending", tags: { "pixie:expires": PAST } }),
      volume({ tags: { "pixie:expires": FUTURE } }),
      snapshot({ tags: { "pixie:expires": FUTURE } }),
    ], NOW)).toEqual([]);
  });
});

describe("planSweep: snapshots before termination (SWP-3)", () => {
  it("holds back termination while the snapshot is pending", () => {
    const steps = planSweep([
      instance({ state: "stopped", tags: { "pixie:env": "env_1", "pixie:expires": PAST } }),
      snapshot({ state: "pending", snapshotOf: "i-1", tags: { "pixie:expires": iso(NOW + 72 * HOUR) } }),
    ], NOW);
    expect(steps).toEqual([]);
  });

  it("snapshots again when the earlier snapshot failed, and keeps the instance", () => {
    const steps = planSweep([
      instance({ state: "stopped", tags: { "pixie:env": "env_1", "pixie:expires": PAST } }),
      snapshot({ state: "error", snapshotOf: "i-1", tags: { "pixie:expires": iso(NOW + 72 * HOUR) } }),
    ], NOW);
    expect(steps).toEqual([expect.objectContaining({ kind: "snapshot", instanceId: "i-1" })]);
  });

  it("never terminates on a completed snapshot of another instance", () => {
    const steps = planSweep([
      instance({ state: "stopped", tags: { "pixie:env": "env_1", "pixie:expires": PAST } }),
      snapshot({ snapshotOf: "i-other", tags: { "pixie:expires": FUTURE } }),
    ], NOW);
    expect(steps).toEqual([expect.objectContaining({ kind: "snapshot", instanceId: "i-1" })]);
  });
});

describe("planSweep: no exemptions (SWP-4)", () => {
  it("sweeps a resource past its hold whatever its Keep or other tags say", () => {
    const tags = { "pixie:expires": PAST, Keep: "true", "pixie:keep": "true", "pixie:protect": "yes" };
    expect(planSweep([instance({ tags }), volume({ tags }), snapshot({ tags })], NOW)).toEqual([
      { kind: "stop", id: "i-1" }, { kind: "deleteVolume", id: "vol-1" }, { kind: "deleteSnapshot", id: "snap-1" },
    ]);
  });
});

describe("planSweep: Pixie's resources only (SWP-5)", () => {
  it("plans nothing for a resource without pixie:managed=true, and the same plan for the same input", () => {
    const foreign: SweepResource = { kind: "volume", id: "vol-f", state: "available", tags: { "pixie:expires": PAST } };
    const notTrue: SweepResource = { kind: "volume", id: "vol-g", state: "available", tags: { "pixie:managed": "false", "pixie:expires": PAST } };
    expect(planSweep([foreign, notTrue], NOW)).toEqual([]);
    const input = [instance({ tags: { "pixie:expires": PAST } }), volume({})];
    expect(planSweep(input, NOW)).toEqual(planSweep(structuredClone(input), NOW));
  });
});

describe("the sweeper's handler (SWP-5, SWP-9)", () => {
  const ec2Answers = (): Record<string, unknown> => ({
    DescribeInstancesCommand: { Reservations: [{ Instances: [{
      InstanceId: "i-env", State: { Name: "running" }, RootDeviceName: "/dev/sda1",
      BlockDeviceMappings: [{ DeviceName: "/dev/sda1", Ebs: { VolumeId: "vol-root" } }, { DeviceName: "/dev/sdf", Ebs: { VolumeId: "vol-data" } }],
      Tags: [{ Key: "pixie:managed", Value: "true" }, { Key: "pixie:env", Value: "env_1" }, { Key: "pixie:expires", Value: PAST }],
    }] }] },
    DescribeVolumesCommand: { Volumes: [{ VolumeId: "vol-old", State: "available", Tags: [{ Key: "pixie:managed", Value: "true" }, { Key: "pixie:expires", Value: PAST }] }] },
    DescribeSnapshotsCommand: { Snapshots: [] },
  });
  function run(mode: string | undefined, hosted: { machine?: string; parameter?: string } = {}) {
    const answers = ec2Answers();
    const sent: { name: string; input: any }[] = [];
    const lines: string[] = [];
    const client = (c: any) => {
      sent.push({ name: c.constructor.name, input: c.input });
      return Promise.resolve(answers[c.constructor.name] ?? {});
    };
    return { sent, lines, result: sweep({ ec2: { send: client }, ssm: { send: client }, now: () => NOW, mode, log: (l) => lines.push(l), ...hosted }) };
  }

  it("ACX-18: the hosted stack's sweeper reads only its executor's resources and records its run in the executor's own parameter", async () => {
    const { sent, result } = run("report", { machine: "ex-1a2b3c4d", parameter: "/pixie/sweeper/ex-1a2b3c4d/last-run" });
    await result;
    for (const d of sent.filter((s) => s.name.startsWith("Describe"))) {
      expect(d.input.Filters).toEqual(expect.arrayContaining([{ Name: "tag:pixie:managed", Values: ["true"] }, { Name: "tag:pixie:machine", Values: ["ex-1a2b3c4d"] }]));
    }
    expect(sent.find((s) => s.name === "PutParameterCommand")!.input.Name).toBe("/pixie/sweeper/ex-1a2b3c4d/last-run");
  });

  it("reads only resources tagged pixie:managed=true, logs a plan naming each, acts on nothing in report mode, and records the run", async () => {
    const { sent, lines, result } = run("report");
    expect(await result).toEqual({ at: new Date(NOW).toISOString(), mode: "report", instances: 1, volumes: 1, snapshots: 0, steps: 2 });
    for (const d of sent.filter((s) => s.name.startsWith("Describe"))) expect(d.input.Filters).toEqual(expect.arrayContaining([{ Name: "tag:pixie:managed", Values: ["true"] }]));
    expect(sent.find((s) => s.name === "DescribeSnapshotsCommand")!.input.OwnerIds).toEqual(["self"]);
    expect(sent.map((s) => s.name).filter((n) => !n.startsWith("Describe"))).toEqual(["PutParameterCommand"]);
    const plan = JSON.parse(lines[0]!);
    expect(plan).toMatchObject({ msg: "sweep plan", mode: "report" });
    expect(plan.steps.map((s: { kind: string; target: string }) => [s.kind, s.target])).toEqual([["stop", "i-env"], ["deleteVolume", "vol-old"]]);
    const put = sent.find((s) => s.name === "PutParameterCommand")!.input;
    expect(put).toMatchObject({ Name: "/pixie/sweeper/last-run", Type: "String", Overwrite: true });
    expect(JSON.parse(put.Value)).toEqual(await result);
  });

  it("refuses a MODE it doesn't know, and records nothing when it can't read the region", async () => {
    await expect(run("delete-everything").result).rejects.toThrow(/MODE/);
    const sent: string[] = [];
    const broken = sweep({
      ec2: { send: (c: any) => (c.constructor.name === "DescribeVolumesCommand" ? Promise.reject(new Error("UnauthorizedOperation")) : Promise.resolve({})) },
      ssm: { send: (c: any) => { sent.push(c.constructor.name); return Promise.resolve({}); } },
      now: () => NOW, mode: "report", log: () => {},
    });
    await expect(broken).rejects.toThrow(/UnauthorizedOperation/);
    expect(sent).toEqual([]);
  });

  it("follows every page of each Describe call", async () => {
    let calls = 0;
    const r = await sweep({
      ec2: { send: (c: any) => {
        if (c.constructor.name !== "DescribeVolumesCommand") return Promise.resolve({});
        calls++;
        return Promise.resolve(c.input.NextToken ? { Volumes: [{ VolumeId: "vol-2", State: "in-use", Tags: [] }] } : { Volumes: [{ VolumeId: "vol-1", State: "in-use", Tags: [] }], NextToken: "p2" });
      } },
      ssm: { send: () => Promise.resolve({}) }, now: () => NOW, mode: "report", log: () => {},
    });
    expect(calls).toBe(2);
    expect(r.volumes).toBe(2);
  });
});

describe("the sweeper enforcing its plan (SWP-13)", () => {
  const managed = [{ Key: "pixie:managed", Value: "true" }];
  const answers: Record<string, unknown> = {
    DescribeInstancesCommand: { Reservations: [{ Instances: [
      { InstanceId: "i-run", State: { Name: "running" }, Tags: [...managed, { Key: "pixie:expires", Value: PAST }] },
      { InstanceId: "i-env", State: { Name: "stopped" }, RootDeviceName: "/dev/sda1", BlockDeviceMappings: [{ DeviceName: "/dev/sda1", Ebs: { VolumeId: "vol-root" } }],
        Tags: [...managed, { Key: "pixie:env", Value: "env_1" }, { Key: "pixie:expires", Value: PAST }] },
      { InstanceId: "i-done", State: { Name: "stopped" }, Tags: [...managed, { Key: "pixie:env", Value: "env_2" }, { Key: "pixie:expires", Value: PAST }] },
      { InstanceId: "i-new", State: { Name: "running" }, Tags: managed },
    ] }] },
    DescribeVolumesCommand: { Volumes: [{ VolumeId: "vol-old", State: "available", Tags: [...managed, { Key: "pixie:expires", Value: PAST }] }] },
    DescribeSnapshotsCommand: { Snapshots: [
      { SnapshotId: "snap-done", State: "completed", Tags: [...managed, { Key: "pixie:snapshot-of", Value: "i-done" }, { Key: "pixie:expires", Value: FUTURE }] },
      { SnapshotId: "snap-old", State: "completed", Tags: [...managed, { Key: "pixie:expires", Value: PAST }] },
    ] },
  };
  function enforce(fail?: string) {
    const sent: { name: string; input: any }[] = [];
    const send = (c: any) => {
      sent.push({ name: c.constructor.name, input: c.input });
      if (c.constructor.name === fail) return Promise.reject(Object.assign(new Error("UnauthorizedOperation"), { name: "UnauthorizedOperation" }));
      return Promise.resolve(answers[c.constructor.name] ?? {});
    };
    return { sent, result: sweep({ ec2: { send }, ssm: { send }, now: () => NOW, mode: undefined, log: () => {} }) };
  }

  it("is the default, and carries out each step as one EC2 call: stop, snapshot with its tags, terminate, delete, and tag", async () => {
    const { sent, result } = enforce();
    expect((await result).mode).toBe("enforce");
    const acts = sent.filter((s) => !s.name.startsWith("Describe") && s.name !== "PutParameterCommand");
    expect(acts.map((s) => s.name)).toEqual([
      "StopInstancesCommand", "CreateSnapshotCommand", "TerminateInstancesCommand", "CreateTagsCommand", "DeleteVolumeCommand", "DeleteSnapshotCommand",
    ]);
    expect(acts[0]!.input).toEqual({ InstanceIds: ["i-run"] });
    expect(acts[1]!.input).toMatchObject({ VolumeId: "vol-root", TagSpecifications: [{ ResourceType: "snapshot", Tags: expect.arrayContaining([
      { Key: "pixie:env", Value: "env_1" }, { Key: "pixie:snapshot-of", Value: "i-env" }, { Key: "pixie:hold", Value: "259200" }, { Key: "pixie:managed", Value: "true" },
    ]) }] });
    expect(acts[2]!.input).toEqual({ InstanceIds: ["i-done"] });
    expect(acts[3]!.input).toEqual({ Resources: ["i-new"], Tags: [{ Key: "pixie:expires", Value: iso(NOW + 2 * HOUR) }] });
    expect(acts[4]!.input).toEqual({ VolumeId: "vol-old" });
    expect(acts[5]!.input).toEqual({ SnapshotId: "snap-old" });
    expect(sent.at(-1)!.name).toBe("PutParameterCommand");
  });

  it("carries out the other steps when one fails, then fails the run without recording it, so the alarm fires and envd sees no fresh success", async () => {
    const { sent, result } = enforce("CreateSnapshotCommand");
    await expect(result).rejects.toThrow(/1 of 6 sweep steps failed: snapshot i-env/);
    expect(sent.map((s) => s.name)).toContain("DeleteSnapshotCommand");
    expect(sent.map((s) => s.name)).not.toContain("PutParameterCommand");
  });
});
