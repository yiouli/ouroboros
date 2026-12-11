/**
 * A project's secrets on an executor that serves several organizations (docs/hosted-envd-service, the shared
 * cluster): a member sets them through the relay, the executor keeps each organization's apart, a project compiles
 * with its own and no other's, and no call ever hands a value back.
 */
import { exportJWK, generateKeyPair as joseKeys } from "jose";
import { afterAll, describe, expect, it } from "vitest";
import { secretResolver } from "../src/agent/secrets.js";
import { MAX_SECRET_BYTES, MAX_SECRETS_PER_PROJECT, TenantSecrets } from "../src/agent/tenant-secrets.js";
import { TenantProjects } from "../src/agent/tenants.js";
import { parseArgs, secretCall } from "../src/cli.js";
import { parseConfig } from "../src/config.js";
import { LIVE_VERBS, type SecretsCall } from "../src/protocol/live.js";
import { I4_PROTOCOL } from "../src/protocol/jobs.js";
import { auditRecord } from "../src/relay/audit.js";
import { signGrant } from "../src/relay/grants.js";
import { readAll } from "../src/relay/mux.js";
import { fingerprint, generateKeyPair } from "../src/relay/noise.js";
import { serveStream, type LiveServices } from "../src/relay/serve.js";
import { acceptSession, openSession, type StreamContext } from "../src/relay/session.js";
import { FakeBucket, FakeSecrets } from "./aws-fakes.js";
import { fakeIdp } from "./fake-idp.js";
import { wirePair } from "./relay-fakes.js";

const A = "org_aaaaaaaaaaaa", B = "org_bbbbbbbbbbbb";
const EX = "ex-5ec0de00";
const store = () => {
  const sm = new FakeSecrets(), bucket = new FakeBucket();
  return { sm, bucket, secrets: new TenantSecrets({ executorId: EX, secrets: sm, store: bucket }) };
};

