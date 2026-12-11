/**
 * The AWS sweep for live test and audit runs (test/sweep-aws.mjs), run for real with `aws` replaced on PATH
 * by a recorder that answers the describe calls from fixtures.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

const SCRIPT = join(import.meta.dirname, "sweep-aws.mjs");
const OLD = new Date(Date.now() - 3 * 3_600_000).toISOString();
const NEW = new Date(Date.now() - 5 * 60_000).toISOString();
const tags = (machine: string, extra: Record<string, string> = {}) =>
  Object.entries({ "pixie:managed": "true", "pixie:machine": machine, ...extra }).map(([Key, Value]) => ({ Key, Value }));

let box: string;
const calls = () => (existsSync(join(box, "calls")) ? readFileSync(join(box, "calls"), "utf8").trim().split("\n").filter(Boolean) : []);
const mutating = () => calls().filter((c) => /^(ec2 terminate-instances|ec2 delete-volume|ecr delete-repository|ssm delete-parameter|iam delete-role|iam detach-role-policy)/.test(c));
const sweep = (...a: string[]) => spawnSync("node", [SCRIPT, "--region", "us-east-2", "--profile", "p", ...a], {
  encoding: "utf8", env: { ...process.env, PATH: `${join(box, "bin")}:${process.env.PATH}`, PIXIE_ENV_HOME: join(box, "home"), BOX: box },
});

beforeEach(() => {
  box = mkdtempSync(join(tmpdir(), "sweep-"));
  for (const d of ["bin", "home"]) mkdirSync(join(box, d));
  // This machine's own id carries a test prefix, as an audit's daemon home would: it's still left alone.
  writeFileSync(join(box, "home/config.yaml"), "machine_id: audit-mine\n");
  writeFileSync(join(box, "ec2-describe-instances"), JSON.stringify({ Reservations: [{ Instances: [
    { InstanceId: "i-bld", LaunchTime: OLD, State: { Name: "stopped" }, Tags: tags("e2e-bld-1", { "pixie:role": "builder" }) },
    { InstanceId: "i-audit", LaunchTime: OLD, State: { Name: "running" }, Tags: tags("audit-2b9e5c") },
    { InstanceId: "i-mine", LaunchTime: OLD, State: { Name: "running" }, Tags: tags("audit-mine") },
    { InstanceId: "i-running-now", LaunchTime: NEW, State: { Name: "running" }, Tags: tags("e2e-2") },
    { InstanceId: "i-dev", LaunchTime: OLD, State: { Name: "running" }, Tags: tags("magicbox") },
    { InstanceId: "i-exvm", LaunchTime: OLD, State: { Name: "running" }, Tags: tags("ex-0a1b2c3d") },
  ] }] }));
  writeFileSync(join(box, "ec2-describe-volumes"), JSON.stringify({ Volumes: [
    { VolumeId: "vol-data", CreateTime: OLD, Size: 60, Tags: tags("e2e-bld-1", { "pixie:volume": "builder-data" }), Attachments: [{ InstanceId: "i-bld", DeleteOnTermination: false }] },
    { VolumeId: "vol-root", CreateTime: OLD, Size: 50, Tags: tags("e2e-bld-1"), Attachments: [{ InstanceId: "i-bld", DeleteOnTermination: true }] },
    { VolumeId: "vol-orphan", CreateTime: OLD, Size: 10, Tags: tags("audit-cap-zone-2b9e5c", { "pixie:volume": "builder-data" }), Attachments: [] },
    { VolumeId: "vol-mine", CreateTime: OLD, Size: 500, Tags: tags("audit-mine", { "pixie:volume": "builder-data" }), Attachments: [] },
    { VolumeId: "vol-dev", CreateTime: OLD, Size: 500, Tags: tags("magicbox", { "pixie:volume": "builder-data" }), Attachments: [] },
  ] }));
  writeFileSync(join(box, "ecr-describe-repositories"), JSON.stringify({ repositories: [
    { repositoryName: "rbb/e2e-bld-1-a", createdAt: OLD },
    { repositoryName: "rbb/audit-2b9e5c-gc", createdAt: OLD },
    { repositoryName: "rbb/e2e-bld-2-a", createdAt: NEW },
    { repositoryName: "rbb/docs-backend", createdAt: OLD },
  ] }));
  // Relay-key parameters: ex-0a1b2c3d's VM is still there and ex-1a2b3c4d's stack is, so both executors exist;
  // ex-2b3c4d5e is gone, and so is ex-3c4d5e6f, whose parameter is too new to take.
  writeFileSync(join(box, "cloudformation-describe-stacks"), JSON.stringify({ Stacks: [
    { StackName: "pixie-envd", StackId: "arn:aws:cloudformation:us-east-2:123456789012:stack/pixie-envd/1a2b3c4d-0000-4000-8000-000000000000" },
  ] }));
  writeFileSync(join(box, "ssm-describe-parameters"), JSON.stringify({ Parameters: [
    { Name: "/pixie-env/ex-0a1b2c3d/relay-key", LastModifiedDate: OLD },
    { Name: "/pixie-env/ex-1a2b3c4d/relay-key", LastModifiedDate: OLD },
    { Name: "/pixie-env/ex-2b3c4d5e/relay-key", LastModifiedDate: OLD },
    { Name: "/pixie-env/ex-3c4d5e6f/relay-key", LastModifiedDate: NEW },
    { Name: "/pixie-env/ex-2b3c4d5e/audit-cursor", LastModifiedDate: OLD },
  ] }));
  // Self-delete roles test stacks keep: pixie-envd's stack still exists; pixie-e2e-acc-1's is gone; pixie-e2e-acc-2's role
  // is too new to take; the untagged one names no stack.
  writeFileSync(join(box, "iam-list-roles"), JSON.stringify({ Roles: [
    { RoleName: "sd-live", CreateDate: OLD }, { RoleName: "sd-gone", CreateDate: OLD }, { RoleName: "sd-new", CreateDate: NEW }, { RoleName: "sd-untagged", CreateDate: OLD },
  ] }));
  for (const [role, stack] of [["sd-live", "pixie-envd"], ["sd-gone", "pixie-e2e-acc-1"], ["sd-new", "pixie-e2e-acc-2"]] as const) {
    writeFileSync(join(box, `iam-list-role-tags-${role}`), JSON.stringify({ Tags: [{ Key: "pixie:stack", Value: stack }] }));
  }
  writeFileSync(join(box, "iam-list-role-tags-sd-untagged"), JSON.stringify({ Tags: [] }));
  writeFileSync(join(box, "iam-list-role-policies"), JSON.stringify({ PolicyNames: ["delete-this-stack"] }));
  writeFileSync(join(box, "bin/aws"), `#!/bin/bash
echo "$*" | sed 's/ --region .*//' >> "$BOX/calls"
f="$BOX/$1-$2"; [ "$2" = list-role-tags ] && f="$f-$4"; [ -f "$f" ] && cat "$f"
true
`);
  chmodSync(join(box, "bin/aws"), 0o755);
});

describe("the AWS sweep for test and audit runs", () => {
  it("prints what it would remove and removes nothing without --yes", () => {
    const r = sweep();
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("instance i-bld (e2e-bld-1, stopped)");
    expect(r.stdout).toContain("volume vol-data (e2e-bld-1, 60 GB)");
    expect(r.stdout).toContain("repository rbb/audit-2b9e5c-gc");
    expect(r.stdout).toContain("dry run: pass --yes");
    expect(mutating()).toEqual([]);
  });

  it("with --yes, terminates the test runs' instances and deletes their outliving volumes and repositories, and nothing else", () => {
    const r = sweep("--yes");
    expect(r.status, r.stderr).toBe(0);
    expect(mutating()).toEqual([
      "ec2 terminate-instances --instance-ids i-bld i-audit",
      "ec2 delete-volume --volume-id vol-data",
      "ec2 delete-volume --volume-id vol-orphan",
      "ecr delete-repository --repository-name rbb/e2e-bld-1-a --force",
      "ecr delete-repository --repository-name rbb/audit-2b9e5c-gc --force",
    ]);
    // Each volume is deleted only once the terminated instance has let it go.
    expect(calls()).toContain("ec2 wait volume-available --volume-ids vol-data");
  });

  it("names what it couldn't remove and exits 1", () => {
    writeFileSync(join(box, "bin/aws"), `#!/bin/bash
