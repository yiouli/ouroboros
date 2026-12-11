/**
 * What each organization gets of its own on an executor that serves several (docs/hosted-envd-service, the shared
 * cluster): a registry prefix, a builder within the profile's list, and registry tokens that reach that prefix only.
 */
import { describe, expect, it } from "vitest";
import { TenantProjects, tenantImagePrefix, tenantOfKey } from "../src/agent/tenants.js";
import { parseConfig } from "../src/config.js";
import { BUILDER_DEFAULTS, type BuilderParams } from "../src/runtime/ec2/builder-params.js";
import { RegistryTokens, dockerAuthFile, type RegistryTokenApis } from "../src/runtime/ec2/registry-tokens.js";

const A = "org_aaaaaaaaaaaa", B = "org_bbbbbbbbbbbb";
const tenants = () => new TenantProjects({
  limits: () => parseConfig("executor:\n  tenants: { instance_types: [t3.medium], builder_types: [t3.large, m7i-flex.xlarge] }\n").executor.tenants!,
  ec2: () => ({ region: "us-east-2" }),
});

describe("an organization's registry prefix", () => {
  it("is the executor's prefix and the organization's id, which a project's key names", () => {
    expect(tenantOfKey(`${A}.shop`)).toBe(A);
    expect(tenantOfKey(`${A}.my.app`)).toBe(A);
    expect(tenantImagePrefix("pixie/ex-12345678/", A)).toBe(`pixie/ex-12345678/${A}/`);
  });

  it("is the only place an organization's build may push to", () => {
    const t = tenants();
    expect(() => t.checkPush("pixie/ex-12345678/", A, `pixie/ex-12345678/${A}/shop-web`)).not.toThrow();
    expect(() => t.checkPush("pixie/ex-12345678/", A, `pixie/ex-12345678/${B}/shop-web`)).toThrow(/may push only under pixie\/ex-12345678\/org_aaaaaaaaaaaa\//);
    // A prefix that merely starts the same isn't the organization's.
    expect(() => t.checkPush("pixie/ex-12345678/", A, `pixie/ex-12345678/${A}x/shop-web`)).toThrow(/may push only under/);
    expect(() => t.checkPush("pixie/ex-12345678/", A, "pixie/ex-12345678/shop-web")).toThrow(/may push only under/);
  });
});

describe("an organization's builder", () => {
  const base: BuilderParams = { ...BUILDER_DEFAULTS, region: "us-east-2", subnets: ["subnet-1"], security_group: "sg-1", ami: { owner: "1", name: "n" } as never, max_parallel_builds: 2 };

  it("takes its type and disk from the job when the profile lists the type, and the first listed type when the job names none", () => {
    const t = tenants();
    expect(t.builderParams(base, { instance_type: "m7i-flex.xlarge", root_gb: 80 })).toMatchObject({ instance_type: "m7i-flex.xlarge", root_gb: 80, subnets: ["subnet-1"] });
    expect(t.builderParams(base, undefined)).toMatchObject({ instance_type: "t3.large", root_gb: 60 });
    // The profile's own builder type isn't a tenant's unless the list holds it.
    expect(base.instance_type).toBe("m7i.4xlarge");
    expect(() => t.builderParams(base, { instance_type: "m7i.4xlarge" })).toThrow(/m7i\.4xlarge isn't one of executor\.tenants\.builder_types/);
  });

  it("refuses a disk over executor.tenants.max_root_gb, and ignores the cache disk a kept builder had (GH-983)", () => {
    const t = tenants();
    expect(() => t.builderParams(base, { instance_type: "t3.large", root_gb: 5000 })).toThrow(/5000 GB is over executor\.tenants\.max_root_gb/);
    expect(t.builderParams(base, { instance_type: "t3.large", data_gb: 500, keep_data: true, keep_hours: 168 })).toEqual(t.builderParams(base, { instance_type: "t3.large" }));
  });
});

describe("registry tokens", () => {
  const REGISTRY = "111122223333.dkr.ecr.us-east-2.amazonaws.com";
  const ROLE = "arn:aws:iam::111122223333:role/pixie-env-registry-ex-12345678";
  function fakes(now: { t: number }) {
    const assumed: { RoleArn: string; RoleSessionName: string; Policy: string; DurationSeconds: number }[] = [];
    const apis: RegistryTokenApis = {
      assumeRole: async (r) => { assumed.push(r); return { accessKeyId: `AKIA-${assumed.length}`, secretAccessKey: "s", sessionToken: "t", expiresAt: now.t + r.DurationSeconds * 1000 }; },
      // ECR's token is base64 of `AWS:<password>`, valid as long as the session that asked for it.
      authorizationToken: async (creds) => ({ token: Buffer.from(`AWS:pw-for-${creds.accessKeyId}`).toString("base64"), expiresAt: creds.expiresAt }),
    };
    const tokens = new RegistryTokens({ apis, roleArn: ROLE, registry: REGISTRY, prefix: "pixie/ex-12345678/", now: () => now.t });
    return { tokens, assumed };
  }

  it("come from a session of the registry role whose policy reaches one organization's repositories, to pull or to pull and push", async () => {
    const { tokens, assumed } = fakes({ t: 1_800_000_000_000 });
    const pull = await tokens.for(A, "pull");
    expect(pull).toEqual({ registry: REGISTRY, username: "AWS", password: "pw-for-AKIA-1" });
    expect(assumed[0]).toMatchObject({ RoleArn: ROLE, DurationSeconds: 3600 });
    expect(assumed[0]!.RoleSessionName).toMatch(/^[\w+=,.@-]{2,64}$/);
    const policy = JSON.parse(assumed[0]!.Policy) as { Statement: { Action: string | string[]; Resource: string }[] };
    expect(policy.Statement).toEqual([
      { Effect: "Allow", Action: "ecr:GetAuthorizationToken", Resource: "*" },
      { Effect: "Allow", Action: ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"],
        Resource: `arn:aws:ecr:us-east-2:111122223333:repository/pixie/ex-12345678/${A}/*` },
    ]);
    await tokens.for(A, "push");
    const push = JSON.parse(assumed[1]!.Policy) as { Statement: { Action: string | string[] }[] };
    expect(push.Statement[1]!.Action).toEqual(expect.arrayContaining(["ecr:PutImage", "ecr:InitiateLayerUpload", "ecr:BatchGetImage"]));
    expect(JSON.stringify(push)).not.toMatch(/Delete|CreateRepository/);
  });

  it("are one organization's alone, kept until ten minutes before they end, then asked for again", async () => {
    const now = { t: 1_800_000_000_000 };
    const { tokens, assumed } = fakes(now);
    const a1 = await tokens.for(A, "pull");
    expect(await tokens.for(A, "pull")).toEqual(a1);
    expect(assumed).toHaveLength(1);
    const b = await tokens.for(B, "pull");
    expect(b.password).not.toBe(a1.password);
    expect(assumed[1]!.Policy).toContain(`/${B}/*`);
    expect(assumed[1]!.Policy).not.toContain(A);
    now.t += 51 * 60_000;
    expect((await tokens.for(A, "pull")).password).not.toBe(a1.password);
    expect(assumed).toHaveLength(3);
  });

  it("refuses an organization id that could widen the policy", async () => {
    const { tokens } = fakes({ t: 1_800_000_000_000 });
    await expect(tokens.for("org_a/*", "pull")).rejects.toThrow(/not an organization id/);
    await expect(tokens.for("", "pull")).rejects.toThrow(/not an organization id/);
  });

  it("reach Docker as a config file for the host's user, holding the token for that registry only", () => {
    const f = dockerAuthFile({ registry: REGISTRY, username: "AWS", password: "pw" });
    expect(f.path).toBe("/home/ubuntu/.docker/config.json");
    expect(JSON.parse(f.content)).toEqual({ auths: { [REGISTRY]: { auth: Buffer.from("AWS:pw").toString("base64") } } });
  });
});
