/**
 * The account commands: `account status --stack` reads the stack's key fingerprint with the owner's own AWS
 * credentials (the stand-ins here), never through the control plane.
 */
import { describe, expect, it } from "vitest";
import { adminCommand, type AdminDeps } from "../src/cli-admin.js";
import { runCli } from "../src/cli.js";

function deps() {
  const asked: string[] = [];
  const d: AdminDeps = {
    stackOutputs: async (stack, region, profile) => { asked.push(`outputs ${stack} ${region} ${profile ?? ""}`); return { ExecutorId: "ex-1a2b3c4d" }; },
    parameter: async (name, region) => { asked.push(`parameter ${name} ${region}`); return "SHA256:abc"; },
  };
  const out: string[] = [], err: string[] = [];
  const run = (...argv: string[]) => adminCommand(argv, { out: (s) => out.push(s), err: (s) => err.push(s) }, d);
  return { d, asked, out, err, run };
}

describe("the account commands", () => {
  it("account status --stack reads the key fingerprint with the owner's AWS credentials, with no control plane reachable", async () => {
    const t = deps();
    expect(await t.run("account", "status", "--stack", "pixie-executor", "--region", "us-east-2", "--aws-profile", "acme-admin")).toBe(0);
    expect(t.asked).toEqual(["outputs pixie-executor us-east-2 acme-admin", "parameter /pixie-env/ex-1a2b3c4d/relay-key us-east-2"]);
    expect(t.out).toEqual(["stack pixie-executor: executor ex-1a2b3c4d, key SHA256:abc"]);
    expect(t.out.join("\n")).not.toContain("join");
  });

  it("account status needs the stack and its region", async () => {
    const t = deps();
    expect(await t.run("account", "status")).toBe(2);
    expect(t.err.join("\n")).toContain("needs --stack NAME");
    expect(await t.run("account", "status", "--stack", "pixie-executor")).toBe(2);
    expect(t.err.join("\n")).toContain("needs --region R");
    expect(t.asked).toEqual([]);
  });

  it("has no project size: a project's environments are sized by the claims in its spec", async () => {
    const err: string[] = [];
    expect(await runCli(["project", "size", "shop", "m7i-flex.xlarge"], { out: () => {}, err: (x) => err.push(x) })).toBe(2);
    expect(err.join("\n")).toContain("usage: pixie-env");
  });

  it("knows none of the old BYOC mode's organization commands", async () => {
    for (const argv of [["account", "connect", "--region", "us-east-2"], ["account", "disconnect", "ex-1a2b3c4d"], ["project", "add", "shop", "--repo", "r"]]) {
      const t = deps();
      expect(await t.run(...argv), argv.join(" ")).toBe(2);
      expect(t.err.join("\n")).toContain("unknown command");
      }
  });

  it("has no profile push or pull, nor org create or members: pixie-env answers with its usage", async () => {
    for (const argv of [["profile", "push", "dir", "--stack", "s", "--region", "us-east-2"], ["profile", "pull", "dir"], ["org", "create", "acme"], ["members"]]) {
      const err: string[] = [];
      expect(await runCli(argv, { out: () => {}, err: (s) => err.push(s) }), argv.join(" ")).toBe(2);
      expect(err.join("\n"), argv.join(" ")).toContain("usage: pixie-env");
    }
  });
});