echo "$*" | sed 's/ --region .*//' >> "$BOX/calls"
[ "$2" = delete-volume ] && { echo "UnauthorizedOperation" >&2; exit 254; }
f="$BOX/$1-$2"; [ -f "$f" ] && cat "$f"
true
`);
    const r = sweep("--yes");
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/left in us-east-2:\n {2}volume vol-data: aws ec2 delete-volume: UnauthorizedOperation\n {2}volume vol-orphan/);
  });

  it("takes what a throwaway account executor left only with --executors (RLY-9 cleanup)", () => {
    expect(sweep().stdout).not.toContain("i-exvm");
    const r = sweep("--executors");
    expect(r.stdout).toContain("instance i-exvm (ex-0a1b2c3d, running)");
    expect(r.stdout).not.toContain("i-dev");
  });

  it("with --executors, deletes the relay-key parameters of executors that no longer exist, and only those", () => {
    expect(sweep("--yes").stdout).not.toContain("parameter");
    expect(calls().filter((c) => c.startsWith("ssm "))).toEqual([]);
    const r = sweep("--executors");
    expect(r.stdout).toContain("parameter /pixie-env/ex-2b3c4d5e/relay-key (executor ex-2b3c4d5e is gone)");
    expect(mutating().filter((c) => c.startsWith("ssm "))).toEqual([]);
    const y = sweep("--executors", "--yes");
    expect(y.status, y.stderr).toBe(0);
    expect(mutating().filter((c) => c.startsWith("ssm "))).toEqual(["ssm delete-parameter --name /pixie-env/ex-2b3c4d5e/relay-key"]);
  });

  it("with --executors, removes the self-delete roles whose stacks are gone, past the cutoff, and only those", () => {
    // Without --executors it doesn't look.
    expect(sweep("--yes").stdout).not.toContain("role ");
    expect(calls().some((c) => c.startsWith("iam "))).toBe(false);
    const dry = sweep("--executors");
    expect(dry.stdout).toContain("role sd-gone (stack pixie-e2e-acc-1 is gone)");
    expect(dry.stdout).not.toMatch(/role sd-(live|new|untagged)/);
    const r = sweep("--executors", "--yes");
    expect(r.status, r.stderr).toBe(0);
    const iam = mutating().filter((c) => c.startsWith("iam "));
    expect(iam).toEqual(["iam delete-role-policy --role-name sd-gone --policy-name delete-this-stack --profile p", "iam delete-role --role-name sd-gone --profile p"].map((c) => c.replace(/ --profile p$/, "")).map((c) => expect.stringContaining(c)));
    expect(calls().filter((c) => /delete-role .*sd-(live|new|untagged)/.test(c))).toEqual([]);
  });

  it("refuses to run without a region", () => {
    expect(spawnSync("node", [SCRIPT], { encoding: "utf8" }).status).toBe(64);
  });
});
