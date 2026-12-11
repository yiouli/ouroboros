/**
 * Acceptance check 13 (design §16): deleting the stack leaves `describe-instances` (filtered by the executor's tag and
 * `Name=instance-state-name,Values=pending,running,shutting-down,stopping,stopped`), `describe-volumes`,
 * `describe-snapshots` and `describe-repositories` filtered by the executor's tag or prefixes empty. Before deletion,
 * `describe-security-groups` shows zero ingress rules on the executor's and the VMs' groups, and
 * `describe-network-interfaces` shows no public IP on any of their interfaces, so no connection into them can start
 * outside the account (G6).
 *
 * It runs last: it deletes the session's stack, with its environment running (check 12 left it ready).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { MIN } from "./harness.js";
import { HOSTED, SANDBOX, REGION, api, aws, awsJson, ingressFindings, log, publicIpFindings, ready, sh, stackResource, taggedInstances, update, type Session } from "./hosted.js";

describe.skipIf(!HOSTED)("check 13: no way in before, nothing left after the stack's deletion (PIXIE_ENV_E2E_BYOC=1)", () => {
  let s: Session;

  beforeAll(async () => {
    s = await ready();
    // Its VM must run for its interfaces to show what they carry: should check 12 have left the env asleep (live run 3,
    // where check 12 failed before its env_up), it is woken first.
    if (!taggedInstances("pixie:env", s.envId!, "running").length) {
      const up = await (await api(s)).call("env.up", { worktree: s.wt!, waitSeconds: 600 });
      log(`woke the env for check 13: ${up.phase}`);
    }
  }, 3 * 60 * MIN);

  it("before deletion: zero ingress rules on the executor's and the VMs' groups, and no public IP on any of their interfaces", () => {
    const groups = [stackResource(s, "ExecutorSecurityGroup"), stackResource(s, "VmSecurityGroup")];
    const described = awsJson(SANDBOX, "ec2", "describe-security-groups", "--group-ids", ...groups).SecurityGroups as { GroupId: string; IpPermissions: unknown[] }[];
    expect(described.map((g) => g.GroupId).sort()).toEqual([...groups].sort());
    expect(ingressFindings(described)).toEqual([]);
    const enis = awsJson(SANDBOX, "ec2", "describe-network-interfaces", "--filters", `Name=group-id,Values=${groups.join(",")}`).NetworkInterfaces as
      { NetworkInterfaceId: string; Groups: { GroupId: string }[]; Attachment?: { InstanceId?: string } }[];
    // The executor's interface and the running environment's VM's are among them.
    const attached = new Set(enis.map((e) => e.Attachment?.InstanceId).filter(Boolean));
    const vm = taggedInstances("pixie:env", s.envId!, "running")[0];
    expect(vm, "the environment's VM runs").toBeTruthy();
    expect(attached.has(vm!.InstanceId)).toBe(true);
    expect(enis.some((e) => e.Groups.some((g) => g.GroupId === groups[0]))).toBe(true);
    console.log(`interfaces: ${enis.map((e) => `${e.NetworkInterfaceId}@${e.Attachment?.InstanceId ?? "-"}`).join(", ")}`);
    expect(publicIpFindings(enis as never)).toEqual([]);
  }, 5 * MIN);

  it("deleting the stack leaves no instance, volume, snapshot or repository of the executor's", () => {
    // There is something of each kind to remove: the env's VM, its volume, the env's repositories. Each build's VM was
    // terminated when its build ended (GH-983), so none is left to count.
    const repos = () => (awsJson(SANDBOX, "ecr", "describe-repositories").repositories as { repositoryName: string }[]).filter((r) => r.repositoryName.startsWith(`pixie/${s.executorId}/`));
    expect(taggedInstances("pixie:machine", s.executorId!).length).toBeGreaterThanOrEqual(1);
    expect((awsJson(SANDBOX, "ec2", "describe-volumes", "--filters", `Name=tag:pixie:machine,Values=${s.executorId}`).Volumes as unknown[]).length).toBeGreaterThanOrEqual(1);
    expect(repos().length).toBeGreaterThanOrEqual(5);
    log(`delete-stack ${s.stack}`);
    aws(SANDBOX, "cloudformation", "delete-stack", "--stack-name", s.stack!);
    sh("aws", ["cloudformation", "wait", "stack-delete-complete", "--stack-name", s.stack!, "--profile", SANDBOX, "--region", REGION]);
    update(s, { stackDeleted: true });
    const states = "pending,running,shutting-down,stopping,stopped";
    expect(taggedInstances("pixie:machine", s.executorId!, states).map((i) => i.InstanceId)).toEqual([]);
    expect(taggedInstances("pixie:executor", s.executorId!, states).map((i) => i.InstanceId)).toEqual([]);
    const tag = ["--filters", `Name=tag:pixie:machine,Values=${s.executorId}`];
    expect(awsJson(SANDBOX, "ec2", "describe-volumes", ...tag).Volumes).toEqual([]);
    expect(awsJson(SANDBOX, "ec2", "describe-snapshots", "--owner-ids", "self", ...tag).Snapshots).toEqual([]);
    expect(repos()).toEqual([]);
  }, 60 * MIN);
});
