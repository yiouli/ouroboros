/**
 * ACX-6: the executor writes its own audit of I5 calls to the stack's CloudWatch Logs group: who acted, from which
 * machine, the verb, the environment and the call, with arguments redacted and content dropped.
 */
import { describe, expect, it } from "vitest";
import { auditRecord, ExecutorAudit } from "../src/relay/audit.js";
import type { StreamContext } from "../src/relay/session.js";
import { FakeLogs } from "./aws-fakes.js";

const ctx = (verb: StreamContext["verb"], args: unknown): StreamContext => ({
  verb, env: "env_1", project: "shop", args, machine: "SHA256:machinekey", actor: { sub: "sub-alice", exp: 0, kind: "member" },
  grant: { sub: "sub-alice", rk: "SHA256:machinekey", project: "shop", env: "env_1", verbs: [verb], exp: 0 } as never,
});

describe("ACX-6: the executor's audit of I5 calls", () => {
  it("names the member, the machine, the verb, the env and the call, and redacts the arguments", () => {
    const r = auditRecord(ctx("exec", { req: { service: "api", argv: ["sh", "-c", "curl -H 'Authorization: Bearer abcdefghijklmnop' https://x"], env: { API_TOKEN: "t0ps3cr3t" } } }), 1000, ["hunter22"]);
    expect(r).toMatchObject({ at: 1000, actor: "sub-alice", actorKind: "member", machine: "SHA256:machinekey", verb: "exec", env: "env_1", project: "shop" });
    const args = JSON.stringify(r.args);
    expect(args).toContain("api");
    expect(args).not.toContain("abcdefghijklmnop");
    expect(args).not.toContain("t0ps3cr3t");
  });

  it("drops content: a build request's files, a push's pack; keeps which call it was", () => {
    const r = auditRecord(ctx("source", { op: "pushBuildRequest", hash: "ab".repeat(32), request: { files: { "a.txt": "MARKER" } } }), 1, []);
    expect(r.call).toBe("pushBuildRequest");
    expect(JSON.stringify(r)).not.toContain("MARKER");
    expect(r.args).toEqual({ op: "pushBuildRequest", hash: "ab".repeat(32) });
  });

  it("redacts the project's own secret values wherever they appear", () => {
    const r = auditRecord(ctx("exec", { req: { argv: ["echo", "the value is hunter22"] } }), 1, ["hunter22"]);
    expect(JSON.stringify(r)).not.toContain("hunter22");
  });

  it("batches records to the log group and flushes on stop", async () => {
    const logs = new FakeLogs();
    let t = 5;
    const a = new ExecutorAudit({ sink: logs, now: () => t++, flushMs: 60_000, known: async () => ["s3cr3tvalue"] });
    await a.record(ctx("logs", { since: 0, follow: false }));
    await a.record(ctx("exec", { req: { argv: ["echo", "s3cr3tvalue"] } }));
    expect(logs.events).toHaveLength(0);
    await a.flush();
    expect(logs.events.map((e) => JSON.parse(e.message).verb)).toEqual(["logs", "exec"]);
    expect(logs.events.map((e) => e.timestamp)).toEqual([5, 6]);
    expect(logs.events[1]!.message).not.toContain("s3cr3tvalue");
  });
});
