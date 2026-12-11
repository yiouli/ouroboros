/**
 * ACX-1: pixie-executor.service runs the executor with the six values of /etc/pixie-executor.env, and the enrollment
 * token never reaches its command line. ACX-19: the hosted profile's builders and registries come from the stack's
 * outputs, except abandon_days, image_days and each project's lifecycle.max_hold, which the admin sets in the profile.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { executorArgs } from "../src/bin/envd.js";
import { parseConfig } from "../src/config.js";
import { stackFromEnv, withStack } from "../src/profile/stack.js";

const UNIT = readFileSync(join(import.meta.dirname, "../service/pixie-executor.service"), "utf8");
const ENV = {
  PIXIE_EXECUTOR_ID: "ex-1a2b3c4d", PIXIE_CONTROL_URL: "https://control.pixie.test", PIXIE_ENROLL_TOKEN: "pxe_secret-token-value",
  PIXIE_REGION: "us-east-2", PIXIE_ACCOUNT_ID: "957965645285", PIXIE_BUCKET: "pixie-env-ex-1a2b3c4d-bucket",
  PIXIE_KMS_KEY_ARN: "arn:aws:kms:us-east-2:957965645285:key/k", PIXIE_LOG_GROUP: "/pixie-env/ex-1a2b3c4d/audit",
  PIXIE_VM_SUBNET_IDS: "subnet-a,subnet-b", PIXIE_VM_SECURITY_GROUP_ID: "sg-vm", PIXIE_VM_INSTANCE_PROFILE: "pixie-env-vm-ex-1a2b3c4d",
  PIXIE_BUILDER_INSTANCE_PROFILE: "pixie-envd-builder-ex-1a2b3c4d", PIXIE_BUILDER_INSTANCE_TYPE: "m7i.xlarge", PIXIE_BUILDER_DATA_GB: "500",
  PIXIE_ECR_REGISTRY: "957965645285.dkr.ecr.us-east-2.amazonaws.com", PIXIE_ECR_PREFIX: "pixie/ex-1a2b3c4d/", PIXIE_REGISTRY_BUCKET: "pixie-env-registry-ex-1a2b3c4d-957965645285",
  PIXIE_SWEEPER_PARAMETER: "/pixie/sweeper/ex-1a2b3c4d/last-run", PIXIE_RELEASE_URL: "https://pixie-releases-us-east-2.s3.us-east-2.amazonaws.com",
  PIXIE_RELEASE_VERSION: "latest", PIXIE_RELEASE_IDENTITY: "sigstore:https://token.actions.githubusercontent.com#https://github.com/x/y",
};

describe("ACX-1: pixie-executor.service and /etc/pixie-executor.env", () => {
  it("reads its environment from /etc/pixie-executor.env and runs envd --role executor, never naming the token", () => {
    expect(UNIT).toMatch(/^EnvironmentFile=\/etc\/pixie-executor\.env$/m);
    const exec = /^ExecStart=(.*)$/m.exec(UNIT)![1]!;
    expect(exec).toMatch(/\/opt\/pixie-executor\/current\/bin\/envd --role executor --executor-id \$\{PIXIE_EXECUTOR_ID\} --control \$\{PIXIE_CONTROL_URL\}$/);
    expect(exec).not.toMatch(/ENROLL|token/i);
    expect(UNIT).toMatch(/^Restart=always$/m);
    expect(UNIT).toMatch(/^WantedBy=multi-user\.target$/m);
  });

  it("the executor takes PIXIE_EXECUTOR_ID, PIXIE_CONTROL_URL, PIXIE_ENROLL_TOKEN, PIXIE_REGION, PIXIE_ACCOUNT_ID and PIXIE_BUCKET from its environment", () => {
    const a = executorArgs(["--role", "executor"], ENV)!;
    expect(a).toMatchObject({ executorId: "ex-1a2b3c4d", control: "https://control.pixie.test", enrollToken: "pxe_secret-token-value", region: "us-east-2", accountId: "957965645285" });
    expect(a.stack).toMatchObject({ bucket: "pixie-env-ex-1a2b3c4d-bucket", executorId: "ex-1a2b3c4d", region: "us-east-2", accountId: "957965645285",
      logGroup: "/pixie-env/ex-1a2b3c4d/audit", vmSubnetIds: ["subnet-a", "subnet-b"], ecrPrefix: "pixie/ex-1a2b3c4d/", registryBucket: ENV.PIXIE_REGISTRY_BUCKET,
      release: { url: ENV.PIXIE_RELEASE_URL, version: "latest", identity: ENV.PIXIE_RELEASE_IDENTITY } });
    // The command line wins over the environment, as the unit passes the id and URL on it.
    expect(executorArgs(["--role", "executor", "--executor-id", "ex-00000000", "--control", "https://other"], ENV)).toMatchObject({ executorId: "ex-00000000", control: "https://other" });
  });

  it("without PIXIE_BUCKET there is no stack (tests with --profile-dir), and a stack missing a value is refused by name", () => {
    expect(executorArgs(["--role", "executor", "--profile-dir", "/p"], { ...ENV, PIXIE_BUCKET: "" })!.stack).toBeUndefined();
    expect(() => stackFromEnv({ PIXIE_BUCKET: "b", PIXIE_EXECUTOR_ID: "ex-1a2b3c4d", PIXIE_CONTROL_URL: "u", PIXIE_REGION: "us-east-2" })).toThrow(/PIXIE_ACCOUNT_ID/);
  });
});

describe("ACX-19: the hosted profile's builders and registries come from the stack's outputs", () => {
  const stack = stackFromEnv(ENV)!;
  const profile = parseConfig(`
executor: {}
builders:
  us-east-2: { abandon_days: 3, instance_type: c7i.48xlarge, subnets: [subnet-evil], security_group: sg-evil, instance_profile: admin-role }
registries:
  ecr: { prefixes: [other/], env_prefix: other/, image_days: 5 }
`, "/profile");
  const cfg = withStack(profile, stack);

  it("the builder of the stack's region: the stack's subnets, VM security group, builder profile and type; the profile's abandon_days", () => {
    expect(Object.keys(cfg.builders)).toEqual(["us-east-2"]);
    expect(cfg.builders["us-east-2"]).toMatchObject({
      region: "us-east-2", subnets: ["subnet-a", "subnet-b"], security_group: "sg-vm", instance_profile: "pixie-envd-builder-ex-1a2b3c4d",
      instance_type: "m7i.xlarge", root_gb: 60, abandon_days: 3,
    });
  });

  it("the registry is the one each VM runs, storing in the stack's registry bucket; its one prefix is the stack's; image_days is the profile's (GH-1160)", () => {
    expect(cfg.registries.ecr).toEqual({ registry: "127.0.0.1:5000", prefixes: ["pixie/ex-1a2b3c4d/"], envPrefix: "pixie/ex-1a2b3c4d/", imageDays: 5 });
    // The profile itself is left as it was.
    expect(profile.builders["us-east-2"]!.instance_type).toBe("c7i.48xlarge");
  });
});
