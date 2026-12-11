/**
 * What each organization gets of its own on an executor that serves several (docs/hosted-envd-service, the shared
 * cluster): a registry prefix, a builder within the profile's list, and registry tokens that reach that prefix only.
 */
import { describe, expect, it } from "vitest";
import { TenantProjects, tenantImagePrefix, tenantOfKey } from "../src/agent/tenants.js";
import { parseConfig } from "../src/config.js";
import { BUILDER_DEFAULTS, type BuilderParams } from "../src/runtime/ec2/builder-params.js";
import { REFRESH_MS, REGISTRY_CREDS, REGISTRY_IMAGE, RegistryAccess, registryCreds, startRegistry, STOP_REGISTRY, type RegistryAccessApis } from "../src/runtime/ec2/registry-access.js";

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

describe("registry access (GH-1160)", () => {
  const BUCKET = "pixie-env-registry-ex-12345678-111122223333";
  const ROLE = "arn:aws:iam::111122223333:role/pixie-env-registry-ex-12345678";
  function fakes(now: { t: number }) {
    const assumed: { RoleArn: string; RoleSessionName: string; Policy: string; DurationSeconds: number }[] = [];
    const apis: RegistryAccessApis = {
      assumeRole: async (r) => { assumed.push(r); return { accessKeyId: `AKIA-${assumed.length}`, secretAccessKey: "s", sessionToken: "t", expiresAt: now.t + r.DurationSeconds * 1000 }; },
    };
    const access = new RegistryAccess({ apis, roleArn: ROLE, bucket: BUCKET, region: "us-east-2", now: () => now.t });
    return { access, assumed };
  }
  const policyOf = (p: string) => JSON.parse(p) as { Statement: { Action: string[]; Resource: string; Condition?: unknown }[] };

  it("comes from a session of the registry role whose policy reaches one organization's folder: read to pull, read and write to push", async () => {
    const { access, assumed } = fakes({ t: 1_800_000_000_000 });
    const pull = await access.for(A, "pull");
    expect(pull).toMatchObject({ bucket: BUCKET, region: "us-east-2", folder: A, creds: { accessKeyId: "AKIA-1" } });
    expect(assumed[0]).toMatchObject({ RoleArn: ROLE, DurationSeconds: 3600 });
    expect(assumed[0]!.RoleSessionName).toMatch(/^[\w+=,.@-]{2,64}$/);
    expect(policyOf(assumed[0]!.Policy).Statement).toEqual([
      { Effect: "Allow", Action: ["s3:GetObject"], Resource: `arn:aws:s3:::${BUCKET}/${A}/*` },
      { Effect: "Allow", Action: ["s3:ListBucket"], Resource: `arn:aws:s3:::${BUCKET}`, Condition: { StringLike: { "s3:prefix": [`${A}/*`, `${A}/`] } } },
    ]);
    await access.for(A, "push");
    const push = policyOf(assumed[1]!.Policy).Statement;
    expect(push[0]!.Action).toEqual(["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"]);
    expect(push[0]!.Resource).toBe(`arn:aws:s3:::${BUCKET}/${A}/*`);
    expect(push[1]).toEqual({ Effect: "Allow", Action: ["s3:ListBucket"], Resource: `arn:aws:s3:::${BUCKET}`, Condition: { StringLike: { "s3:prefix": [`${A}/*`, `${A}/`] } } });
    // S3 sends no s3:prefix with ListMultipartUploads, so a condition on it would refuse the registry every push.
    expect(push[2]).toEqual({ Effect: "Allow", Action: ["s3:ListBucketMultipartUploads"], Resource: `arn:aws:s3:::${BUCKET}` });
  });

  it("is one organization's alone, kept while it has 40 minutes left, then asked for again", async () => {
    const now = { t: 1_800_000_000_000 };
    const { access, assumed } = fakes(now);
    const a1 = await access.for(A, "pull");
    expect(await access.for(A, "pull")).toEqual(a1);
    expect(assumed).toHaveLength(1);
    await access.for(B, "pull");
    expect(assumed[1]!.Policy).toContain(`/${B}/*`);
    expect(assumed[1]!.Policy).not.toContain(A);
    now.t += 19 * 60_000;
    expect(await access.for(A, "pull")).toEqual(a1);
    now.t += 2 * 60_000;
    expect((await access.for(A, "pull")).creds.accessKeyId).not.toBe(a1.creds.accessKeyId);
    expect(assumed).toHaveLength(3);
  });

  it("refuses an organization id that could widen the policy", async () => {
    const { access } = fakes({ t: 1_800_000_000_000 });
    await expect(access.for("org_a/*", "pull")).rejects.toThrow(/not an organization id/);
    await expect(access.for("", "pull")).rejects.toThrow(/not an organization id/);
  });

  it("reaches the machine's registry as a credentials file it reads again ten minutes before they end, after the executor wrote new ones", async () => {
    const now = { t: 1_800_000_000_000 };
    const { access } = fakes(now);
    const g = await access.for(A, "push");
    const f = registryCreds(g);
    expect(f.path).toBe(REGISTRY_CREDS);
    expect(JSON.parse(f.content)).toEqual({ Version: 1, AccessKeyId: "AKIA-1", SecretAccessKey: "s", SessionToken: "t", Expiration: new Date(now.t + 50 * 60_000).toISOString() });
    // Credentials handed out have at least 40 minutes left, so a registry refreshed every REFRESH_MS always holds ones it may use.
    now.t += REFRESH_MS;
    expect(JSON.parse(registryCreds(await access.for(A, "push")).content).Expiration > new Date(now.t + REFRESH_MS).toISOString()).toBe(true);
  });

  it("starts the pinned registry on loopback, storing in the organization's folder, with no credential in its settings", async () => {
    const g = await fakes({ t: 1_800_000_000_000 }).access.for(A, "push");
    const start = startRegistry(g);
    expect(start).toContain(`--network host -v /home/ubuntu/.pixie-registry:/creds:ro -e AWS_CONFIG_FILE=/creds/config -e AWS_SDK_LOAD_CONFIG=1 `
      + `-e REGISTRY_HTTP_ADDR=127.0.0.1:5000 -e REGISTRY_STORAGE=s3 -e REGISTRY_STORAGE_S3_BUCKET=${BUCKET} -e REGISTRY_STORAGE_S3_REGION=us-east-2 `
      + `-e REGISTRY_STORAGE_S3_ROOTDIRECTORY=/${A} -e REGISTRY_STORAGE_REDIRECT_DISABLE=true ${REGISTRY_IMAGE}`);
    expect(start).toContain("credential_process = cat /creds/creds.json");
    expect(start).not.toMatch(/AKIA|AWS_SECRET|AWS_SESSION_TOKEN/);
    expect(STOP_REGISTRY).toContain(`rm -f ${REGISTRY_CREDS}`);
    expect(REGISTRY_IMAGE).toMatch(/^public\.ecr\.aws\/docker\/library\/registry:3@sha256:[0-9a-f]{64}$/);
  });
});
