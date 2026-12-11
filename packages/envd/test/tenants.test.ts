/**
 * An executor that serves several organizations (docs/hosted-envd-service, the shared cluster): its profile names
 * `executor.tenants` and no project, each organization's projects get settings and names of their own, and the relay
 * endpoint acts only for the organization a grant names.
 */
import { exportJWK, generateKeyPair as joseKeys } from "jose";
import { afterAll, describe, expect, it } from "vitest";
import { executorHostSettings, TenantProjects, tenantKey } from "../src/agent/tenants.js";
import { parseConfig } from "../src/config.js";
import { signGrant, type GrantClaims } from "../src/relay/grants.js";
import type { HostSpec } from "../src/protocol/types.js";
import { readAll } from "../src/relay/mux.js";
import { params } from "../src/runtime/ec2/ec2-host.js";
import { fingerprint, generateKeyPair } from "../src/relay/noise.js";
import { acceptSession, openSession, type StreamContext } from "../src/relay/session.js";
import { fakeIdp } from "./fake-idp.js";
import { wirePair } from "./relay-fakes.js";

const A = "org_aaaaaaaaaaaa", B = "org_bbbbbbbbbbbb";

describe("executor.tenants in the operator profile", () => {
  const profile = (extra = "") => `executor:\n  tenants:\n    instance_types: [t3.medium, m7i-flex.xlarge]\n    builder_types: [t3.large]\n${extra}`;

  it("reads the lists, the largest disk and the lifecycle limits, with their defaults", () => {
    const t = parseConfig(profile()).executor.tenants!;
    expect(t).toMatchObject({ instanceTypes: ["t3.medium", "m7i-flex.xlarge"], builderTypes: ["t3.large"], maxRootGb: 100 });
    expect(t.lifecycle.maxHoldMs).toBeGreaterThan(0);
    const set = parseConfig(profile("    max_root_gb: 40\n    lifecycle: { max_idle_ttl: 2h, max_ttl: 24h, max_hold: 3d }\n")).executor.tenants!;
    expect(set.maxRootGb).toBe(40);
    expect(set.lifecycle).toMatchObject({ maxIdleTtlMs: 2 * 3_600_000, maxTtlMs: 24 * 3_600_000, maxHoldMs: 3 * 86_400_000 });
  });

  it("is absent from a profile that doesn't name it", () => {
    expect(parseConfig("projects: {}\n").executor.tenants).toBeUndefined();
  });

  it("refuses a profile that also lists projects, and one with no instance types", () => {
    expect(() => parseConfig(profile("projects:\n  shop:\n    runtimes: { default: ec2, allowed: [ec2], ec2: { region: us-east-2 } }\n"))).toThrow(/executor\.tenants and projects can't be combined/);
    expect(() => parseConfig("executor:\n  tenants: { instance_types: [], builder_types: [t3.large] }\n")).toThrow(/executor\.tenants\.instance_types/);
  });
});

describe("a tenant's projects", () => {
  const tenants = () => new TenantProjects({
    limits: () => parseConfig("executor:\n  tenants: { instance_types: [t3.medium], builder_types: [t3.large] }\n").executor.tenants!,
    ec2: () => ({ region: "us-east-2", subnet_ids: ["subnet-1"], security_group_id: "sg-1", instance_profile: "vm-profile" }),
  });

  it("names a project by its organization and its name together", () => {
    expect(tenantKey(A, "shop")).toBe(`${A}.shop`);
    expect(tenantKey(A, "my.app")).toBe(`${A}.my.app`);
  });

  it("gives two organizations' projects of one name settings of their own", () => {
    const t = tenants();
    const a = t.ensure(A, "shop"), b = t.ensure(B, "shop");
    expect(a.name).toBe(`${A}.shop`);
    expect(b.name).toBe(`${B}.shop`);
    expect(t.ensure(A, "shop")).toBe(a);
    expect(t.all().map((p) => p.name).sort()).toEqual([`${A}.shop`, `${B}.shop`]);
    expect(t.get(`${A}.shop`)).toBe(a);
    expect(t.get("shop")).toBeUndefined();
  });

  it("makes settings no organization chose: no plugin, no external spec, no allowed risky feature, the stack's network", () => {
    const p = tenants().ensure(A, "shop");
    expect(p).toMatchObject({ allow: [], secrets: {}, runtimes: { default: "ec2", allowed: ["ec2"], params: { ec2: { region: "us-east-2", security_group_id: "sg-1" } } } });
    expect(p.spec).toBeUndefined();
    // The size is the job's to name, within the profile's list: the settings carry none to override it with.
    expect(p.runtimes.params.ec2).not.toHaveProperty("instance_type");
  });

  it("takes a host's size from the job when the profile lists it, the first listed when the job names none, and refuses any other", () => {
    const t = tenants();
    expect(t.hostParams({ instance_type: "t3.medium", root_gb: 20 })).toMatchObject({ instance_type: "t3.medium", root_gb: 20 });
    // Every organization's VM is launched on standard CPU credits, whatever a job asks.
    expect(t.hostParams({ instance_type: "t3.medium", cpu_credits: "unlimited" }).cpu_credits).toBe("standard");
    expect(t.hostParams({})).toMatchObject({ instance_type: "t3.medium" });
    expect(() => t.hostParams({ instance_type: "m7i.48xlarge" })).toThrow(/m7i\.48xlarge isn't one of executor\.tenants\.instance_types/);
    expect(() => t.hostParams({ instance_type: "t3.medium", root_gb: 500 })).toThrow(/500 GB is over executor\.tenants\.max_root_gb/);
  });
});

describe("a job's host as the executor launches it", () => {
  const EX = "ex-5ec0de00";
  const stack = { region: "us-east-2", subnet_ids: ["subnet-1"], security_group_id: "sg-1", instance_profile: "vm-profile", ami: { owner: "amazon", name: "al2023-ami-*" } };
  const tenants = () => new TenantProjects({
    limits: () => parseConfig("executor:\n  tenants: { instance_types: [t3.medium], builder_types: [t3.large] }\n").executor.tenants!,
    ec2: () => ({ ...stack }),
  });
  // As the control plane sends it: its own machine id, and the params a hosted env's desired state holds.
  const fromControlPlane = (extra: Partial<HostSpec> = {}): HostSpec => ({
    envId: "env_a622de155e00", slug: "main-c202", project: "hello-a", owner: "c", resources: {},
    expiry: { idleUntil: 0, hardUntil: 0 }, holdMs: 3_600_000, generation: 1,
    tags: { "pixie:managed": "true", "pixie:machine": "control-plane", "pixie:env": "env_a622de155e00", Owner: "c" },
    params: { instance_type: "t3.medium" }, ...extra,
  });

  it("is a provision's: the stack's network, the executor's id and the organization's", () => {
    const t = tenants();
    const p = { project: "hello-a", host: fromControlPlane() };
    executorHostSettings(p, { executorId: EX, tenant: A, tenants: t });
    expect(params(p.host)).toMatchObject({ ...stack, instance_type: "t3.medium" });
    expect(p.host.tags).toMatchObject({ "pixie:machine": EX, "pixie:tenant": A, "pixie:env": "env_a622de155e00" });
  });

  it("is also a wake's that restores the env from the sweeper's snapshot (GH-665)", () => {
    const t = tenants();
    const p = { project: "hello-a", restore: fromControlPlane({ restoreFrom: "snap-0b8e5ea6d8c38102c" }) };
    executorHostSettings(p, { executorId: EX, tenant: A, tenants: t });
    // Launchable: before the fix, params() refused it as "missing subnet_ids, security_group_id, instance_profile, ami".
    expect(params(p.restore)).toMatchObject({ ...stack, instance_type: "t3.medium" });
    // Found again by the account sweeper, the organization's reap scan and the hold renewal, which go by these tags.
    expect(p.restore.tags).toMatchObject({ "pixie:machine": EX, "pixie:tenant": A, "pixie:env": "env_a622de155e00" });
    expect(p.restore.restoreFrom).toBe("snap-0b8e5ea6d8c38102c");
  });

  it("refuses a restore whose size the profile doesn't list, as it refuses a provision's", () => {
    const t = tenants();
    const p = { project: "hello-a", restore: fromControlPlane({ restoreFrom: "snap-1", params: { instance_type: "m7i.48xlarge" } }) };
    expect(() => executorHostSettings(p, { executorId: EX, tenant: A, tenants: t })).toThrow(/isn't one of executor\.tenants\.instance_types/);
  });
});

describe("the relay endpoint of an executor that serves several organizations", async () => {
  const idp = await fakeIdp();
  afterAll(() => idp.close());
  const gk = await joseKeys("EdDSA", { extractable: true });
  const grantPriv = await exportJWK(gk.privateKey);
  const grantPub = await exportJWK(gk.publicKey);
  const machine = generateKeyPair();
  const executor = generateKeyPair();
  const rk = fingerprint(machine.publicKey);
  /** Which organization owns which environment, as the control plane's directory would answer. */
  const owner: Record<string, string> = { env_a: A, env_b: B };

  const grant = (c: { org?: string; env?: string; verbs?: string[] }) =>
    signGrant(grantPriv, { sub: "sub-alice", rk, project: "shop", ...(c.env ? { env: c.env } : {}), verbs: (c.verbs ?? ["exec"]) as never, ...(c.org ? { org: c.org } : {}) }, Date.now()).then((g) => g.token);

  async function connect(grants: string[]) {
    const [c, x] = wirePair();
    const refused: string[] = [];
    const served: StreamContext[] = [];
    const asked: { env: string; org?: string }[] = [];
    void acceptSession(x, {
      key: executor, grantKey: grantPub, now: () => Date.now(), onRefused: (r) => refused.push(r),
      // An environment is found only under the organization that owns it.
      projectOf: async (env: string, g: GrantClaims) => { asked.push({ env, ...(g.org ? { org: g.org } : {}) }); return owner[env] === g.org ? "shop" : null; },
      handle: (s, ctx) => { served.push(ctx); s.end("ok"); },
    });
    const session = openSession(c, { key: machine, executorKey: executor.publicKey, pinned: [fingerprint(executor.publicKey)],
      proofs: { grants } });
    return { session, refused, served, asked };
  }

  it("refuses a session whose grant names no organization", async () => {
    const { session, refused } = await connect([await grant({ env: "env_a" })]);
    await expect(session).rejects.toThrow(/names no organization/);
    expect(refused).toEqual(["a grant names no organization, which this executor needs to tell whose environment it is"]);
  });

  it("serves a stream on the grant's organization's own environment, and hands the organization on", async () => {
    const { session, served, asked } = await connect([await grant({ org: A, env: "env_a" })]);
    const s = (await session).open({ verb: "exec", grant: 0, env: "env_a", args: {} });
    s.end();
    expect((await readAll(s)).toString()).toBe("ok");
    expect(asked).toEqual([{ env: "env_a", org: A }]);
    expect(served[0]!.grant.org).toBe(A);
  });

  it("refuses a stream on another organization's environment as one that isn't there", async () => {
    // The grant is for the whole project, so nothing but the owner check stands between it and env_b.
    const { session, served } = await connect([await grant({ org: A })]);
    const s = (await session).open({ verb: "exec", grant: 0, env: "env_b", args: {} });
    s.end();
    await expect(readAll(s)).rejects.toThrow(/not_found: no environment env_b/);
    expect(served).toHaveLength(0);
  });
});
