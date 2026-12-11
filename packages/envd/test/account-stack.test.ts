/**
 * The account stack (design §13.4, §13.5, §14.4, increment 21): onboarding/account-stack.yaml and its guard rules,
 * the release's rendering of it, and its custom resource's Python, run against a stand-in boto3.
 *
 * ACX-8: what the stack creates, with design §13.5's parameters and outputs. ACX-9: the custom resource returns the
 * fingerprint the executor writes to /pixie-env/<id>/relay-key. ACX-10: deleting the stack scales the executor to
 * zero, then removes every instance, volume, snapshot and image tagged with it, its repositories, secrets and the
 * bucket's objects, before CloudFormation removes the rest. ACX-11: cfn-lint and cfn-guard pass, and each guard rule
 * fails a template that breaks it. ACX-18: the sweeper in this region and, through a StackSet, in SweeperRegions.
 * ACX-2: build:executor's rendering carries the installer and the sweeper inline, and the inline sweeper runs.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { parse, type ScalarTag, type CollectionTag } from "yaml";
// @ts-expect-error: a plain .mjs script, without types
import { inlineSweeper, renderStack } from "../scripts/render-stack.mjs";

const ONBOARDING = join(import.meta.dirname, "../onboarding");
const TEMPLATE = readFileSync(join(ONBOARDING, "account-stack.yaml"), "utf8");
const REGION = readFileSync(join(ONBOARDING, "sweeper-region.yaml"), "utf8");
const GUARD = join(ONBOARDING, "account-stack.guard");
const tmp = () => mkdtempSync(join(tmpdir(), "pixie-stack-"));
const has = (bin: string) => spawnSync("sh", ["-c", `command -v ${bin}`]).status === 0;
/** The gate installs both; elsewhere the checks that need them say they were skipped. */
const CFN = has("cfn-lint") && has("cfn-guard");

/** CloudFormation's short-form tags as the long form, so the template parses as data. */
const fn = (tag: string, name: string): (ScalarTag | CollectionTag)[] => [
  { tag: `!${tag}`, resolve: (v: unknown) => ({ [name]: v }) } as ScalarTag,
  { tag: `!${tag}`, collection: "seq", resolve: (v: { toJSON(): unknown }) => ({ [name]: v.toJSON() }) } as unknown as CollectionTag,
  { tag: `!${tag}`, collection: "map", resolve: (v: { toJSON(): unknown }) => ({ [name]: v.toJSON() }) } as unknown as CollectionTag,
];
const TAGS = [["Ref", "Ref"], ["Sub", "Fn::Sub"], ["GetAtt", "Fn::GetAtt"], ["Join", "Fn::Join"], ["Select", "Fn::Select"], ["Split", "Fn::Split"], ["If", "Fn::If"],
  ["Equals", "Fn::Equals"], ["Not", "Fn::Not"], ["GetAZs", "Fn::GetAZs"], ["Base64", "Fn::Base64"]].flatMap(([t, n]) => fn(t!, n!));
const load = (text: string) => parse(text, { customTags: TAGS }) as { Parameters: Record<string, any>; Resources: Record<string, any>; Outputs: Record<string, any>; Conditions: Record<string, any> };
const T = load(TEMPLATE);
const R = T.Resources;
/** The shared cluster's three switches (docs/hosted-envd-service), each off unless its parameter says otherwise. */
const SWITCHES = { RegistryTokens: false, StopOnlySelf: false, CleanupByExecutor: false };
/** `node` with every Fn::If on one of `on`'s conditions replaced by the branch it takes, and what a branch drops removed. */
const resolveIfs = (node: any, on: Record<string, boolean>): any => {
  if (Array.isArray(node)) return node.map((n) => resolveIfs(n, on)).filter((n) => !(n && typeof n === "object" && n.Ref === "AWS::NoValue"));
  if (!node || typeof node !== "object") return node;
  const iff = node["Fn::If"];
  if (Array.isArray(iff) && iff[0] in on) return resolveIfs(on[iff[0]] ? iff[1] : iff[2], on);
  return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, resolveIfs(v, on)]));
};
/** A role's statements with the shared cluster's switches as given: all off, a connected account's stack, by default. */
const statements = (role: string, on: Partial<typeof SWITCHES> = {}) =>
  (resolveIfs(R[role].Properties.Policies, { ...SWITCHES, ...on }) as { PolicyDocument?: { Statement: any[] } }[]).flatMap((p) => p.PolicyDocument?.Statement ?? []);
const machineCondition = (s: any) => JSON.stringify(s.Condition ?? {}).includes("pixie:machine\":{\"Fn::GetAtt\":\"ExecutorIdParameter.Value\"}");

