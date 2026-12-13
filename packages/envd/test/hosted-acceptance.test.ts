/**
 * The hosted acceptance checks' own parts (design §16 checks 7 to 13, test/acceptance/hosted.ts): the runner keeps
 * them together and in order, and the account checks they make (no access key in the stack's parameters, trust
 * policies naming only AWS services in the customer's account, zero ingress, no public address, the marker grep, the
 * tool keys) each fail what they must. The template's roles are held to check 7's trust rule here, as created.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse, type CollectionTag, type ScalarTag } from "yaml";
import { accessKeyFindings, authorizationIdOf, codeOf, edgePortOf, hostedWorktree, ingressFindings, markerCount, median, onInstance, ORIGIN, publicIpFindings, relayLatencyFindings, removeSelfDeleteRole, retryNetwork, teardown, trustFindings, type Session } from "./acceptance/hosted.js";
import { keyDrift, TOOL_KEYS_FILE, topKeys, type ToolKeys } from "./acceptance/tool-keys.js";
import { CheckOrder, checkOf } from "./acceptance/vitest.hosted.config.js";

const RUNNER = fileURLToPath(new URL("./acceptance/run.mjs", import.meta.url));
const dry = (...args: string[]) => spawnSync(process.execPath, [RUNNER, ...args], { env: { ...process.env, PIXIE_ACCEPTANCE_DRY_RUN: "1" }, encoding: "utf8" });
const CUSTOMER = "957965645285";

/** The template's roles' trust policies, with AWS::AccountId and AWS::Partition put in as CloudFormation would. */
function templateRoles(account: string, otherRegions: boolean, selfDelete = false): Record<string, { Statement: { Principal?: unknown }[] }> {
  const fn = (tag: string, name: string): (ScalarTag | CollectionTag)[] => [
    { tag: `!${tag}`, resolve: (v: unknown) => ({ [name]: v }) } as ScalarTag,
    { tag: `!${tag}`, collection: "seq", resolve: (v: { toJSON(): unknown }) => ({ [name]: v.toJSON() }) } as unknown as CollectionTag,
    { tag: `!${tag}`, collection: "map", resolve: (v: { toJSON(): unknown }) => ({ [name]: v.toJSON() }) } as unknown as CollectionTag,
  ];
  const tags = [["Ref", "Ref"], ["Sub", "Fn::Sub"], ["GetAtt", "Fn::GetAtt"], ["Join", "Fn::Join"], ["Select", "Fn::Select"], ["Split", "Fn::Split"], ["If", "Fn::If"],
    ["Equals", "Fn::Equals"], ["Not", "Fn::Not"], ["GetAZs", "Fn::GetAZs"], ["Base64", "Fn::Base64"]].flatMap(([t, n]) => fn(t!, n!));
  const t = parse(readFileSync(join(import.meta.dirname, "../onboarding/account-stack.yaml"), "utf8"), { customTags: tags }) as { Resources: Record<string, { Type: string; Condition?: string; Properties: { AssumeRolePolicyDocument: unknown } }> };
  const sub = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sub);
    if (!v || typeof v !== "object") return v;
    const o = v as Record<string, unknown>;
    if (o.Ref === "AWS::AccountId") return account;
    // A role's ARN as IAM gives it, by its logical id (the physical name is CloudFormation's).
    if (typeof o["Fn::GetAtt"] === "string" && (o["Fn::GetAtt"] as string).endsWith(".Arn")) return `arn:aws:iam::${account}:role/${(o["Fn::GetAtt"] as string).split(".")[0]}`;
    if (typeof o["Fn::Sub"] === "string") return (o["Fn::Sub"] as string).replaceAll("${AWS::AccountId}", account).replaceAll("${AWS::Partition}", "aws");
    return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, sub(x)]));
  };
  return Object.fromEntries(Object.entries(t.Resources).filter(([, r]) => r.Type === "AWS::IAM::Role" && (!r.Condition || (otherRegions && r.Condition === "OtherRegions") || (selfDelete && r.Condition === "SelfDelete")))
    .map(([name, r]) => [name, sub(r.Properties.AssumeRolePolicyDocument) as never]));
}

