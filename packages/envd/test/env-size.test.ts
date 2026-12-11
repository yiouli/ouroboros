import { describe, expect, it } from "vitest";
import { formatStatus } from "../src/cli.js";
import { HostedProjects } from "../src/local/hosted-projects.js";
import type { Claims } from "@pixie/env-spec";
import type { EnvStatus } from "../src/protocol/types.js";
import { FakeGit, harness, WT } from "./fakes.js";

const CLAIMS: Claims = { runner: { cpus: 2, memoryGb: 6, diskGb: 30 }, builds: { app: { memoryGb: 4, diskGb: 25 } } };

describe("a hosted env's VM (docs/hosted-envd-service/fit-size.md)", () => {
  it("is what the control plane's sizeHost picks for the env's claims when the env is made, kept on later ups and shown in its status", async () => {
    const asked: (Claims | undefined)[] = [];
    const h = harness({
      remote: true,
      hosted: { sizeHost: (claims) => (asked.push(claims), { params: { instance_type: "t3.large", root_gb: 30 }, size: { name: "t3.large", diskGb: 30, ...(claims ? { claims } : {}) } }) },
    });
    const up = await h.local.prepareUp({ worktree: WT });
    const st = await h.controller.up("user:alice", { ...up, claims: CLAIMS });
    const env = h.store.getEnv(st.id)!;
    expect(env.desired.host.params).toMatchObject({ instance_type: "t3.large", root_gb: 30, region: "us-west-2" });
    expect(env.desired.host.size).toEqual({ name: "t3.large", diskGb: 30, claims: CLAIMS });
    expect((await h.controller.status(st.id)).size).toEqual({ name: "t3.large", diskGb: 30, claims: CLAIMS });
    await h.controller.up("user:alice", { ...up, claims: { runner: { memoryGb: 30 } } });
    expect(asked).toEqual([CLAIMS]);
    expect(h.store.getEnv(st.id)!.desired.host.params.instance_type).toBe("t3.large");
  });

  it("is the project's own params when the control plane has no sizeHost", async () => {
    const h = harness({ remote: true });
    const st = await h.controller.up("user:alice", { ...(await h.local.prepareUp({ worktree: WT })), claims: CLAIMS });
    expect(h.store.getEnv(st.id)!.desired.host).toEqual({ params: { instance_type: "m7i.2xlarge", region: "us-west-2" } });
    expect((await h.controller.status(st.id)).size).toBeUndefined();
  });

  it("prints in pixie-env status with its disk and the runner claim", () => {
    const base = { slug: "feat-1a2b", phase: "ready", behind: false, servedGeneration: 1, generation: 1, runtime: "ec2", urls: {}, services: [] } as unknown as EnvStatus;
    expect(formatStatus({ ...base, size: { name: "t3.large", diskGb: 30, claims: CLAIMS } }).split("\n")[1]).toBe("  size t3.large, 30 GB disk (claimed 2 vCPUs, 6 GB memory, 30 GB disk)");
    expect(formatStatus({ ...base, size: { name: "t3.medium", diskGb: 20 } }).split("\n")[1]).toBe("  size t3.medium, 20 GB disk (no claim)");
    // A size recorded before claims names no disk.
    expect(formatStatus({ ...base, size: { name: "medium" } }).split("\n")[1]).toBe("  size medium");
  });
});

describe("pixie-env up on a hosted service", () => {
  const hosted = (specDigest: string | null) => {
    const git = new FakeGit();
    git.addRepo(WT, {
      "compose.env.yaml": "services:\n  app:\n    build: { context: . }\n  db:\n    image: postgres:16-alpine\nx-env:\n  version: 1\n  project: shop\n" +
        "  runtime: { resources: { cpus: 2, memory_gb: 6, disk_gb: 30 } }\n  build:\n    app: { paths: [src/**], resources: { memory_gb: 4, disk_gb: 25 } }\n",
      Dockerfile: "FROM node:24-bookworm-slim\nCOPY . .\n",
    });
    const keys = new Map<string, string>();
    return new HostedProjects({
      workspace: git, machineId: "m", evidenceDir: "/tmp", projects: {},
      control: { resolve: async () => ({ project: "shop" }) as never, findByKey: async () => null },
      relay: { syncPlan: async () => ({ shipIgnored: [], exclude: [], runtimes: { allowed: ["ec2"] }, specDigest }) as never, sourceKnown: async (_p, c) => c, pushSource: async () => ({ stored: true }), evidence: async () => [] },
      worktrees: { keyOf: (w: string) => keys.get(w), set: (k: string, w: string) => void keys.set(w, k), get: () => undefined } as never,
    });
  };

  it("sends the claims of the worktree's spec", async () => {
    expect((await hosted(null).prepareUp({ worktree: WT, project: "shop" })).claims).toEqual(CLAIMS);
  });

  it("sends no claims when the project's spec is the profile's, which this machine doesn't hold", async () => {
    expect((await hosted("sha256:external").prepareUp({ worktree: WT, project: "shop" })).claims).toBeUndefined();
  });
});