describe("ACX-8: what the account stack creates", () => {
  it("takes design §13.5's parameters and gives its outputs", () => {
    for (const p of ["EnrollmentToken", "ControlUrl", "Region", "SubnetIds", "ReleaseVersion", "ReleaseUrl", "ReleaseIdentity", "SweeperRegions"]) expect(T.Parameters[p], p).toBeDefined();
    expect(T.Parameters.EnrollmentToken.NoEcho).toBe(true);
    expect(T.Parameters.ReleaseVersion.Default).toBe("latest");
    expect(T.Parameters.ReleaseIdentity.Default).toBe("sigstore:https://token.actions.githubusercontent.com#https://github.com/yiouli/pixie-swe/.github/workflows/release-executor.yml@refs/heads/main");
    for (const o of ["ExecutorId", "ExecutorKeyFingerprint", "ProfileBucket", "KmsKeyArn", "VmSubnetIds", "VmSecurityGroupId", "VmInstanceProfile", "BuilderInstanceProfile", "EcrRegistry"]) expect(T.Outputs[o], o).toBeDefined();
    // No parameter is an AWS credential.
    expect(Object.keys(T.Parameters).filter((k) => /access|secret|credential/i.test(k))).toEqual([]);
  });

  it("the executor's id is ex- and 8 hex characters of the stack's id, named once", () => {
    expect(JSON.stringify(R.ExecutorIdParameter.Properties.Value)).toBe(JSON.stringify({ "Fn::Join": ["", ["ex-", { "Fn::Select": [0, { "Fn::Split": ["-", { "Fn::Select": [2, { "Fn::Split": ["/", { Ref: "AWS::StackId" }] }] }] }] }]] }));
  });

  it("a new VPC with private subnets, a NAT gateway and the endpoints SSM, S3 and Secrets Manager need, or the given subnets", () => {
    expect(T.Conditions.NewVpc).toBeDefined();
    for (const k of ["Vpc", "PrivateSubnetA", "PrivateSubnetB", "Nat"]) expect(R[k].Condition).toBe("NewVpc");
    const services = Object.values(R).filter((r: any) => r.Type === "AWS::EC2::VPCEndpoint").map((r: any) => JSON.stringify(r.Properties.ServiceName).replace(/.*\}\.([a-z0-9]+)".*/, "$1"));
    expect(services.sort()).toEqual(["ec2messages", "s3", "secretsmanager", "ssm", "ssmmessages"]);
    for (const k of ["PrivateSubnetA", "PrivateSubnetB"]) expect(R[k].Properties.MapPublicIpOnLaunch).toBe(false);
    expect(JSON.stringify(R.ExecutorGroup.Properties.VPCZoneIdentifier)).toContain("SubnetIds");
  });

  it("the VM security group has zero ingress; the VM profile pulls only the executor's repositories and stops only its environment VMs", () => {
    expect(R.VmSecurityGroup.Properties.SecurityGroupIngress).toBeUndefined();
    expect(R.ExecutorSecurityGroup.Properties.SecurityGroupIngress).toBeUndefined();
    const vm = statements("VmRole");
    expect(vm.flatMap((s) => [s.Action].flat())).toEqual(["ecr:GetAuthorizationToken", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability", "ec2:StopInstances"]);
    // Its idle expiry's stop (decisions.md 2026-10-30): the executor's managed instances that carry pixie:env, in the stack's region.
    expect(vm.filter((s) => [s.Action].flat().some((a: string) => a.startsWith("ec2:")))).toEqual([{
      Sid: "StopSelf", Effect: "Allow", Action: "ec2:StopInstances", Resource: { "Fn::Sub": "arn:${AWS::Partition}:ec2:${AWS::Region}:${AWS::AccountId}:instance/*" },
      Condition: {
        StringEquals: { "aws:ResourceTag/pixie:machine": { "Fn::GetAtt": "ExecutorIdParameter.Value" }, "aws:ResourceTag/pixie:managed": "true" },
        Null: { "aws:ResourceTag/pixie:env": "false" },
      },
    }]);
    expect(JSON.stringify(vm[1].Resource)).toContain("repository/pixie/${Ex}/*");
  });

  it("the bucket is encrypted with the stack's key, private and TLS-only; there's a log group and a builder profile", () => {
    const b = R.Bucket.Properties;
    expect(b.BucketEncryption.ServerSideEncryptionConfiguration[0].ServerSideEncryptionByDefault).toEqual({ SSEAlgorithm: "aws:kms", KMSMasterKeyID: { "Fn::GetAtt": "Key.Arn" } });
    expect(Object.values(b.PublicAccessBlockConfiguration)).toEqual([true, true, true, true]);
    expect(R.BucketPolicy.Properties.PolicyDocument.Statement[0]).toMatchObject({ Effect: "Deny", Condition: { Bool: { "aws:SecureTransport": "false" } } });
    expect(R.Key.Properties.EnableKeyRotation).toBe(true);
    expect(R.AuditLog.Type).toBe("AWS::Logs::LogGroup");
    expect(R.BuilderProfile.Type).toBe("AWS::IAM::InstanceProfile");
  });

  it("the builder's role may stop only this executor's managed builders in the stack's region, and do nothing else in EC2", () => {
    const ec2 = statements("BuilderRole").filter((s) => [s.Action].flat().some((a: string) => a.startsWith("ec2:")));
    expect(ec2).toEqual([{
      Sid: "StopSelf", Effect: "Allow", Action: "ec2:StopInstances", Resource: { "Fn::Sub": "arn:${AWS::Partition}:ec2:${AWS::Region}:${AWS::AccountId}:instance/*" },
      Condition: { StringEquals: {
        "aws:ResourceTag/pixie:machine": { "Fn::GetAtt": "ExecutorIdParameter.Value" }, "aws:ResourceTag/pixie:role": "builder", "aws:ResourceTag/pixie:managed": "true",
      } },
    }]);
    // The environment VMs' role gains only its own stop.
    expect(statements("VmRole").flatMap((s) => [s.Action].flat()).filter((a: string) => a.startsWith("ec2:"))).toEqual(["ec2:StopInstances"]);
  });

  it("the executor is one instance in an Auto Scaling group of one, IMDSv2 hop 1, encrypted, without a public address, and not tagged as its own resource", () => {
    expect(R.ExecutorGroup.Properties).toMatchObject({ MinSize: "1", MaxSize: "1", DesiredCapacity: "1" });
    const lt = R.ExecutorTemplate.Properties.LaunchTemplateData;
    expect(lt.MetadataOptions).toMatchObject({ HttpTokens: "required", HttpPutResponseHopLimit: 1 });
    expect(lt.BlockDeviceMappings[0].Ebs.Encrypted).toBe(true);
    expect(lt.NetworkInterfaces[0].AssociatePublicIpAddress).toBe(false);
    // Its own reaper would otherwise take it for one of its VMs.
    expect(JSON.stringify([R.ExecutorGroup.Properties.Tags, lt.TagSpecifications])).not.toContain("pixie:machine");
  });

  it("the executor's role acts only on what's tagged with it, passes only the VM and builder roles, and reaches only its own bucket, secrets, key and log group", () => {
    const s = statements("ExecutorRole");
    const mutating = s.filter((x) => [x.Action].flat().some((a: string) => /^ec2:(Run|Start|Stop|Terminate|Create|Delete|Attach|Modify|Register|Deregister)/.test(a)));
    for (const x of mutating.filter((x) => !["LaunchInto", "LaunchWithGroup", "LaunchImage"].includes(x.Sid))) expect(machineCondition(x), x.Sid).toBe(true);
    expect(s.find((x) => x.Sid === "PassOnlyTheVmAndBuilderRoles")!.Resource).toEqual([{ "Fn::Sub": "${VmRole.Arn}" }, { "Fn::Sub": "${BuilderRole.Arn}" }]);
    expect(JSON.stringify(s.find((x) => x.Sid === "LaunchWithGroup")!.Resource)).toContain("security-group/${VmSecurityGroup.GroupId}");
    expect(JSON.stringify(s.find((x) => x.Sid === "OwnSecrets")!.Resource)).toContain("secret:pixie-env/${ExecutorIdParameter.Value}/*");
    // ProfileSecrets reads any secret under pixie-env/, so what keeps another executor's secrets out of reach is that
    // they are encrypted with that stack's own key: this role may use no KMS key but its own (design §14.5).
    const kms = s.filter((x) => [x.Action].flat().some((a: string) => a.startsWith("kms:")));
    expect(kms.map((x) => x.Resource)).toEqual([{ "Fn::Sub": "${Key.Arn}" }]);
    expect(JSON.stringify(s.find((x) => x.Sid === "OwnBucket")!.Resource)).toContain("${Bucket.Arn}/*");
    expect(s.find((x) => x.Sid === "SshDocumentOnly")!.Resource).toEqual({ "Fn::Sub": "arn:${AWS::Partition}:ssm:*::document/AWS-StartSSHSession" });
    // ACX-12: its only managed policy is SSM core, which grants neither ec2 mutations nor iam:PassRole; nothing besides
    // the inline statements above lets it act on an untagged instance or pass another role.
    expect(R.ExecutorRole.Properties.ManagedPolicyArns).toEqual([{ "Fn::Sub": "arn:${AWS::Partition}:iam::aws:policy/AmazonSSMManagedInstanceCore" }]);
    // Every trust policy names an AWS service; the StackSet's execution role alone trusts the stack's own StackSet
    // administration role (check 7, reworded 2026-10-31), never the account's root or another account.
    for (const [k, r] of Object.entries(R).filter(([, r]: [string, any]) => r.Type === "AWS::IAM::Role")) {
      for (const st of (r as any).Properties.AssumeRolePolicyDocument.Statement) {
        const p = JSON.stringify(st.Principal);
        if (k === "StackSetExecutionRole") expect(st.Principal, k).toEqual({ AWS: { "Fn::GetAtt": "StackSetAdminRole.Arn" } });
        // The registry role, made only with VmRegistryLogin token, is assumed by this stack's executor and nobody else.
        else if (k === "RegistryRole") expect(st.Principal, k).toEqual({ AWS: { "Fn::GetAtt": "ExecutorRole.Arn" } });
        else expect(Object.keys(st.Principal), k).toEqual(["Service"]);
        expect(p, k).not.toContain(":root");
      }
    }
  });

  it("the user-data writes /etc/pixie-executor.env with the six values of design §4.2 and installs the release through install-release.sh", () => {
    const sub = R.ExecutorTemplate.Properties.LaunchTemplateData.UserData["Fn::Base64"]["Fn::Sub"];
    const script = sub[0] as string;
    for (const k of ["PIXIE_EXECUTOR_ID=${Ex}", "PIXIE_CONTROL_URL=${ControlUrl}", "PIXIE_ENROLL_TOKEN=${EnrollmentToken}", "PIXIE_REGION=${AWS::Region}", "PIXIE_ACCOUNT_ID=${AWS::AccountId}", "PIXIE_BUCKET=${Bucket}"]) {
      expect(script).toContain(k);
    }
    expect(script).toMatch(/umask 077\ncat > \/etc\/pixie-executor\.env/);
    expect(script).toContain('/opt/pixie-executor/install-release.sh "${ReleaseUrl}" "${ReleaseVersion}" "${ReleaseIdentity}" --no-restart');
    expect(script).toContain("systemctl enable --now pixie-executor.service");
    expect(script).toMatch(/sha256sum -c -/);
  });
});

describe("the shared cluster's switches: what a VM's role may reach, and what the executor may delete (docs/hosted-envd-service)", () => {
  const actions = (ss: any[]) => ss.flatMap((x) => [x.Action].flat()) as string[];
  const PULL = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"];
  const PUSH = ["ecr:InitiateLayerUpload", "ecr:UploadLayerPart", "ecr:CompleteLayerUpload", "ecr:PutImage"];

  it("are three parameters whose defaults leave a connected account's stack as it is", () => {
    expect(T.Parameters.VmRegistryLogin).toMatchObject({ Default: "role", AllowedValues: ["role", "token"] });
    expect(T.Parameters.VmStopScope).toMatchObject({ Default: "executor", AllowedValues: ["executor", "self"] });
    expect(T.Parameters.TenantCleanup).toMatchObject({ Default: "off", AllowedValues: ["off", "on"] });
    expect(T.Conditions).toMatchObject({
      RegistryTokens: { "Fn::Equals": [{ Ref: "VmRegistryLogin" }, "token"] }, StopOnlySelf: { "Fn::Equals": [{ Ref: "VmStopScope" }, "self"] },
      CleanupByExecutor: { "Fn::Equals": [{ Ref: "TenantCleanup" }, "on"] },
    });
    // Off, the registry role doesn't exist and the executor's role has none of the switches' statements.
    expect(R.RegistryRole.Condition).toBe("RegistryTokens");
    expect(statements("ExecutorRole").map((x) => x.Sid)).not.toEqual(expect.arrayContaining(["AssumeRegistryRole"]));
    expect(actions(statements("ExecutorRole"))).not.toEqual(expect.arrayContaining(["ec2:DeleteVolume"]));
    expect(actions(statements("ExecutorRole")).filter((a) => /^ecr:.*Delete/.test(a))).toEqual([]);
  });

  it("VmRegistryLogin token: no VM's and no builder's role reaches the registry, and the executor assumes the one role that does", () => {
    const on = { RegistryTokens: true };
    expect(actions(statements("VmRole", on)).filter((a) => a.startsWith("ecr:"))).toEqual([]);
    expect(actions(statements("BuilderRole", on)).filter((a) => a.startsWith("ecr:"))).toEqual([]);
    // Both still stop themselves, and the VM role has nothing else.
    expect(actions(statements("VmRole", on))).toEqual(["ec2:StopInstances"]);
    expect(actions(statements("BuilderRole", on))).toEqual(["ec2:StopInstances"]);
    const registry = R.RegistryRole.Properties;
    expect(registry.RoleName).toEqual({ "Fn::Sub": ["pixie-env-registry-${Ex}", { Ex: { "Fn::GetAtt": "ExecutorIdParameter.Value" } }] });
    const rs = registry.Policies.flatMap((p: any) => p.PolicyDocument.Statement);
    expect(actions(rs)).toEqual(["ecr:GetAuthorizationToken", ...PULL, ...PUSH]);
    expect(JSON.stringify(rs[1].Resource)).toContain("repository/pixie/${Ex}/*");
    // No create and no delete: a session of it can pull and push, within whatever narrower policy the executor passes.
    expect(actions(rs).filter((a) => /Create|Delete|Put(?!Image)/.test(a))).toEqual([]);
    const assume = statements("ExecutorRole", on).find((x) => x.Sid === "AssumeRegistryRole")!;
    expect(assume).toMatchObject({ Effect: "Allow", Action: "sts:AssumeRole" });
    expect(JSON.stringify(assume.Resource)).toContain("role/pixie-env-registry-${ExecutorIdParameter.Value}");
    // The executor learns the switch from its environment file.
    expect(JSON.stringify(R.ExecutorTemplate)).toContain("PIXIE_VM_REGISTRY_LOGIN=${VmRegistryLogin}");
  });

  it("the four Tenant parameters default to empty, and each reaches the executor's environment under its own name", () => {
    const sub = R.ExecutorTemplate.Properties.LaunchTemplateData.UserData["Fn::Base64"]["Fn::Sub"][0] as string;
    for (const [param, env] of [["TenantInstanceTypes", "PIXIE_TENANT_INSTANCE_TYPES"],
      ["TenantBuilderTypes", "PIXIE_TENANT_BUILDER_TYPES"], ["TenantMaxRootGb", "PIXIE_TENANT_MAX_ROOT_GB"], ["TenantMaxEnvs", "PIXIE_TENANT_MAX_ENVS"]] as const) {
      expect(T.Parameters[param], param).toMatchObject({ Type: "String", Default: "" });
      expect(sub).toContain(`${env}=\${${param}}\n`);
    }
    // Each value lands on one line of an env file: a pattern keeps a newline, a quote or a space out of it.
    for (const [param, ok, bad] of [
      ["TenantInstanceTypes", "t3.medium,m7i-flex.xlarge", "t3.medium; rm -rf /"], ["TenantBuilderTypes", "t3.large", "$(id)"], ["TenantMaxRootGb", "100", "1e3"], ["TenantMaxEnvs", "40", "-1"]] as const) {
      const re = new RegExp(T.Parameters[param].AllowedPattern as string);
      expect(re.test(""), `${param} empty`).toBe(true);
      expect(re.test(ok), `${param} ${ok}`).toBe(true);
      expect(re.test(bad), `${param} ${bad}`).toBe(false);
    }
  });

  it("VmEgressPorts: empty leaves a VM's outbound traffic open, and 22,80,443 opens those three TCP ports and nothing else", () => {
    expect(T.Parameters.VmEgressPorts).toMatchObject({ Default: "", AllowedValues: ["", "22,80,443"] });
    expect(T.Conditions.LimitVmEgress).toEqual({ "Fn::Not": [{ "Fn::Equals": [{ Ref: "VmEgressPorts" }, ""] }] });
    const [cond, limited, open] = R.VmSecurityGroup.Properties.SecurityGroupEgress["Fn::If"];
    expect(cond).toBe("LimitVmEgress");
    expect(open).toEqual([{ IpProtocol: "-1", CidrIp: "0.0.0.0/0", Description: "environments may make outbound connections" }]);
    expect(limited.map((r: { IpProtocol: string; FromPort: number; ToPort: number; CidrIp: string }) => [r.IpProtocol, r.FromPort, r.ToPort, r.CidrIp]))
      .toEqual([["tcp", 22, 22, "0.0.0.0/0"], ["tcp", 80, 80, "0.0.0.0/0"], ["tcp", 443, 443, "0.0.0.0/0"]]);
    // Neither setting lets anything in: no VM can open a connection to another organization's.
    expect(R.VmSecurityGroup.Properties.SecurityGroupIngress).toBeUndefined();
    // The executor itself still reaches the control plane and AWS on any port.
    expect(R.ExecutorSecurityGroup.Properties.SecurityGroupEgress).toEqual([expect.objectContaining({ IpProtocol: "-1" })]);
  });

  it("VmStopScope self: a VM's and a builder's role may stop nothing, so each stops by its own OS shutdown", () => {
    for (const role of ["VmRole", "BuilderRole"]) {
      expect(actions(statements(role, { StopOnlySelf: true })).filter((a) => a.startsWith("ec2:")), role).toEqual([]);
      expect(statements(role).find((x) => x.Sid === "StopSelf"), role).toMatchObject({ Action: "ec2:StopInstances" });
    }
    // With both switches, a VM's role is the SSM agent's alone: nothing in it reaches another organization's resources.
    expect(statements("VmRole", { StopOnlySelf: true, RegistryTokens: true })).toEqual([]);
  });

  it("TenantCleanup on: the executor may delete only volumes tagged with it, and repositories and images under its own prefix", () => {
    const s = statements("ExecutorRole", { CleanupByExecutor: true });
    const volumes = s.find((x) => x.Sid === "DeleteOwnVolumes")!;
    expect(volumes).toMatchObject({ Effect: "Allow", Action: "ec2:DeleteVolume" });
    expect(machineCondition(volumes)).toBe(true);
    expect(JSON.stringify(volumes.Resource)).toContain(":volume/*");
    const images = s.find((x) => x.Sid === "DeleteOwnImages")!;
    expect(images.Action).toEqual(["ecr:DeleteRepository", "ecr:BatchDeleteImage"]);
    expect(JSON.stringify(images.Resource)).toContain("repository/pixie/${ExecutorIdParameter.Value}/*");
    // Finding them lists the account's repositories, which ECR allows only on repository/* (#555 7.3): that one
    // read action, and nothing that changes a repository, reaches past the executor's prefix.
    const list = s.find((x) => x.Sid === "ListRepositories")!;
    expect(list).toMatchObject({ Effect: "Allow", Action: "ecr:DescribeRepositories" });
    expect(JSON.stringify(list.Resource)).toContain(':repository/*"');
    // Its own secrets it may delete without the switch, as it always could.
    expect([s.find((x) => x.Sid === "OwnSecrets")!.Action].flat()).toContain("secretsmanager:DeleteSecret");
    // Every EC2 mutation the role gains still carries the executor's tag.
    expect(machineCondition(s.find((x) => [x.Action].flat().includes("ec2:DeleteVolume"))!)).toBe(true);
  });
});

describe("ACX-18: the account sweeper in each region the executor serves", () => {
  it("in this region directly, narrowed to the executor, with its schedule, log group, alarm and last-run parameter", () => {
    expect(R.Sweeper.Properties.Environment.Variables).toMatchObject({ MODE: "enforce", MACHINE: { "Fn::GetAtt": "ExecutorIdParameter.Value" } });
    expect(R.SweeperSchedule.Properties.ScheduleExpression).toBe("rate(15 minutes)");
    expect(R.SweeperErrors.Type).toBe("AWS::CloudWatch::Alarm");
    expect(JSON.stringify(R.SweeperParameter.Properties.Name)).toContain("/pixie/sweeper/${Ex}/last-run");
    for (const s of statements("SweeperRole").filter((x) => [x.Action].flat().some((a: string) => /^ec2:(Stop|Terminate|Delete|Create)/.test(a)))) expect(machineCondition(s), s.Sid).toBe(true);
    // The executor starts only once the sweeper's parameter is there.
    expect(R.ExecutorGroup.DependsOn).toContain("SweeperParameter");
  });

  it("in SweeperRegions through a self-managed StackSet the stack owns, so adding a region is a stack update", () => {
    const ss = R.RegionalSweepers;
    expect(ss.Condition).toBe("OtherRegions");
    expect(ss.Properties.PermissionModel).toBe("SELF_MANAGED");
    expect(ss.Properties.StackInstancesGroup[0]).toEqual({ DeploymentTargets: { Accounts: [{ Ref: "AWS::AccountId" }] }, Regions: { Ref: "SweeperRegions" } });
    const region = load(REGION).Resources;
    expect(region.Sweeper.Properties.Environment.Variables).toEqual({ MODE: "enforce", MACHINE: { Ref: "ExecutorId" }, PARAMETER: { "Fn::Sub": "/pixie/sweeper/${ExecutorId}/last-run" } });
    expect(region.Sweeper.Properties.Role).toEqual({ Ref: "SweeperRoleArn" });
    for (const k of ["SweeperSchedule", "SweeperInvoke", "SweeperErrors", "SweeperParameter", "SweeperLog"]) expect(region[k], k).toBeDefined();
  });
});

describe("ACX-11: cfn-lint and cfn-guard", () => {
  const lint = (file: string) => spawnSync("cfn-lint", [file], { encoding: "utf8" });
  const guard = (file: string) => spawnSync("cfn-guard", ["validate", "-d", file, "-r", GUARD, "--show-summary", "fail"], { encoding: "utf8" });
  const write = (text: string) => { const f = join(tmp(), "t.yaml"); writeFileSync(f, text); return f; };

  it.skipIf(!CFN)("pass on the template and on the region's", () => {
    const l = lint(join(ONBOARDING, "account-stack.yaml"));
    expect(l.status, l.stdout).toBe(0);
    expect(lint(join(ONBOARDING, "sweeper-region.yaml")).status).toBe(0);
    const g = guard(join(ONBOARDING, "account-stack.yaml"));
    expect(g.status, g.stdout).toBe(0);
  }, 60_000);

  it.skipIf(!CFN)("the guard fails a template with an ingress rule, a hop limit of 2, unencrypted EBS, or an EC2 mutation without pixie:machine", () => {
    const broken: [string, string, RegExp][] = [
      ["ingress", TEMPLATE.replace("      Tags: [{ Key: Name, Value: !Sub \"${AWS::StackName}-vms\" }]",
        "      SecurityGroupIngress: [{ IpProtocol: tcp, FromPort: 22, ToPort: 22, CidrIp: 0.0.0.0/0 }]\n      Tags: [{ Key: Name, Value: !Sub \"${AWS::StackName}-vms\" }]"), /security_groups_have_zero_ingress/],
      ["hop limit", TEMPLATE.replace("HttpPutResponseHopLimit: 1", "HttpPutResponseHopLimit: 2"), /launch_templates_are_hardened/],
      ["no IMDSv2", TEMPLATE.replace("MetadataOptions: { HttpTokens: required, HttpPutResponseHopLimit: 1, HttpEndpoint: enabled }", "MetadataOptions: { HttpPutResponseHopLimit: 1, HttpEndpoint: enabled }"), /launch_templates_are_hardened/],
      ["IMDSv1 allowed", TEMPLATE.replace("HttpTokens: required", "HttpTokens: optional"), /launch_templates_are_hardened/],
      ["unencrypted", TEMPLATE.replace("VolumeType: gp3, Encrypted: true", "VolumeType: gp3, Encrypted: false"), /launch_templates_are_hardened/],
      ["untagged terminate", TEMPLATE.replace(/(- Sid: "Lifecycle"[\s\S]*?Condition:\n\s+StringEquals:\n\s+)"aws:ResourceTag\/pixie:machine"/, '$1"aws:ResourceTag/pixie:managed"'), /ec2_mutations_are_tagged_with_the_executor/],
      ["endpoint open to the world", TEMPLATE.replace("SourceSecurityGroupId: !Ref ExecutorSecurityGroup, Description: the executor", "CidrIp: 0.0.0.0/0, Description: the executor"), /endpoint_groups_take_https_from_groups_only/],
    ];
    for (const [what, text, rule] of broken) {
      expect(text, what).not.toBe(TEMPLATE);
      const g = guard(write(text));
      expect(g.status, what).not.toBe(0);
      expect(g.stdout, what).toMatch(rule);
    }
  }, 30_000);
});

describe("ACX-2: the release's rendering of the template", () => {
  const sweeperDir = (() => {
    const out = tmp();
    const r = spawnSync("npx", ["tsc", "-p", "tsconfig.sweeper.json", "--outDir", out], { cwd: join(import.meta.dirname, ".."), encoding: "utf8" });
    if (r.status !== 0) throw new Error(r.stdout + r.stderr);
    return out;
  })();
  const installScript = readFileSync(join(import.meta.dirname, "../service/install-release.sh"), "utf8");
  const sweeperJs = inlineSweeper(sweeperDir) as string;
  const rendered = renderStack({ template: TEMPLATE, regionTemplate: REGION, installScript, sweeperJs }) as string;

  it("puts install-release.sh in the user-data, with its own ${ escaped for Fn::Sub, and the sweeper in both functions", () => {
    expect(rendered).not.toMatch(/@SWEEPER_JS@|@INSTALL_RELEASE_SH@|@SWEEPER_REGION_TEMPLATE@/);
    const r = load(rendered).Resources;
    const script = r.ExecutorTemplate.Properties.LaunchTemplateData.UserData["Fn::Base64"]["Fn::Sub"][0] as string;
    const body = script.slice(script.indexOf("<<'PIXIE_INSTALL_RELEASE'\n") + 26, script.indexOf("\nPIXIE_INSTALL_RELEASE\n"));
    // CloudFormation writes ${! back as ${: the file on the instance is the script.
    expect(body.replaceAll("${!", "${")).toBe(installScript.replace(/\n$/, ""));
    expect(r.Sweeper.Properties.Code.ZipFile).toBe(sweeperJs);
    const region = load(r.RegionalSweepers.Properties.TemplateBody).Resources;
    expect(region.Sweeper.Properties.Code.ZipFile).toBe(sweeperJs);
  });

  it.skipIf(!CFN)("the rendered template passes cfn-lint and the guard", () => {
    const f = join(tmp(), "account-stack-0.0.0.yaml");
    writeFileSync(f, rendered);
    const l = spawnSync("cfn-lint", [f], { encoding: "utf8" });
    expect(l.status, l.stdout).toBe(0);
    expect(spawnSync("cfn-guard", ["validate", "-d", f, "-r", GUARD], { encoding: "utf8" }).status).toBe(0);
  }, 60_000);

  it("the inline sweeper is CommonJS that runs a sweep, narrowed to its executor, against the runtime's SDK", async () => {
    const sent: { name: string; input: any }[] = [];
    const cmd = (name: string) => class { input: unknown; constructor(i: unknown) { this.input = i; } static get n() { return name; } };
    const sdk = new Proxy({}, { get: (_t, k: string) => (k.endsWith("Client") ? class { send(c: any) { sent.push({ name: c.constructor.n ?? c.constructor.name, input: c.input }); return Promise.resolve({}); } } : cmd(k)) });
    const mod = { exports: {} as { handler?: () => Promise<unknown> } };
    runInNewContext(sweeperJs, { require: (m: string) => { if (!m.startsWith("@aws-sdk/")) throw new Error(m); return sdk; }, exports: mod.exports, module: mod,
      process: { env: { MODE: "report", MACHINE: "ex-1a2b3c4d", PARAMETER: "/pixie/sweeper/ex-1a2b3c4d/last-run" } }, console: { log: () => {} }, Date, JSON, Promise, Number, Object, Array, Error, Math, String, Set, Map });
    const run = await mod.exports.handler!() as { mode: string };
    expect(run.mode).toBe("report");
    expect(sent.find((s) => s.name === "DescribeInstancesCommand")!.input.Filters).toContainEqual({ Name: "tag:pixie:machine", Values: ["ex-1a2b3c4d"] });
    expect(sent.at(-1)).toMatchObject({ name: "PutParameterCommand", input: { Name: "/pixie/sweeper/ex-1a2b3c4d/last-run" } });
  });
});

describe("ACX-9, ACX-10: the stack's custom resource", () => {
  const code = R.CleanupFunction.Properties.Code.ZipFile as string;
  /** Runs the function's Python with a stand-in boto3 that records every call; returns the calls and the answer sent. */
  const runPython = (request: "Create" | "Delete") => {
    const dir = tmp();
    mkdirSync(join(dir, "boto3"));
    writeFileSync(join(dir, "index.py"), code);
    writeFileSync(join(dir, "boto3", "__init__.py"), `
import json
CALLS = []
STATE = {"asg": 1, "instances": {"us-east-2": ["i-env", "i-builder"], "us-west-2": ["i-far"]}, "param": 0}
class NotFound(Exception): pass
class Exceptions: ParameterNotFound = NotFound
class Pager:
    def __init__(self, c, op): self.c, self.op = c, op
    def paginate(self, **kw):
        CALLS.append([self.c.name, self.c.region, self.op, kw])
        if self.op == "describe_instances": return [{"Reservations": [{"Instances": [{"InstanceId": i} for i in STATE["instances"].get(self.c.region, [])]}]}]
        if self.op == "describe_repositories": return [{"repositories": [{"repositoryName": "pixie/ex-1a2b3c4d/hello-web"}, {"repositoryName": "pixie/other/x"}]}]
        if self.op == "list_secrets": return [{"SecretList": [{"Name": "pixie-env/ex-1a2b3c4d/relay-key", "ARN": "arn:relay"}, {"Name": "pixie-env/ex-1a2b3c4d/envs/env_1/ssh", "ARN": "arn:ssh"}]}]
        if self.op == "list_object_versions": return [{"Versions": [{"Key": "profile/config.yaml", "VersionId": "null"}], "DeleteMarkers": []}]
        return []
class Waiter:
    def wait(self, **kw): pass
class Client:
    exceptions = Exceptions
    def __init__(self, name, region): self.name, self.region = name, region
    def get_paginator(self, op): return Pager(self, op)
    def get_waiter(self, w): return Waiter()
    def __getattr__(self, op):
        def call(**kw):
            CALLS.append([self.name, self.region, op, kw])
            if op == "describe_auto_scaling_groups":
                STATE["asg"] -= 1
                return {"AutoScalingGroups": [{"Instances": [1] if STATE["asg"] > 0 else []}]}
            if op == "terminate_instances": STATE["instances"][self.region] = []
            if op == "describe_volumes": return {"Volumes": [{"VolumeId": i} for i in tagged("vol", self.region, kw)]}
            if op == "describe_images": return {"Images": [{"ImageId": i} for i in tagged("ami", self.region, kw)]}
            if op == "describe_snapshots": return {"Snapshots": [{"SnapshotId": i} for i in tagged("snap", self.region, kw)]}
            if op == "get_parameter":
                STATE["param"] += 1
                if STATE["param"] < 3: raise NotFound()
                return {"Parameter": {"Value": "SHA256:fingerprint"}}
            if op == "delete_parameter" and "sweeper" in kw["Name"]: raise NotFound()
            return {}
        return call
# Each region's volumes, images and snapshots with the pixie:machine tag they carry: this executor's, another's, none.
OWNED = {"vol": {"vol-builder-data": "ex-1a2b3c4d", "vol-env-data": "ex-1a2b3c4d", "vol-other": "ex-99999999", "vol-untagged": None},
         "ami": {"ami-wake": "ex-1a2b3c4d", "ami-other": "ex-99999999"},
         "snap": {"snap-swept": "ex-1a2b3c4d", "snap-other": "ex-99999999", "snap-untagged": None}}
def tagged(kind, region, kw):
    want = None
    for f in kw.get("Filters", []):
        if f["Name"] == "tag:pixie:machine": want = f["Values"]
    return ["%s/%s" % (i, region) for i, ex in OWNED[kind].items() if want is None or ex in want]
def client(name, region_name="us-east-2"): return Client(name, region_name)
`);
    writeFileSync(join(dir, "run.py"), `
import json, sys, time
sys.path.insert(0, ${JSON.stringify(dir)})
time.sleep = lambda s: None
import boto3, index
sent = []
class Resp:
    def read(self): return b""
index.urllib.request.urlopen = lambda req, timeout=0: sent.append(json.loads(req.data)) or Resp()
class Ctx:
    def get_remaining_time_in_millis(self): return 600000
event = {"RequestType": "${request}", "ResponseURL": "https://cfn", "StackId": "s", "RequestId": "r", "LogicalResourceId": "Executor",
         "ResourceProperties": {"ExecutorId": "ex-1a2b3c4d", "ExecutorGroup": "asg-1", "Region": "us-east-2", "SweeperRegions": "us-west-2", "Bucket": "pixie-env-b"}}
index.handler(event, Ctx())
print(json.dumps({"calls": boto3.CALLS, "sent": sent}))
`);
    const r = spawnSync("python3", ["-I", join(dir, "run.py")], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(r.stderr);
    return JSON.parse(r.stdout.trim().split("\n").at(-1)!) as { calls: [string, string, string, Record<string, any>][]; sent: { Status: string; Data: Record<string, string>; Reason: string }[] };
  };

  it("ACX-9: at creation it waits for /pixie-env/<id>/relay-key and returns it as Fingerprint, the ExecutorKeyFingerprint output", () => {
    const { calls, sent } = runPython("Create");
    expect(calls.filter((c) => c[2] === "get_parameter").map((c) => c[3].Name)).toEqual(Array(3).fill("/pixie-env/ex-1a2b3c4d/relay-key"));
    expect(sent).toEqual([expect.objectContaining({ Status: "SUCCESS", Data: { Fingerprint: "SHA256:fingerprint" } })]);
    expect(T.Outputs.ExecutorKeyFingerprint.Value).toEqual({ "Fn::GetAtt": "Executor.Fingerprint" });
    // The executor writes the same parameter.
    expect(readFileSync(join(import.meta.dirname, "../src/bin/envd.ts"), "utf8")).toContain("Name: `/pixie-env/${executorId}/relay-key`");
  });

  it("ACX-10: at deletion it stops the executor first, then removes everything tagged with it in every region, its repositories, secrets and the bucket's objects", () => {
    const { calls, sent } = runPython("Delete");
    const ops = calls.map((c) => `${c[0]}:${c[1]}:${c[2]}`);
    expect(ops[0]).toBe("autoscaling:us-east-2:update_auto_scaling_group");
    expect(calls[0]![3]).toEqual({ AutoScalingGroupName: "asg-1", MinSize: 0, MaxSize: 0, DesiredCapacity: 0 });
    for (const region of ["us-east-2", "us-west-2"]) {
      const i = ops.indexOf(`ec2:${region}:terminate_instances`);
      expect(i, region).toBeGreaterThan(ops.lastIndexOf("autoscaling:us-east-2:describe_auto_scaling_groups"));
      for (const op of ["delete_volume", "deregister_image", "delete_snapshot"]) expect(ops.indexOf(`ec2:${region}:${op}`), `${region} ${op}`).toBeGreaterThan(i);
      // Exactly what carries this executor's tag: the builder's data volume and an env's, the wake's image, the sweeper's snapshot.
      const of = (op: string, key: string) => calls.filter((c) => c[1] === region && c[2] === op).map((c) => c[3][key]).sort();
      expect(of("delete_volume", "VolumeId")).toEqual([`vol-builder-data/${region}`, `vol-env-data/${region}`]);
      expect(of("deregister_image", "ImageId")).toEqual([`ami-wake/${region}`]);
      expect(of("delete_snapshot", "SnapshotId")).toEqual([`snap-swept/${region}`]);
      // An image is deregistered before the snapshot it was registered from is deleted.
      expect(ops.indexOf(`ec2:${region}:deregister_image`)).toBeLessThan(ops.indexOf(`ec2:${region}:delete_snapshot`));
      expect(calls.find((c) => c[1] === region && c[2] === "describe_instances")![3].Filters[0]).toEqual({ Name: "tag:pixie:machine", Values: ["ex-1a2b3c4d"] });
    }
    expect(calls.find((c) => c[2] === "terminate_instances" && c[1] === "us-east-2")![3]).toEqual({ InstanceIds: ["i-env", "i-builder"] });
    expect(calls.filter((c) => c[2] === "delete_repository").map((c) => c[3])).toEqual([{ repositoryName: "pixie/ex-1a2b3c4d/hello-web", force: true }]);
    expect(calls.filter((c) => c[2] === "delete_secret").map((c) => c[3].SecretId)).toEqual(["arn:relay", "arn:ssh"]);
    expect(calls.find((c) => c[2] === "delete_objects")![3]).toEqual({ Bucket: "pixie-env-b", Delete: { Objects: [{ Key: "profile/config.yaml", VersionId: "null" }], Quiet: true } });
    expect(calls.filter((c) => c[2] === "delete_parameter").map((c) => c[3].Name)).toContain("/pixie-env/ex-1a2b3c4d/relay-key");
    expect(sent).toEqual([expect.objectContaining({ Status: "SUCCESS" })]);
  });

  it("ACX-10: the StackSet's sweepers in SweeperRegions outlive the cleanup too", () => {
    // DependsOn can't name a resource a condition may leave out; the handle's metadata refers to the StackSet when it exists.
    expect(R.Executor.DependsOn).toContain("SweepersReady");
    expect(R.SweepersReady.Type).toBe("AWS::CloudFormation::WaitConditionHandle");
    expect(JSON.stringify(R.SweepersReady.Metadata)).toBe(JSON.stringify({ Sweepers: { "Fn::If": ["OtherRegions", { Ref: "RegionalSweepers" }, "no other regions"] } }));
  });

  it("ACX-10: CloudFormation deletes it, and so runs the cleanup, before the executor, the sweepers and what they use", () => {
    const e = R.Executor;
    expect(JSON.stringify(e.Properties.ExecutorGroup)).toBe(JSON.stringify({ Ref: "ExecutorGroup" }));
    expect(JSON.stringify(e.Properties.Bucket)).toBe(JSON.stringify({ Ref: "Bucket" }));
    for (const k of ["Sweeper", "SweeperSchedule", "SweeperParameter", "BucketPolicy", "Key", "AuditLog", "VmProfile", "BuilderProfile", "ExecutorProfile", "SweeperRole", "CleanupRole"]) {
      expect(e.DependsOn, k).toContain(k);
    }
    const cleanup = statements("CleanupRole");
    for (const s of cleanup.filter((x) => [x.Action].flat().some((a: string) => /^ec2:(Terminate|Delete|Deregister)/.test(a)))) expect(machineCondition(s), s.Sid).toBe(true);
  });
});

describe("the test-only self-delete (TestSelfDeleteMinutes, owner-approved 2026-10-31)", () => {
  const SELF = ["SelfDeleteRole", "SelfDeleteLog", "SelfDeleteFunction", "SelfDeleteSchedule", "SelfDeleteInvoke"];

  it("is off by default, and off creates nothing: every resource of it is under SelfDelete and nothing else names one", () => {
    expect(T.Parameters.TestSelfDeleteMinutes).toMatchObject({ Type: "String", Default: "0" });
    expect(new RegExp(T.Parameters.TestSelfDeleteMinutes.AllowedPattern).test("1")).toBe(false);
    for (const ok of ["0", "2", "15", "180"]) expect(new RegExp(T.Parameters.TestSelfDeleteMinutes.AllowedPattern).test(ok), ok).toBe(true);
    expect(T.Conditions.SelfDelete).toEqual({ "Fn::Not": [{ "Fn::Equals": [{ Ref: "TestSelfDeleteMinutes" }, "0"] }] });
    expect(Object.entries(R).filter(([, r]: [string, any]) => r.Condition === "SelfDelete").map(([k]) => k).sort()).toEqual([...SELF].sort());
    // No resource that exists at 0, and no output, refers to one of them.
    const rest = JSON.stringify([Object.entries(R).filter(([k]) => !SELF.includes(k)), T.Outputs]);
    expect(rest).not.toMatch(/SelfDelete/);
  });

  it("its role may only describe and delete this stack, write its log, and make the deletion's calls as CloudFormation's", () => {
    const role = R.SelfDeleteRole;
    // Kept at the stack's deletion, which runs on its credentials; the suites remove it by its path.
    expect([role.DeletionPolicy, role.Properties.Path]).toEqual(["Retain", "/pixie-self-delete/"]);
    expect(role.Properties.AssumeRolePolicyDocument.Statement).toEqual([{ Effect: "Allow", Principal: { Service: "lambda.amazonaws.com" }, Action: "sts:AssumeRole",
      Condition: { StringEquals: { "aws:SourceAccount": { Ref: "AWS::AccountId" } } } }]);
    const st = statements("SelfDeleteRole");
    expect(st.find((x) => x.Sid === "ThisStack")).toEqual({ Sid: "ThisStack", Effect: "Allow", Action: ["cloudformation:DescribeStacks", "cloudformation:DeleteStack"], Resource: { Ref: "AWS::StackId" } });
    const via = st.find((x) => x.Sid === "TheStacksDeletion");
    expect(via.Condition).toEqual({ "ForAnyValue:StringEquals": { "aws:CalledVia": "cloudformation.amazonaws.com" } });
    expect((via.Action as string[]).filter((a) => /^(ec2:(Run|Create|Start|Terminate|Modify)|iam:(Create|Put|Attach|Pass)|lambda:(Create|Update)|s3:Put)/.test(a))).toEqual([]);
    expect(st.map((x) => x.Sid)).toEqual(["ThisStack", "OwnLog", "TheStacksDeletion"]);
    expect(R.SelfDeleteSchedule.Properties.ScheduleExpression).toBe("rate(5 minutes)");
  });

  /** The function's Python on a stand-in boto3 whose stack is `ageMinutes` old in `status`; the calls it made. */
  const runSelfDelete = (ageMinutes: number, status = "CREATE_COMPLETE", minutes = "180") => {
    const dir = tmp();
    mkdirSync(join(dir, "boto3"));
    writeFileSync(join(dir, "index.py"), R.SelfDeleteFunction.Properties.Code.ZipFile as string);
    writeFileSync(join(dir, "boto3", "__init__.py"), `
import datetime
CALLS = []
class Client:
    def describe_stacks(self, **kw):
        CALLS.append(["describe_stacks", kw])
        return {"Stacks": [{"StackName": "pixie-e2e", "StackStatus": "${status}", "CreationTime": datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(minutes=${ageMinutes})}]}
    def delete_stack(self, **kw): CALLS.append(["delete_stack", kw])
def client(name): assert name == "cloudformation"; return Client()
`);
    writeFileSync(join(dir, "run.py"), `
import json, os, sys
sys.path.insert(0, ${JSON.stringify(dir)})
os.environ["STACK_ID"] = "arn:aws:cloudformation:us-east-2:957965645285:stack/pixie-e2e/1"
os.environ["MINUTES"] = "${minutes}"
import boto3, index
out = index.handler({}, None)
print(json.dumps({"calls": boto3.CALLS, "out": out}))
`);
    const r = spawnSync("python3", ["-I", join(dir, "run.py")], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(r.stderr);
    return JSON.parse(r.stdout.trim().split("\n").at(-1)!) as { calls: [string, Record<string, string>][]; out: Record<string, unknown> };
  };

  it("deletes this stack, by its id, once it is TestSelfDeleteMinutes old, and not before or while it is being deleted", () => {
    const id = "arn:aws:cloudformation:us-east-2:957965645285:stack/pixie-e2e/1";
    expect(runSelfDelete(179).calls).toEqual([["describe_stacks", { StackName: id }]]);
    expect(runSelfDelete(181).calls).toEqual([["describe_stacks", { StackName: id }], ["delete_stack", { StackName: id }]]);
    expect(runSelfDelete(500, "DELETE_IN_PROGRESS").calls).toEqual([["describe_stacks", { StackName: id }]]);
    expect(runSelfDelete(16, "CREATE_COMPLETE", "15").out).toEqual({ deleted: true });
  });

  it.skipIf(!CFN)("the guard fails a self-delete role that acts outside CloudFormation's calls, on another stack, or a role outside SelfDelete that acts through them", () => {
    const guard = (text: string) => { const f = join(tmp(), "t.yaml"); writeFileSync(f, text); return spawnSync("cfn-guard", ["validate", "-d", f, "-r", GUARD, "--show-summary", "fail"], { encoding: "utf8" }); };
    const broken: [string, string][] = [
      ["deletes without CloudFormation", TEMPLATE.replace('                Condition: { "ForAnyValue:StringEquals": { "aws:CalledVia": "cloudformation.amazonaws.com" } }\n', "")],
      ["any stack", TEMPLATE.replace('Action: ["cloudformation:DescribeStacks", "cloudformation:DeleteStack"]\n                Resource: !Ref "AWS::StackId"', 'Action: ["cloudformation:DescribeStacks", "cloudformation:DeleteStack"]\n                Resource: "*"')],
      ["not test-only", TEMPLATE.replace("  SelfDeleteRole:\n    Type: AWS::IAM::Role\n    Condition: SelfDelete\n", "  SelfDeleteRole:\n    Type: AWS::IAM::Role\n")],
    ];
    for (const [what, text] of broken) {
      expect(text, what).not.toBe(TEMPLATE);
      expect(guard(text).status, what).not.toBe(0);
    }
  }, 60_000);
});