describe("retryNetwork: a call that never reached the far side is made again", () => {
  const netError = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(`write ${code}`), { code }) });

  it("makes a call that failed on the network again, and returns its first success", async () => {
    let calls = 0;
    const out = await retryNetwork(async () => { if (++calls < 3) throw netError("ETIMEDOUT"); return "ok"; }, { attempts: 4, delayMs: 0 });
    expect([out, calls]).toEqual(["ok", 3]);
  });

  it("gives up after its attempts, with the last network error", async () => {
    let calls = 0;
    await expect(retryNetwork(async () => { calls++; throw netError("ECONNRESET"); }, { attempts: 3, delayMs: 0 })).rejects.toThrow("fetch failed");
    expect(calls).toBe(3);
  });

  it("never repeats a call the far side answered, such as an HTTP error", async () => {
    let calls = 0;
    await expect(retryNetwork(async () => { calls++; throw new Error("Supabase POST /token answered 400: invalid_grant"); }, { attempts: 4, delayMs: 0 })).rejects.toThrow("400");
    expect(calls).toBe(1);
  });
});

describe("the hosted acceptance checks (design §16, checks 7 to 13)", () => {
  it("runs checks 7 to 13 together under the hosted config, and refuses to mix them with the self-hosted checks", () => {
    const r = dry("--check", "7-13");
    expect([r.status, r.stdout.trim().split("\n")], r.stderr).toEqual([0, ["# --config test/acceptance/vitest.hosted.config.ts", ...[7, 8, 9, 11, 12, 13].map((n) => `test/acceptance/check-${n}.test.ts`)]]);
    // Check 10 was retired with the executor's ID-token check: a range skips it, and asking for it alone says why.
    const ten = dry("--check", "10");
    expect([ten.status, ten.stderr]).toEqual([64, expect.stringContaining("check 10 was retired")]);
    expect(dry("--check", "9").stdout.trim().split("\n")[0]).toBe("# --config test/acceptance/vitest.hosted.config.ts");
    const mixed = dry("--check", "13,19");
    expect([mixed.status, mixed.stderr]).toEqual([64, expect.stringContaining("share one hosted session")]);
    // The self-hosted checks run as before, without it.
    expect(dry("--check", "19-20").stdout).not.toContain("--config");
  });

  it("orders the hosted files by check number, so check 13's deletion runs last", async () => {
    const spec = (n: number) => ({ moduleId: `/x/test/acceptance/check-${n}.test.ts` });
    const sorted = await new CheckOrder({ config: {} } as never).sort([13, 7, 12, 9, 11, 8].map(spec) as never);
    expect((sorted as unknown as { moduleId: string }[]).map((x) => checkOf(x.moduleId))).toEqual([7, 8, 9, 11, 12, 13]);
  });

  it("check 7: finds an access key in the stack's parameters, by name or by value, and none in the template's or a real stack's", () => {
    const real = [
      { ParameterKey: "EnrollmentToken", ParameterValue: "****" }, { ParameterKey: "ControlUrl", ParameterValue: "https://e2e.envd-staging.gopixie.ai" },
      { ParameterKey: "ReleaseIdentity", ParameterValue: `key:${Buffer.from("-----BEGIN PUBLIC KEY-----\n" + "A".repeat(120) + "\n-----END PUBLIC KEY-----\n").toString("base64")}` },
      { ParameterKey: "ReleaseUrl", ParameterValue: "https://pixie-e2e-rel-1-957965645285.s3.us-east-2.amazonaws.com/e2e-acc-1" }, { ParameterKey: "SubnetIds", ParameterValue: "" },
    ];
    expect(accessKeyFindings(real)).toEqual([]);
    expect(accessKeyFindings([...real, { ParameterKey: "AwsAccessKeyId", ParameterValue: "x" }])).toEqual(["AwsAccessKeyId: names a credential"]);
    expect(accessKeyFindings([{ ParameterKey: "Extra", ParameterValue: "AKIAIOSFODNN7EXAMPLE" }])).toEqual(["Extra: holds an access key id"]);
    expect(accessKeyFindings([{ ParameterKey: "Extra", ParameterValue: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" }])).toEqual(["Extra: holds what looks like a secret access key"]);
    const declared = Object.keys((parse(readFileSync(join(import.meta.dirname, "../onboarding/account-stack.yaml"), "utf8").replace(/!\w+/g, ""), { uniqueKeys: false }) as { Parameters: Record<string, unknown> }).Parameters);
    expect(declared.length).toBeGreaterThan(8);
    expect(accessKeyFindings(declared.map((k) => ({ ParameterKey: k })))).toEqual([]);
  });

  it("check 7: every role the stack creates trusts only AWS services in the customer's account; the StackSet execution role only the stack's StackSet administration role", () => {
    const roles = templateRoles(CUSTOMER, false);
    expect(Object.keys(roles).sort()).toEqual(["BuilderRole", "CleanupRole", "ExecutorRole", "RegistryRole", "SweeperRole", "VmRole"]);
    // The registry role, which every stack has since GH-1160, may trust the stack's own executor role and nothing else.
    const executorArn = `arn:aws:iam::${CUSTOMER}:role/ExecutorRole`;
    expect(roles.RegistryRole!.Statement.map((x) => x.Principal)).toEqual([{ AWS: executorArn }]);
    expect(Object.entries(roles).flatMap(([name, doc]) => trustFindings(name, doc, CUSTOMER, name === "RegistryRole" ? [executorArn] : []))).toEqual([]);
    // What it fails: another account, an account principal, a wildcard, a principal that isn't an AWS service.
    const svc = { Effect: "Allow", Principal: { Service: "ec2.amazonaws.com" } };
    expect(trustFindings("r", { Statement: [{ ...svc, Condition: { StringEquals: { "aws:SourceAccount": "203814181515" } } } as never] }, CUSTOMER)).toEqual(["r: names account 203814181515"]);
    expect(trustFindings("r", { Statement: [{ Effect: "Allow", Principal: { AWS: `arn:aws:iam::${CUSTOMER}:root` } }] }, CUSTOMER)).toEqual([`r: AWS principal "arn:aws:iam::${CUSTOMER}:root"`]);
    expect(trustFindings("r", { Statement: [{ Effect: "Allow", Principal: "*" }] }, CUSTOMER)).toEqual(['r: principal "*"']);
    expect(trustFindings("r", { Statement: [{ Effect: "Allow", Principal: { Service: "evil.example.com" } }] }, CUSTOMER)).toEqual(['r: service "evil.example.com"']);
    expect(trustFindings("r", { Statement: [{ Effect: "Allow", Principal: { Federated: "accounts.google.com" } }] }, CUSTOMER)).toEqual(['r: Federated principal "accounts.google.com"']);
    // With SweeperRegions the stack adds its StackSet's roles. Check 7, reworded with the owner's approval: the execution
    // role may trust the stack's own StackSet administration role, which self-managed StackSets assume it through, and
    // nothing else; not the account's root (any principal the account's policies allow) as it once did.
    const withRegions = templateRoles(CUSTOMER, true);
    const adminArn = `arn:aws:iam::${CUSTOMER}:role/StackSetAdminRole`;
    expect(Object.keys(withRegions).sort()).toEqual(["BuilderRole", "CleanupRole", "ExecutorRole", "RegistryRole", "StackSetAdminRole", "StackSetExecutionRole", "SweeperRole", "VmRole"]);
    expect(withRegions.StackSetExecutionRole!.Statement.map((x) => x.Principal)).toEqual([{ AWS: adminArn }]);
    expect(Object.entries(withRegions).flatMap(([name, doc]) => trustFindings(name, doc, CUSTOMER, name === "StackSetExecutionRole" ? [adminArn] : name === "RegistryRole" ? [executorArn] : []))).toEqual([]);
    // The exception is that one role, and that one ARN: the root, another role, or the same trust on another role, are findings.
    expect(trustFindings("StackSetExecutionRole", { Statement: [{ Effect: "Allow", Principal: { AWS: `arn:aws:iam::${CUSTOMER}:root` } }] }, CUSTOMER, [adminArn]))
      .toEqual([`StackSetExecutionRole: AWS principal "arn:aws:iam::${CUSTOMER}:root"`]);
    expect(trustFindings("StackSetExecutionRole", { Statement: [{ Effect: "Allow", Principal: { AWS: [adminArn, `arn:aws:iam::${CUSTOMER}:role/other`] } }] }, CUSTOMER, [adminArn])).toHaveLength(1);
    expect(trustFindings("VmRole", { Statement: [{ Effect: "Allow", Principal: { AWS: adminArn } }] }, CUSTOMER)).toEqual([`VmRole: AWS principal "${adminArn}"`]);
    // A test stack's self-delete role (TestSelfDeleteMinutes above 0) trusts Lambda in the account, like the others.
    const test = templateRoles(CUSTOMER, false, true);
    expect(Object.keys(test)).toContain("SelfDeleteRole");
    expect(Object.entries(test).flatMap(([name, doc]) => trustFindings(name, doc, CUSTOMER, name === "RegistryRole" ? [executorArn] : []))).toEqual([]);
  });

  it("check 13: finds an ingress rule on a group and a public address on an interface", () => {
    expect(ingressFindings([{ GroupId: "sg-1", IpPermissions: [] }, { GroupId: "sg-2", IpPermissions: [] }])).toEqual([]);
    expect(ingressFindings([{ GroupId: "sg-1", IpPermissions: [{ IpProtocol: "tcp", FromPort: 22 }] }])).toEqual([expect.stringMatching(/^sg-1: 1 ingress rule/)]);
    expect(publicIpFindings([{ NetworkInterfaceId: "eni-1" }, { NetworkInterfaceId: "eni-2", PrivateIpAddresses: [{}] }])).toEqual([]);
    expect(publicIpFindings([{ NetworkInterfaceId: "eni-1", Association: { PublicIp: "3.3.3.3" } }])).toEqual(["eni-1: 3.3.3.3"]);
    expect(publicIpFindings([{ NetworkInterfaceId: "eni-1", PrivateIpAddresses: [{ Association: { PublicIp: "3.3.3.4" } }] }])).toEqual(["eni-1: a public address"]);
  });

  it("check 9: counts the marker in text and in bytes", () => {
    expect(markerCount("a\nb marker-1 c\nmarker-1\n", "marker-1")).toBe(2);
    expect(markerCount("nothing here", "marker-1")).toBe(0);
    expect(markerCount(Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from("xmarker-1y")]), "marker-1")).toBe(1);
    expect(markerCount(Buffer.from([0, 1, 2]), "marker-1")).toBe(0);
  });

  it("check 8: a hosted result's keys must be the self-hosted ones, the result type's optional keys aside", () => {
    const pinned = JSON.parse(readFileSync(TOOL_KEYS_FILE, "utf8")) as ToolKeys;
    const status = Object.fromEntries(pinned["env.status"]!.keys.filter((k) => !k.includes(".") && !k.includes("[")).map((k) => [k, k === "services" ? [{ name: "a", state: "running", image: "i" }] : k === "urls" ? { web: "u" } : k === "deadlines" ? { idle: 1, hard: 2 } : k === "hold" ? { ms: 1, until: 2, renewing: true } : 1]));
    expect(keyDrift("env.status", status, pinned)).toEqual({ missing: [], extra: [] });
    // A state's own keys are allowed: an image built, a verify run.
    expect(keyDrift("env.status", { ...status, build: { services: { api: { image: "x", reason: "present" } } }, verified: { runId: "r" } }, pinned)).toEqual({ missing: [], extra: [] });
    const { hold: _hold, ...noHold } = status;
    expect(keyDrift("env.status", { ...noHold, holdMs: 1 }, pinned)).toEqual({ missing: ["hold", "hold.ms", "hold.renewing", "hold.until"], extra: ["holdMs"] });
    expect(topKeys({ lines: [{ at: 1, service: "a", line: "x" }] })).toEqual(pinned["env.logs"]!.keys);
    // env_reset_data answers a map by data service: its entries' keys are DataState's, whatever the service is called.
    const state = { provider: "migrate", templateVersion: "v1", seededAt: 1, outputs: {} };
    expect(keyDrift("env.resetData", { postgres: state }, pinned)).toEqual({ missing: [], extra: [] });
    expect(keyDrift("env.resetData", { db: { ...state, rows: 1 } }, pinned)).toEqual({ missing: [], extra: ["*.rows"] });
    // Its DataState keys and env_sql's are required: a hosted result without one is a drift.
    const { seededAt: _s, ...noSeeded } = state;
    expect(keyDrift("env.resetData", { postgres: noSeeded }, pinned)).toEqual({ missing: ["*.seededAt"], extra: [] });
    expect(keyDrift("env.resetData", {}, pinned).missing).toEqual(["*", "*.outputs", "*.provider", "*.seededAt", "*.templateVersion"]);
    expect(keyDrift("env.sql", { columns: ["?column?"], rows: [["1"]], truncated: false }, pinned)).toEqual({ missing: [], extra: [] });
    expect(keyDrift("env.sql", { columns: ["?column?"], rows: [["1"]] }, pinned)).toEqual({ missing: ["truncated"], extra: [] });
  });

  it("check 12: a command to an instance SSM hasn't registered yet is sent again until it has", async () => {
    // A stand-in aws: send-command fails InvalidInstanceId twice, as for a replacement the group just put in service.
    const dir = mkdtempSync(join(tmpdir(), "pixie-fake-aws-"));
    writeFileSync(join(dir, "aws"), `#!/bin/sh
case "$*" in
  *send-command*) n=$(cat "${dir}/sends" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${dir}/sends"
    [ $n -le 2 ] && { echo "An error occurred (InvalidInstanceId) when calling the SendCommand operation: Instances not in a valid state for account" >&2; exit 254; }
    echo '{"Command":{"CommandId":"c-1"}}' ;;
  *get-command-invocation*) echo '{"Status":"Success","StandardOutputContent":"started in the executor role","StandardErrorContent":""}' ;;
esac
`);
    chmodSync(join(dir, "aws"), 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${dir}:${path}`;
    try {
      expect(await onInstance("i-new", "journalctl", 60, { retryMs: 10, pollMs: 10 })).toBe("started in the executor role");
      expect(readFileSync(join(dir, "sends"), "utf8").trim()).toBe("3");
      // Anything else, or past the wait, still fails.
      writeFileSync(join(dir, "sends"), "0");
      await expect(onInstance("i-new", "journalctl", 60, { registerS: 0, retryMs: 10, pollMs: 10 })).rejects.toThrow(/InvalidInstanceId/);
    } finally { process.env.PATH = path; }
  });

  it("the teardown removes the self-delete role the run's stack kept, and no other stack's", () => {
    const dir = mkdtempSync(join(tmpdir(), "pixie-fake-iam-"));
    writeFileSync(join(dir, "aws"), `#!/bin/sh
echo "$*" >> "${dir}/calls"
case "$*" in
  *list-roles*) echo '{"Roles":[{"RoleName":"ours"},{"RoleName":"theirs"}]}' ;;
  *list-role-tags*ours*) echo '{"Tags":[{"Key":"pixie:stack","Value":"pixie-e2e-acc-1"}]}' ;;
  *list-role-tags*theirs*) echo '{"Tags":[{"Key":"pixie:stack","Value":"pixie-e2e-acc-2"}]}' ;;
  *list-role-policies*) echo '{"PolicyNames":["delete-this-stack"]}' ;;
  *) echo '{}' ;;
esac
`);
    chmodSync(join(dir, "aws"), 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${dir}:${path}`;
    try {
      expect(removeSelfDeleteRole("pixie-customer", "pixie-e2e-acc-1")).toEqual(["ours"]);
      const calls = readFileSync(join(dir, "calls"), "utf8");
      expect(calls).toContain("iam list-roles --path-prefix /pixie-self-delete/");
      expect(calls).toContain("iam delete-role-policy --role-name ours --policy-name delete-this-stack");
      expect(calls).toContain("iam delete-role --role-name ours");
      expect(calls).not.toMatch(/delete-role.*theirs/);
    } finally { process.env.PATH = path; }
  });

  it("check 7: reads the authorization a sign-in's consent page is asked about, and the code its approval's redirect carries", () => {
    expect(authorizationIdOf("https://site.example/oauth/consent?authorization_id=auth-123")).toBe("auth-123");
    expect(authorizationIdOf("/oauth/consent?authorization_id=auth-456")).toBe("auth-456");
    expect(() => authorizationIdOf("https://site.example/oauth/consent?error=access_denied")).toThrow(/names no authorization/);
    expect(codeOf("https://site.example/cli/code?code=c0de&state=s")).toBe("c0de");
    expect(() => codeOf("https://site.example/cli/code?error=access_denied")).toThrow(/with no code/);
  });

  it("check 8 (RLY-12): holds the relay's median to 30 ms above the direct forward's, over 200 requests each, and finds the VM's edge port", () => {
    const at = (ms: number) => Array.from({ length: 200 }, (_, i) => ms + (i % 7));
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(relayLatencyFindings(at(40), at(15))).toEqual([]);
    expect(relayLatencyFindings(at(46), at(15))).toEqual([expect.stringMatching(/31\.0 ms above the direct 18\.0 ms \(bound 30 ms\)/)]);
    expect(relayLatencyFindings(at(20).slice(0, 199), at(15))).toEqual(["relay: 199 samples, not 200"]);
    expect(edgePortOf("large-postgres-1 5432/tcp\nlarge-pixie-edge-1 127.0.0.1:49153->7480/tcp\n")).toBe(49153);
    expect(() => edgePortOf("large-web-1 3000/tcp")).toThrow(/no pixie-edge port/);
  });

  it("the hosted worktree carries the markers, idles out after 30 minutes and has the project's remote; the teardown of no session does nothing", async () => {
    const work = mkdtempSync(join(tmpdir(), "pixie-hosted-wt-"));
    const s: Session = { runId: "e2e-acc-test", work, home: join(work, "home") };
    const { wt, marker } = hostedWorktree(s);
    expect(readFileSync(join(wt, "services/api/src/version.ts"), "utf8")).toContain(`// acceptance marker ${marker}`);
    expect((parse(readFileSync(join(wt, "compose.env.yaml"), "utf8")) as { "x-env": { lifecycle: unknown } })["x-env"].lifecycle).toEqual({ idle_ttl: "30m", max_ttl: "3d" });
    expect(spawnSync("git", ["-C", wt, "remote", "get-url", "origin"], { encoding: "utf8" }).stdout.trim()).toBe(ORIGIN);
    expect(spawnSync("git", ["-C", wt, "status", "--porcelain"], { encoding: "utf8" }).stdout).toBe("");
    expect(await teardown(mkdtempSync(join(tmpdir(), "pixie-hosted-none-")))).toEqual({ errors: [], left: {} });
  });
});
