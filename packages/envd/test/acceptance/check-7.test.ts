/**
 * Acceptance check 7 (design §16): the Enterprise test account connects the second sandbox account by creating one
 * CloudFormation stack from the link the control plane gives; the stack's parameters hold no AWS access key, and
 * `aws iam get-role` on every role the stack creates shows a trust policy naming only AWS service principals and no
 * account other than the sandbox account, except that the StackSet execution role may trust the stack's own StackSet
 * administration role in the same account (reworded 2026-10-31, owner-approved), and the registry role
 * (`pixie-env-registry-<executor>`, which the executor assumes to make each VM's registry token) may trust only the
 * stack's own executor role (widened 2026-11-22, owner-approved in #655's live run). A developer's machine runs
 * `pixie-env connect` and `pixie-env login`, sets the large stack's secret with `pixie-env secret set`, and `env_up`
 * reaches `ready` with URLs at `*.<slug>.localhost:7480`; `pixie-env account status --stack` with the sandbox account's
 * credentials prints the fingerprint the machine pinned for its executor (G6, G7).
 *
 * It opens the hosted session the later checks share (hosted.ts): staging, the release, the test account, the stack
 * and the developer's machine, then the large stack's cold `pixie-env up`.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { EnvStatus } from "../../src/protocol/types.js";
import { MIN } from "./harness.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { HOSTED, REGION, SANDBOX, accessKeyFindings, api, awsJson, bringUp, cli, connect, loadSession, trustFindings, type Session } from "./hosted.js";

describe.skipIf(!HOSTED)("check 7: one stack connects the account; connect, login, secret set and env_up reach ready (PIXIE_ENV_E2E_BYOC=1)", () => {
  let s: Session;

  beforeAll(async () => {
    s = await connect(loadSession());
  }, 3 * 60 * MIN);

  it("the admin's one stack: its parameters hold no AWS access key, and every role it creates trusts only AWS services in this account, except that the StackSet execution role may trust only the stack's StackSet administration role and the registry role only the stack's executor role", () => {
    // One stack, created from the link the account page asks for, made it all.
    const stacks = awsJson(SANDBOX, "cloudformation", "describe-stacks", "--stack-name", s.stack!).Stacks as { StackStatus: string; Parameters: { ParameterKey: string; ParameterValue: string }[] }[];
    expect(stacks.map((x) => x.StackStatus)).toEqual(["CREATE_COMPLETE"]);
    expect(s.templateUrl).toMatch(/^https:\/\/[a-z0-9.-]+\.s3\.[a-z0-9-]+\.amazonaws\.com\//);
    // The parameters as CloudFormation holds them, and the template's own parameter list.
    const params = stacks[0]!.Parameters;
    expect(params.map((p) => p.ParameterKey)).toEqual(expect.arrayContaining(["EnrollmentToken", "ControlUrl", "Region", "ReleaseUrl", "ReleaseVersion", "ReleaseIdentity"]));
    expect(accessKeyFindings(params)).toEqual([]);
    const declared = awsJson(SANDBOX, "cloudformation", "get-template-summary", "--stack-name", s.stack!).Parameters as { ParameterKey: string }[];
    expect(accessKeyFindings(declared.map((p) => ({ ParameterKey: p.ParameterKey })))).toEqual([]);
    // The one-time token is NoEcho: CloudFormation shows it masked.
    expect(params.find((p) => p.ParameterKey === "EnrollmentToken")!.ParameterValue).toBe("****");
    // Every IAM role the stack created, by aws iam get-role. Only two may trust something other than an AWS service:
    // the StackSet execution role (made with SweeperRegions) its stack's StackSet administration role, and the registry
    // role its stack's executor role.
    const resources = (awsJson(SANDBOX, "cloudformation", "list-stack-resources", "--stack-name", s.stack!).StackResourceSummaries as { LogicalResourceId: string; ResourceType: string; PhysicalResourceId: string }[]);
    const roleList = resources.filter((r) => r.ResourceType === "AWS::IAM::Role");
    const roles = roleList.map((r) => r.PhysicalResourceId);
    expect(roles.length).toBeGreaterThanOrEqual(5);
    const admin = roleList.find((r) => r.LogicalResourceId === "StackSetAdminRole");
    const adminArn = admin ? awsJson(SANDBOX, "iam", "get-role", "--role-name", admin.PhysicalResourceId).Role.Arn as string : undefined;
    // The registry role (with VmRegistryLogin=token) may trust the stack's own executor role, and nothing else.
    const executor = roleList.find((r) => r.LogicalResourceId === "ExecutorRole");
    const executorArn = executor ? awsJson(SANDBOX, "iam", "get-role", "--role-name", executor.PhysicalResourceId).Role.Arn as string : undefined;
    const mayTrust = (logical: string): string[] =>
      logical === "StackSetExecutionRole" && adminArn ? [adminArn] : logical === "RegistryRole" && executorArn ? [executorArn] : [];
    const findings = roleList.flatMap((r) => trustFindings(r.PhysicalResourceId, awsJson(SANDBOX, "iam", "get-role", "--role-name", r.PhysicalResourceId).Role.AssumeRolePolicyDocument, s.account!,
      mayTrust(r.LogicalResourceId)));
    console.log(`roles: ${roles.join(", ")}`);
    expect(findings).toEqual([]);
  }, 5 * MIN);

  it("a developer runs pixie-env connect, pixie-env login and pixie-env secret set, and env_up reaches ready with URLs at *.<slug>.localhost:7480", async () => {
    // The developer's one sign-in, with the code the approved sign-in showed, and the secret set through the relay.
    expect(s.logins!.map((j) => j.code), JSON.stringify(s.logins)).toEqual([0]);
    expect(s.secretSet).toBe(true);
    await bringUp(s);
    expect(s.up!.code, `${s.up!.out}\n${s.up!.err}`).toBe(0);
    const env: EnvStatus = await (await api(s)).call("env.status", { worktree: s.wt! });
    expect([env.phase, env.runtime]).toEqual(["ready", "ec2"]);
    // The spec's web routes, each at its own name under the env's slug on the gateway's port, as self-hosted.
    expect(Object.keys(env.urls)).toEqual(expect.arrayContaining(["web", "admin", "api", "rt", "files"]));
    for (const [route, u] of Object.entries(env.urls).filter(([, u]) => u.startsWith("http"))) expect(u, route).toBe(`http://${route}.${env.slug}.localhost:7480`);
    console.log(`cold up through the hosted mode: ${s.up!.seconds} s`);
  }, 120 * MIN);

  it("pixie-env account status --stack, with the sandbox account's credentials, prints the fingerprint this machine pinned for its executor", async () => {
    const pinned = (parse(readFileSync(join(s.home, "config.yaml"), "utf8")) as { executor_pins?: Record<string, string> }).executor_pins ?? {};
    expect(Object.keys(pinned)).toEqual([s.executorId]);
    const r = await cli(s, s.home, "account", "status", "--stack", s.stack!, "--region", REGION, "--aws-profile", SANDBOX);
    expect(r.code, r.err).toBe(0);
    expect(r.out.trim()).toBe(`stack ${s.stack}: executor ${s.executorId}, key ${pinned[s.executorId!]}`);
    expect(pinned[s.executorId!]).toBe(s.fingerprint);
  }, 5 * MIN);
});
