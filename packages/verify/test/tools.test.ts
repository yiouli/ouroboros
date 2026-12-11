import { describe, expect, it } from "vitest";
import { evidenceSummary, runResult, tools } from "../src/index.js";
import type { EvidenceManifest } from "../src/types.js";

const manifest = {
  schema: 1, runId: "vr_1", env: { id: "env_1", slug: "s", project: "shop", runtime: "local-compose" },
  fingerprint: { headSha: "h", treeId: "t", dirty: true }, verdict: "fail", startedAt: 1, finishedAt: 2,
  scenarios: [{ name: "cart", verdict: "fail", gate: true, dbDiff: "cart/db.json", attempts: [{ verdict: "fail", failedAssertion: "total is 0", artifacts: ["cart/trace.zip"] }] }],
} as unknown as EvidenceManifest;

describe("the verifier's tools (VER-6)", () => {
  it("names verify_run, verify_list and evidence_get, each routed as a verifier.* method", () => {
    expect(tools.map((t) => [t.name, t.method])).toEqual([["verify_run", "verifier.run"], ["verify_list", "verifier.list"], ["evidence_get", "verifier.evidence"]]);
    for (const t of tools) expect(t.inputSchema.type).toBe("object");
  });

  it("builds verify_run's and evidence_get's results from a run's manifest and result directory", () => {
    expect(runResult(manifest, "/ev/vr_1", ["s1"])).toEqual({
      runId: "vr_1", verdict: "fail", bundlePath: "/ev/vr_1", statuses: ["s1"],
      scenarios: [{ name: "cart", verdict: "fail", gate: true, attempts: 1, failedAssertion: "total is 0", artifacts: ["/ev/vr_1/cart/trace.zip"], dbDiff: "/ev/vr_1/cart/db.json" }],
    });
    expect(evidenceSummary(manifest, "/ev/vr_1")).toMatchObject({ runId: "vr_1", env: { id: "env_1" }, headSha: "h", dirty: true, scenarios: [{ name: "cart", failedAssertion: "total is 0" }] });
  });
});
