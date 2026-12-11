/**
 * An executor's settings from its stack (docs/hosted-envd-service, connected accounts): the stack's `Tenant…` parameters
 * reach the executor through `/etc/pixie-executor.env`, and with them it serves tenants with no
 * operator profile in its bucket. Whoever owns the AWS account reads and changes them on the stack.
 */
import { describe, expect, it } from "vitest";
import { TenantProjects } from "../src/agent/tenants.js";
import { parseConfig } from "../src/config.js";
import { executorProfile, stackFromEnv, withStack } from "../src/profile/stack.js";

const BASE = {
  PIXIE_EXECUTOR_ID: "ex-1a2b3c4d", PIXIE_CONTROL_URL: "https://control.test", PIXIE_REGION: "us-east-2", PIXIE_ACCOUNT_ID: "957965645285",
  PIXIE_BUCKET: "pixie-env-ex-1a2b3c4d-bucket", PIXIE_VM_SUBNET_IDS: "subnet-a", PIXIE_VM_SECURITY_GROUP_ID: "sg-vm",
};
const FOUR = {
  PIXIE_TENANT_INSTANCE_TYPES: "t3.medium, m7i-flex.xlarge", PIXIE_TENANT_BUILDER_TYPES: "t3.large", PIXIE_TENANT_MAX_ROOT_GB: "40", PIXIE_TENANT_MAX_ENVS: "40",
};

describe("the stack's tenant settings", () => {
  it("are read from the executor's environment, and absent when the stack leaves them empty", () => {
    expect(stackFromEnv({ ...BASE, ...FOUR })).toMatchObject({
      tenants: { instanceTypes: ["t3.medium", "m7i-flex.xlarge"], builderTypes: ["t3.large"], maxRootGb: 40, maxEnvs: 40 },
    });
    // The template writes every parameter, empty or not.
    const empty = stackFromEnv({ ...BASE, PIXIE_TENANT_INSTANCE_TYPES: "", PIXIE_TENANT_BUILDER_TYPES: "",
      PIXIE_TENANT_MAX_ROOT_GB: "", PIXIE_TENANT_MAX_ENVS: "" })!;
    expect(empty.tenants).toBeUndefined();
    const lists = stackFromEnv({ ...BASE, PIXIE_TENANT_INSTANCE_TYPES: "t3.medium", PIXIE_TENANT_BUILDER_TYPES: "t3.large" })!;
    expect(lists.tenants).toEqual({ instanceTypes: ["t3.medium"], builderTypes: ["t3.large"] });
  });

  it("refuses half a setting by its name: instance types with no builder types, a limit that isn't a number", () => {
    expect(() => stackFromEnv({ ...BASE, PIXIE_TENANT_INSTANCE_TYPES: "t3.medium" })).toThrow(/PIXIE_TENANT_INSTANCE_TYPES and PIXIE_TENANT_BUILDER_TYPES go together/);
    expect(() => stackFromEnv({ ...BASE, ...FOUR, PIXIE_TENANT_MAX_ENVS: "many" })).toThrow(/PIXIE_TENANT_MAX_ENVS must be a whole number above 0/);
    expect(() => stackFromEnv({ ...BASE, ...FOUR, PIXIE_TENANT_MAX_ROOT_GB: "0" })).toThrow(/PIXIE_TENANT_MAX_ROOT_GB must be a whole number above 0/);
    // A limit with no tenants would be a limit on nothing.
    expect(() => stackFromEnv({ ...BASE, PIXIE_TENANT_MAX_ENVS: "40" })).toThrow(/PIXIE_TENANT_MAX_ENVS needs PIXIE_TENANT_INSTANCE_TYPES/);
  });
});

describe("an executor whose stack names the four tenant settings, with no profile in its bucket", () => {
  const cfg = withStack(parseConfig(""), stackFromEnv({ ...BASE, ...FOUR })!);

  it("serves tenants within the stack's lists, with the lifecycle limits a profile would default to", () => {
    expect(cfg.executor.tenants).toMatchObject({ instanceTypes: ["t3.medium", "m7i-flex.xlarge"], builderTypes: ["t3.large"], maxRootGb: 40 });
    expect(cfg.executor.tenants!.lifecycle).toEqual(parseConfig("executor:\n  tenants: { instance_types: [a], builder_types: [b] }\n").executor.tenants!.lifecycle);
    const tenants = new TenantProjects({ limits: () => cfg.executor.tenants!, ec2: () => ({ region: "us-east-2" }) });
    expect(tenants.hostParams({ instance_type: "m7i-flex.xlarge", root_gb: 40 })).toMatchObject({ instance_type: "m7i-flex.xlarge", root_gb: 40 });
    expect(() => tenants.hostParams({ instance_type: "m7i.48xlarge" })).toThrow(/isn't one of executor\.tenants\.instance_types/);
    expect(() => tenants.hostParams({ instance_type: "t3.medium", root_gb: 41 })).toThrow(/41 GB is over executor\.tenants\.max_root_gb/);
  });

  it("holds as many environments at once as the stack says, where an executor with no limit stops at 12", () => {
    expect(parseConfig("").limits.maxActiveEnvs).toBe(12);
    expect(cfg.limits.maxActiveEnvs).toBe(40);
  });
});

describe("a stack's settings beside a profile", () => {
  const profile = parseConfig(`
executor:
  tenants: { instance_types: [c7i.large], builder_types: [c7i.xlarge], max_root_gb: 80, lifecycle: { max_hold: 3d } }
limits: { max_active_envs: 200 }
`);

  it("a parameter that is set wins over the profile's key", () => {
    const cfg = withStack(profile, stackFromEnv({ ...BASE, ...FOUR })!);
    expect(cfg.executor.tenants).toMatchObject({ instanceTypes: ["t3.medium", "m7i-flex.xlarge"], builderTypes: ["t3.large"], maxRootGb: 40 });
    expect(cfg.limits.maxActiveEnvs).toBe(40);
    // What the stack has no parameter for stays the profile's.
    expect(cfg.executor.tenants!.lifecycle.maxHoldMs).toBe(3 * 86_400_000);
  });

  it("a parameter left empty leaves the profile's key as it is", () => {
    const cfg = withStack(profile, stackFromEnv({ ...BASE, PIXIE_TENANT_INSTANCE_TYPES: "t3.medium", PIXIE_TENANT_BUILDER_TYPES: "t3.large" })!);
    expect(cfg.executor.tenants).toMatchObject({ instanceTypes: ["t3.medium"], builderTypes: ["t3.large"], maxRootGb: 80 });
    expect(cfg.limits.maxActiveEnvs).toBe(200);
    expect(withStack(profile, stackFromEnv(BASE)!).executor).toEqual(profile.executor);
  });

  it("refuses a profile that names projects, with a stack or without: an executor serves tenants only", () => {
    const projects = parseConfig("projects:\n  shop:\n    runtimes: { default: ec2, allowed: [ec2], ec2: { region: us-east-2 } }\n");
    expect(() => executorProfile(projects, stackFromEnv({ ...BASE, ...FOUR })!)).toThrow(/an executor serves tenants.*names no projects/);
    expect(() => executorProfile(projects)).toThrow(/an executor serves tenants.*names no projects/);
    expect(executorProfile(profile)).toEqual(profile);
  });
});
