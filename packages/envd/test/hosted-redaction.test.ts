/**
 * Design §14.5, rule 5: on an executor that serves several organizations, what leaves through the relay and the
 * audit is redacted with the project's values, looked up under the key they are stored by (`<organization>.<project>`).
 * A lookup by the plain project name finds none and redacts nothing.
 */
import { describe, expect, it } from "vitest";
import { secretsKey } from "../src/agent/tenants.js";
import { ExecutorAudit } from "../src/relay/audit.js";
import { redactedLive } from "../src/relay/serve.js";
import type { StreamContext } from "../src/relay/session.js";
import type { RpcTarget } from "../src/protocol/live.js";
import { FakeLogs } from "./aws-fakes.js";

const VALUE = "acme-stripe-value-93f1";
/** What the executor holds, by the key it stores each project's values under. */
const stored: Record<string, string[]> = { "acme.shop": [VALUE] };
const known = (org: string | undefined) => async (project: string) => stored[secretsKey(org, project)] ?? [];
const target = { project: "shop" } as RpcTarget;

describe("hosted redaction finds the project's values by the key they are stored under (design §14.5)", () => {
  it("names a tenant's project by its organization, and leaves a named key or a single-tenant project as it is", () => {
    expect(secretsKey("acme", "shop")).toBe("acme.shop");
    expect(secretsKey("acme", "acme.shop")).toBe("acme.shop");
    expect(secretsKey(undefined, "shop")).toBe("shop");
  });

  it("redacts relayed exec output and log lines of a tenant's project", async () => {
    const live = redactedLive({
      exec: async () => ({ code: 0, stdout: `STRIPE_KEY=${VALUE}\n`, stderr: `warn ${VALUE}`, truncated: false }),
      logs: async function* () { yield { at: 1, service: "api", stream: "stdout", line: `booting with ${VALUE}` } as never; },
    }, known("acme"));
    const out = await live.exec("env_1", target, { service: "api", argv: ["cat", "/run/secrets/STRIPE_KEY"] });
    expect(out.stdout + out.stderr).not.toContain(VALUE);
    expect(out.stdout).toContain("[REDACTED]");
    const lines: string[] = [];
    for await (const l of live.logs("env_1", target, { service: "api" } as never)) lines.push(l.line);
    expect(lines.join("\n")).not.toContain(VALUE);
  });

  it("redacts the audit of a tenant's call", async () => {
    const logs = new FakeLogs();
    const ctx = {
      verb: "exec", env: "env_1", project: "shop", args: { req: { argv: ["echo", VALUE] } }, machine: "SHA256:m",
      actor: { sub: "sub-alice", exp: 0, kind: "member" }, grant: { org: "acme", sub: "sub-alice", project: "shop", verbs: ["exec"], exp: 0 },
    } as unknown as StreamContext;
    const audit = new ExecutorAudit({ sink: logs, now: () => 1, flushMs: 60_000, known: (c) => known(c.grant.org)(c.project) });
    await audit.record(ctx);
    await audit.flush();
    expect(logs.events[0]!.message).not.toContain(VALUE);
  });
});
