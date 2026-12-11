import { describe, expect, it } from "vitest";
import { harness, WT } from "./fakes.js";
import { I4_PROTOCOL } from "../src/protocol/jobs.js";

describe("the controller's hosted seams (design §5.4)", () => {
  it("offers a job only to an executor the hosted control plane says serves it (CLD-7)", async () => {
    const asked: string[] = [];
    const h = harness({ hosted: { offers: async (job, agentId) => (asked.push(`${job.kind}:${agentId}`), agentId === "ex-right") } });
    await h.local.up("user:alice", { worktree: WT });
    expect(await h.controller.claim("ex-wrong", { runtimes: ["local-compose"], maxParallel: 4, protocol: I4_PROTOCOL }, 0)).toBeNull();
    expect(asked).toEqual(["provision:ex-wrong"]);
    expect(await h.controller.claim("ex-right", { runtimes: ["local-compose"], maxParallel: 4, protocol: I4_PROTOCOL }, 0)).toMatchObject({ kind: "provision" });
  });

  it("answers checkIn in process as a no-op, and refuses the hosted admin calls self-hosted", async () => {
    const h = harness();
    await expect(h.control.checkIn(1)).resolves.toBeUndefined();
    await expect(h.control.admin({ op: "machineRegister", relayKey: "k" })).rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/hosted control plane only/) });
  });
});