describe("an organization's project secrets", () => {
  it("keeps a value under the executor's, the organization's and the project's names, and lists names only", async () => {
    const { sm, bucket, secrets } = store();
    expect(await secrets.set(A, "shop", "API_KEY", Buffer.from("sk-acme-1"))).toEqual({ name: "API_KEY" });
    await secrets.set(A, "shop", "DB_URL", Buffer.from("postgres://a"));
    expect([...sm.values]).toEqual([[`pixie-env/${EX}/t/${A}/shop/API_KEY`, "sk-acme-1"], [`pixie-env/${EX}/t/${A}/shop/DB_URL`, "postgres://a"]]);
    expect(sm.tags.get(`pixie-env/${EX}/t/${A}/shop/API_KEY`)).toEqual({ "pixie:managed": "true", "pixie:machine": EX, "pixie:tenant": A });
    expect(await secrets.list(A, "shop")).toEqual(["API_KEY", "DB_URL"]);
    // The names are one object in the stack's bucket, which holds no value.
    expect(JSON.parse(bucket.objects.get(`tenants/${A}/shop/secrets.json`)!.toString())).toEqual({ names: ["API_KEY", "DB_URL"] });
    expect(JSON.stringify([...bucket.objects.values()].map(String))).not.toContain("sk-acme-1");
    // A second executor process reads the names back from the bucket.
    expect(await new TenantSecrets({ executorId: EX, secrets: sm, store: bucket }).list(A, "shop")).toEqual(["API_KEY", "DB_URL"]);
  });

  it("gives another organization's project of the same name nothing, and another project of the same organization nothing", async () => {
    const { secrets } = store();
    await secrets.set(A, "shop", "API_KEY", Buffer.from("sk-acme-1"));
    expect(await secrets.list(B, "shop")).toEqual([]);
    expect(await secrets.refs(B, "shop")).toEqual({});
    expect(await secrets.list(A, "api")).toEqual([]);
    // Each sets its own under the same name, and neither changes the other's.
    await secrets.set(B, "shop", "API_KEY", Buffer.from("sk-bolt-1"));
    expect(await secrets.refs(A, "shop")).toEqual({ API_KEY: `aws-sm:pixie-env/${EX}/t/${A}/shop/API_KEY` });
    expect(await secrets.refs(B, "shop")).toEqual({ API_KEY: `aws-sm:pixie-env/${EX}/t/${B}/shop/API_KEY` });
  });

  it("replaces a value under the same name, and removes a name with its value", async () => {
    const { sm, secrets } = store();
    await secrets.set(A, "shop", "API_KEY", Buffer.from("old"));
    await secrets.set(A, "shop", "API_KEY", Buffer.from("new"));
    expect(await secrets.list(A, "shop")).toEqual(["API_KEY"]);
    expect(sm.values.get(`pixie-env/${EX}/t/${A}/shop/API_KEY`)).toBe("new");
    expect(await secrets.remove(A, "shop", "API_KEY")).toEqual({ removed: true });
    expect(await secrets.list(A, "shop")).toEqual([]);
    expect(sm.values.size).toBe(0);
    expect(await secrets.remove(A, "shop", "API_KEY")).toEqual({ removed: false });
  });

  it("keeps every name when several are set at once", async () => {
    const { secrets } = store();
    await Promise.all(["A1", "B2", "C3", "D4", "E5"].map((n) => secrets.set(A, "shop", n, Buffer.from(n))));
    expect(await secrets.list(A, "shop")).toEqual(["A1", "B2", "C3", "D4", "E5"]);
  });

  it("refuses a name, an organization or a project that could reach outside its own path, and a value that is empty or too large", async () => {
    const { sm, secrets } = store();
    const v = Buffer.from("x");
    for (const name of ["", "a/b", "../x", "A B", "1ABC", "A".repeat(65), "A-B"]) await expect(secrets.set(A, "shop", name, v), name).rejects.toThrow(/a secret's name is letters, digits and _/);
    for (const [tenant, project] of [["org_a/../org_b", "shop"], [A, "shop/../api"], [A, ".."], ["", "shop"], [A, ""], [`${A}/x`, "shop"]] as const) {
      await expect(secrets.set(tenant, project, "API_KEY", v), `${tenant} ${project}`).rejects.toThrow(/isn't an organization and a project/);
      await expect(secrets.list(tenant, project)).rejects.toThrow(/isn't an organization and a project/);
    }
    await expect(secrets.set(A, "shop", "API_KEY", Buffer.alloc(0))).rejects.toThrow(/no value for API_KEY/);
    await expect(secrets.set(A, "shop", "API_KEY", Buffer.alloc(MAX_SECRET_BYTES + 1, 1))).rejects.toThrow(/at most 49152/);
    expect(sm.values.size).toBe(0);
    for (let i = 0; i < MAX_SECRETS_PER_PROJECT; i++) await secrets.set(A, "full", `S${i}`, v);
    await expect(secrets.set(A, "full", "ONE_MORE", v)).rejects.toThrow(/already has 100 secrets/);
    // A name it already has can still be given a new value.
    await expect(secrets.set(A, "full", "S0", Buffer.from("y"))).resolves.toEqual({ name: "S0" });
  });

  it("deletes every secret of every project of an organization when its account is deleted, and no other organization's", async () => {
    const { sm, bucket, secrets } = store();
    await secrets.set(A, "shop", "API_KEY", Buffer.from("a1"));
    await secrets.set(A, "shop", "DB_URL", Buffer.from("a2"));
    await secrets.set(A, "api", "TOKEN", Buffer.from("a3"));
    await secrets.set(B, "shop", "API_KEY", Buffer.from("b1"));
    // An organization whose id only starts the same is another organization.
    await secrets.set(`${A}x`, "shop", "API_KEY", Buffer.from("x1"));
    expect(await secrets.purge(A)).toBe(3);
    expect([...sm.values.keys()].sort()).toEqual([`pixie-env/${EX}/t/${A}x/shop/API_KEY`, `pixie-env/${EX}/t/${B}/shop/API_KEY`]);
    expect([...bucket.objects.keys()].sort()).toEqual([`tenants/${A}x/shop/secrets.json`, `tenants/${B}/shop/secrets.json`]);
    expect(await secrets.list(A, "shop")).toEqual([]);
    // Again, with nothing left, it deletes nothing and fails nothing.
    expect(await secrets.purge(A)).toBe(0);
    await expect(secrets.purge("org_a/../org_b")).rejects.toThrow(/isn't an organization/);
    // The organization's projects are dropped from the executor's settings too, and the other's stay.
    const tenants = new TenantProjects({ limits: () => parseConfig("executor:\n  tenants: { instance_types: [t3.medium], builder_types: [t3.large] }\n").executor.tenants!, ec2: () => ({ region: "us-east-2" }) });
    tenants.ensure(A, "shop"); tenants.ensure(A, "api"); tenants.ensure(B, "shop"); tenants.ensure(`${A}x`, "shop");
    expect(tenants.forget(A)).toBe(2);
    expect(tenants.all().map((p) => p.name).sort()).toEqual([`${A}x.shop`, `${B}.shop`]);
  });

  it("reaches the compile of that organization's project and no other's", async () => {
    const { sm, secrets } = store();
    const tenants = new TenantProjects({
      limits: () => parseConfig("executor:\n  tenants: { instance_types: [t3.medium], builder_types: [t3.large] }\n").executor.tenants!, ec2: () => ({ region: "us-east-2" }),
    });
    const resolve = secretResolver({ awsSm: (name) => sm.get(name) });
    await secrets.set(A, "shop", "API_KEY", Buffer.from("sk-acme-1"));
    // As the executor does when it takes a job: each project's settings get the names its organization has set.
    const settings = tenants.ensure(A, "shop");
    for (const t of [A, B]) tenants.setSecrets(t, "shop", await secrets.refs(t, "shop"));
    // The settings a compile reads are the same object, now holding the reference, which resolves to the value.
    expect(tenants.get(`${A}.shop`)).toBe(settings);
    expect(settings.secrets).toEqual({ API_KEY: `aws-sm:pixie-env/${EX}/t/${A}/shop/API_KEY` });
    expect(await resolve(settings.secrets.API_KEY!)).toBe("sk-acme-1");
    expect(tenants.get(`${B}.shop`)!.secrets).toEqual({});
  });
});

describe("the secrets verb in the relay", async () => {
  const idp = await fakeIdp();
  afterAll(() => idp.close());
  const gk = await joseKeys("EdDSA", { extractable: true });
  const grantPriv = await exportJWK(gk.privateKey), grantPub = await exportJWK(gk.publicKey);
  const machine = generateKeyPair(), executor = generateKeyPair();
  const grant = (org: string, verbs: string[]) => signGrant(grantPriv, { sub: "sub-ada", rk: fingerprint(machine.publicKey), project: "shop", verbs: verbs as never, org }, Date.now()).then((g) => g.token);

  /** A relay session to an executor whose `secrets` service is `secrets`, or one with none, as a profile's projects have. */
  async function connect(grants: string[], secrets: TenantSecrets | null) {
    const [c, x] = wirePair();
    const seen: StreamContext[] = [];
    const svc = { target: async () => null, ...(secrets ? { secrets: (p: string, call: SecretsCall, value: Buffer | null) => secrets.handle(seen.at(-1)!.grant.org!, p, call, value) } : {}) } as unknown as LiveServices;
    void acceptSession(x, {
      key: executor, grantKey: grantPub, now: () => Date.now(),
      projectOf: async () => null, handle: (s, ctx) => { seen.push(ctx); serveStream(svc, s, ctx); },
    });
    const session = await openSession(c, { key: machine, executorKey: executor.publicKey, pinned: [fingerprint(executor.publicKey)],
      proofs: { grants } });
    const call = async (verb: string, args: object, body?: string) => {
      const s = session.open({ verb: verb as never, grant: 0, env: null, args: { project: "shop", ...args } });
      s.end(body);
      return JSON.parse((await readAll(s)).toString()) as { result?: unknown; error?: { code: string; message: string } };
    };
    return { call, seen, session };
  }

  it("is a verb of its own, known from protocol 3", () => {
    expect(LIVE_VERBS).toContain("secrets");
    expect(I4_PROTOCOL).toBe(3);
  });

  it("sets a secret from the stream's body, lists names and removes one, for the grant's organization", async () => {
    const { sm, secrets } = store();
    const { call } = await connect([await grant(A, ["secrets"])], secrets);
    expect(await call("secrets", { op: "set", name: "API_KEY" }, "sk-acme-1")).toEqual({ result: { name: "API_KEY" } });
    expect(sm.values.get(`pixie-env/${EX}/t/${A}/shop/API_KEY`)).toBe("sk-acme-1");
    const listed = await call("secrets", { op: "list" });
    expect(listed).toEqual({ result: { names: ["API_KEY"] } });
    expect(JSON.stringify(listed)).not.toContain("sk-acme-1");
    expect(await call("secrets", { op: "remove", name: "API_KEY" })).toEqual({ result: { removed: true } });
    expect(sm.values.size).toBe(0);
    // Nothing answers with a value: there is no call that reads one.
    await secrets.set(A, "shop", "KEPT", Buffer.from("sk-kept"));
    await expect(call("secrets", { op: "get", name: "KEPT" })).rejects.toThrow(/no secrets call get/);
    await secrets.remove(A, "shop", "KEPT");
    // Another organization's member, on the same executor and the same project name, sees none of it.
    await secrets.set(A, "shop", "API_KEY", Buffer.from("sk-acme-2"));
    const other = await connect([await grant(B, ["secrets"])], secrets);
    expect(await other.call("secrets", { op: "list" })).toEqual({ result: { names: [] } });
  });

  it("keeps the value out of the executor's audit of the call", async () => {
    const { secrets } = store();
    const { call, seen } = await connect([await grant(A, ["secrets"])], secrets);
    await call("secrets", { op: "set", name: "API_KEY" }, "sk-acme-very-secret");
    const record = JSON.stringify(auditRecord(seen[0]!, Date.now()));
    expect(record).toContain("API_KEY");
    expect(record).not.toContain("sk-acme-very-secret");
    expect(JSON.stringify(seen[0]!.args)).not.toContain("sk-acme-very-secret");
  });

  it("refuses a stream under a grant that doesn't name the verb, and an executor whose secrets are its profile's", async () => {
    const { secrets, sm } = store();
    const { session } = await connect([await grant(A, ["source", "images"])], secrets);
    const s = session.open({ verb: "secrets" as never, grant: 0, env: null, args: { project: "shop", op: "set", name: "API_KEY" } });
    s.end("sk");
    await expect(readAll(s)).rejects.toThrow(/forbidden|grant/);
    expect(sm.values.size).toBe(0);
    const own = await connect([await grant(A, ["secrets"])], null);
    const sx = own.session.open({ verb: "secrets" as never, grant: 0, env: null, args: { project: "shop", op: "list" } });
    sx.end();
    await expect(readAll(sx)).rejects.toThrow(/this executor's secrets are set in its operator profile/);
  });
});

describe("pixie-env secret", () => {
  const call = (argv: string[], stdin?: string) => secretCall(parseArgs(argv), "/wt", stdin === undefined ? null : Buffer.from(stdin));

  it("takes the value from stdin, dropping the one newline echo adds, and never from an argument", () => {
    expect(call(["set", "API_KEY"], "sk-1\n")).toEqual({ method: "secret.set", params: { worktree: "/wt", name: "API_KEY", value: Buffer.from("sk-1").toString("base64") } });
    expect(call(["set", "API_KEY"], "sk-1\r\n").params).toMatchObject({ value: Buffer.from("sk-1").toString("base64") });
    // A value's own newlines stay, as in a PEM key.
    expect(call(["set", "KEY", "--project", "shop"], "line1\nline2\n")).toEqual({ method: "secret.set", params: { project: "shop", name: "KEY", value: Buffer.from("line1\nline2").toString("base64") } });
    expect(() => call(["set", "API_KEY"], "")).toThrow(/no value on stdin/);
    expect(() => call(["set", "API_KEY"], "\n")).toThrow(/no value on stdin/);
    expect(() => call(["set"], "x")).toThrow(/missing NAME/);
  });

  it("lists and removes by the worktree's project or the one named", () => {
    expect(call(["list"])).toEqual({ method: "secret.list", params: { worktree: "/wt" } });
    expect(call(["rm", "API_KEY", "--project", "shop"])).toEqual({ method: "secret.remove", params: { project: "shop", name: "API_KEY" } });
    expect(() => call(["show", "API_KEY"])).toThrow(/secret takes set, list or rm/);
  });
});

describe("every stored value can be found for deletion (design §14.5)", () => {
  /** A bucket whose next put fails, and whose reads can be held until released. */
  class FlakyBucket extends FakeBucket {
    failPut = false;
    hold: Promise<void> | null = null;
    override async put(key: string, body: Buffer | string) { if (this.failPut) { this.failPut = false; throw new Error("S3 500"); } return super.put(key, body); }
    override async get(key: string) { const h = this.hold; const v = await super.get(key); if (h) await h; return v; }
  }
  class FlakySecrets extends FakeSecrets {
    failRemove = false;
    override async remove(id: string) { if (this.failRemove) { this.failRemove = false; throw new Error("SM 500"); } return super.remove(id); }
  }
  const setup = () => {
    const sm = new FlakySecrets(), bucket = new FlakyBucket();
    return { sm, bucket, secrets: new TenantSecrets({ executorId: EX, secrets: sm, store: bucket }) };
  };

  it("a set whose name can't be recorded leaves no value behind", async () => {
    const { sm, bucket, secrets } = setup();
    bucket.failPut = true;
    await expect(secrets.set(A, "shop", "API_KEY", Buffer.from("v1"))).rejects.toThrow(/S3 500/);
    expect(sm.values.size).toBe(0);
  });

  it("a removal whose value delete fails keeps the name, so the organization's purge still deletes the value", async () => {
    const { sm, secrets } = setup();
    await secrets.set(A, "shop", "API_KEY", Buffer.from("v1"));
    sm.failRemove = true;
    await expect(secrets.remove(A, "shop", "API_KEY")).rejects.toThrow(/SM 500/);
    expect(await secrets.list(A, "shop")).toEqual(["API_KEY"]);
    expect(await secrets.purge(A)).toBe(1);
    expect(sm.values.size).toBe(0);
  });

  it("a slow read of the names can't overwrite a name a concurrent set added", async () => {
    const { sm, bucket } = setup();
    await new TenantSecrets({ executorId: EX, secrets: sm, store: bucket }).set(A, "shop", "A_KEY", Buffer.from("a"));
    const secrets = new TenantSecrets({ executorId: EX, secrets: sm, store: bucket });
    let release!: () => void;
    bucket.hold = new Promise((r) => { release = r; });
    const slow = secrets.list(A, "shop");
    bucket.hold = null;
    await secrets.set(A, "shop", "B_KEY", Buffer.from("b"));
    release();
    await slow;
    expect(await secrets.list(A, "shop")).toEqual(["A_KEY", "B_KEY"]);
    expect(await secrets.purge(A)).toBe(2);
    expect(sm.values.size).toBe(0);
  });
});
