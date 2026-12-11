/**
 * An organization's builds in parallel (GH-983): each runs on a builder VM of its own, so the image service admits
 * up to the limit its build job carries (the plan's parallel_builds), else the region's max_parallel_builds, and
 * holds the rest until one ends. Each organization has its own image service and store, so one's builds never
 * hold another's.
 */
import { describe, expect, it } from "vitest";
import { ImageService } from "../src/control/images.js";
import { SqliteStore, sqliteStore } from "../src/control/store-sqlite.js";
import type { JobRow } from "../src/control/store.js";
import type { JobPayloads } from "../src/protocol/jobs.js";

const REGION = "us-east-2";
const noRpc = async () => { throw new Error("unused"); };

function service(o: { regionLimit?: number } = {}) {
  const store = sqliteStore(new SqliteStore(":memory:"));
  let now = 1_000_000;
  const images = new ImageService({
    store, clock: { now: () => now } as never,
    rpc: { buildContent: noRpc, buildLog: noRpc, imageCheck: noRpc, builderStatus: noRpc, builderServiceStop: noRpc, builderStop: noRpc } as never,
    config: { registry: "123456789012.dkr.ecr.us-east-2.amazonaws.com", prefixes: ["pixie/"], maxParallelBuilds: 2, projects: () => [], machineId: "org",
      builders: { [REGION]: { maxParallelBuilds: o.regionLimit ?? 2, instanceType: "m7i-flex.xlarge" } } },
  });
  let n = 0;
  /** A queued build with 8 GB of memory, as the job that carries it, with the plan's limit when given. */
  const queue = async (parallel?: number): Promise<JobRow> => {
    const id = `bld_${++n}`;
    await store.insertOrJoinBuild({ id, key: id, request_hash: id, project: "shop", principal: "p", builder_region: REGION, repo: "pixie/shop", tag: id,
      deadline_s: 600, memory_gb: 8, request: null, queued_at: now, waiters: [] } as never);
    const payload = { buildId: id, region: REGION, ...(parallel ? { builderParams: { parallel_builds: parallel } } : {}) } as Partial<JobPayloads["image_build"]>;
    return { id: `job_${id}`, subject_kind: "image", subject_id: id, payload } as JobRow;
  };
  return { images, store, queue, tick: () => (now += 1000) };
}

describe("an organization's parallel builds (GH-983)", () => {
  it("admits three 8 GB builds at once with the plan's limit of 3, each on its own VM, and holds the fourth until one ends", async () => {
    const { images, store, queue } = service();
    const jobs = [await queue(3), await queue(3), await queue(3), await queue(3)];
    const admitted = [];
    for (const j of jobs) admitted.push(await images.admit(j));
    expect(admitted).toEqual([true, true, true, false]);
    expect(await images.waitingFor("x")).toBeUndefined();
    await store.updateBuild("bld_1", { state: "done", ended_at: 2_000_000 });
    expect(await images.admit(jobs[3]!)).toBe(true);
  });

  it("holds the third build to the region's max_parallel_builds when the job names no plan limit", async () => {
    const { images, queue } = service({ regionLimit: 2 });
    const jobs = [await queue(), await queue(), await queue()];
    const admitted = [];
    for (const j of jobs) admitted.push(await images.admit(j));
    expect(admitted).toEqual([true, true, false]);
  });

  it("never holds one organization's build for another's running builds", async () => {
    const a = service();
    const b = service();
    for (let i = 0; i < 3; i++) expect(await a.images.admit(await a.queue(3))).toBe(true);
    expect(await b.images.admit(await b.queue(1))).toBe(true);
  });
});
