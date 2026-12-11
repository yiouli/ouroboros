/** decideBuild (design §5.7): slots, memory admission, the queue timeout, an unarmed timer and unready services. */
import { describe, expect, it } from "vitest";
import { BUILDER_RESERVE_GB, decideBuild, LOCAL_BUILDER_RESERVE_GB, type BuilderView, type BuildView } from "../src/control/reconcile.js";

const NOW = 1_000_000_000;
const build = (o: Partial<BuildView> = {}): BuildView => ({ queuedAt: NOW - 5_000, memoryGb: 4, queueTimeoutSeconds: 600, services: [], ...o });
const builder = (o: Partial<BuilderView> = {}): BuilderView => ({ armed: true, memoryGb: 64, running: [], unready: [], reserveGb: BUILDER_RESERVE_GB, ...o });
const LIMITS = { maxParallelBuilds: 2 };

describe("decideBuild", () => {
  it.each<[string, Partial<BuildView>, Partial<BuilderView>, unknown]>([
    ["an idle builder starts it", {}, {}, { action: "start" }],
    ["one running of two slots: starts", {}, { running: [4] }, { action: "start" }],
    ["both slots taken: waits for a slot", {}, { running: [4, 4] }, { action: "wait", reason: expect.stringMatching(/build slot \(2 running, max_parallel_builds 2\)/) }],
    ["memory: 56 + 6 fits in 64 − 2", { memoryGb: 6 }, { running: [56] }, { action: "start" }],
    ["memory: 56 + 7 doesn't fit in 64 − 2", { memoryGb: 7 }, { running: [56] }, { action: "wait", reason: expect.stringMatching(/needs 7 GB, 6\.0 GB is free/) }],
    ["memory: a build asking for more than the builder minus 2 GB never starts", { memoryGb: 63 }, {}, { action: "wait", reason: expect.stringMatching(/needs 63 GB, 62\.0 GB/) }],
    // The plan for Free builds on a t3.large: a build asking for memory there still starts (GH-983).
    ["a build asking 4 GB starts on an 8 GB builder VM of its own", { memoryGb: 4 }, { memoryGb: 8, perBuild: true, running: [6] }, { action: "start" }],
    ["the local builder keeps 2 GB back: 4 GB fits on a 7 GB machine", { memoryGb: 4 }, { memoryGb: 7, reserveGb: LOCAL_BUILDER_RESERVE_GB }, { action: "start" }],
    ["…and 6 GB doesn't", { memoryGb: 6 }, { memoryGb: 7, reserveGb: LOCAL_BUILDER_RESERVE_GB }, { action: "wait", reason: expect.stringMatching(/needs 6 GB, 5\.0 GB is free/) }],
    ["a build naming no memoryGb waits only for a slot, even where the reserve exceeds the machine", { memoryGb: 0 }, { memoryGb: 1, reserveGb: BUILDER_RESERVE_GB, running: [0] }, { action: "start" }],
    ["an unarmed idle timer holds it", {}, { armed: false }, { action: "wait", reason: expect.stringMatching(/idle timer/) }],
    ["past queueTimeoutSeconds while waiting: builder_unavailable", { queuedAt: NOW - 601_000 }, { running: [4, 4] },
      { action: "end", reason: "builder_unavailable", detail: expect.stringMatching(/queued 601s, past queueTimeoutSeconds 600: waiting for a build slot/) }],
    ["past the timeout with an unarmed timer: builder_unavailable", { queuedAt: NOW - 601_000 }, { armed: false }, { action: "end", reason: "builder_unavailable", detail: expect.stringMatching(/idle timer/) }],
    ["past the timeout but admissible: starts", { queuedAt: NOW - 601_000 }, {}, { action: "start" }],
    ["no queueTimeoutSeconds waits as long as it takes", { queuedAt: NOW - 86_400_000, queueTimeoutSeconds: null }, { running: [4, 4] }, { action: "wait", reason: expect.any(String) }],
    ["a named service failing its ready check: service_unavailable", { services: ["proxy"] }, { unready: ["proxy"] },
      { action: "end", reason: "service_unavailable", detail: expect.stringMatching(/proxy failed its ready check/) }],
    ["another service failing doesn't matter", { services: ["proxy"] }, { unready: ["other"] }, { action: "start" }],
    // A builder VM serves one build (GH-983): the builds running take none of a new build's memory, which is its own VM's.
    ["a VM per build: 8 GB fits on a 16 GB type though an 8 GB build runs, which on a shared VM it wouldn't", { memoryGb: 8 }, { memoryGb: 16, running: [8], perBuild: true }, { action: "start" }],
    ["a VM per build still counts slots", { memoryGb: 8 }, { memoryGb: 16, running: [8, 8], perBuild: true }, { action: "wait", reason: expect.stringMatching(/build slot/) }],
    ["a VM per build: a build bigger than its VM minus the reserve still waits", { memoryGb: 15 }, { memoryGb: 16, perBuild: true }, { action: "wait", reason: expect.stringMatching(/needs 15 GB, 14\.0 GB/) }],
  ])("%s", (_name, b, bl, want) => {
    expect(decideBuild(build(b), builder(bl), NOW, LIMITS)).toEqual(want);
  });
});
