/**
 * classify (design §5.7): outcomes and reasons from exit codes, cgroup memory.events and log tails.
 * The fixtures under fixtures/build-outcomes/ are buildx --progress=plain output recorded from real
 * builds on Docker 29 with BuildKit 0.26: a failing RUN step, a missing base image, a Dockerfile parse
 * error, an unreachable Docker daemon, and a push to a registry that isn't listening, the last also
 * from GitHub's runner, whose Docker uses the containerd image store.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { classify, type Finished } from "../src/agent/build/classify.js";

const rec = (name: string) => readFileSync(join(import.meta.dirname, "fixtures/build-outcomes", `${name}.log`), "utf8").split("\n");
const f = (o: Partial<Finished>): Finished => ({ status: "ok", exitCode: 1, logTail: [], ...o });

describe("classify, from recorded builds", () => {
  it("a RUN step exiting 3: failed/step_failed with the step and its exit code", () => {
    expect(classify(f({ logTail: rec("step") }))).toEqual({
      outcome: "failed", reason: "step_failed", exitCode: 3, failedStep: "[3/3] RUN echo bad >&2 && exit 3",
      detail: expect.stringMatching(/did not complete successfully: exit code: 3/),
    });
  });
  it("a base image that can't be pulled: infrastructure/base_pull_failed", () => {
    expect(classify(f({ logTail: rec("pull") }))).toMatchObject({ outcome: "infrastructure", reason: "base_pull_failed", detail: expect.stringMatching(/failed to resolve source metadata/) });
  });
  it("a Dockerfile parse error is the caller's step, not the machine's: failed/step_failed", () => {
    expect(classify(f({ logTail: rec("syntax") }))).toMatchObject({ outcome: "failed", reason: "step_failed", exitCode: 1, detail: expect.stringMatching(/unknown instruction: RUNX/) });
  });
  it("a push the registry refused or never answered: infrastructure/push_failed, not the caller's step", () => {
    expect(classify(f({ logTail: rec("push") }))).toMatchObject({ outcome: "infrastructure", reason: "push_failed", detail: expect.stringMatching(/failed to push localhost:1\/rbb\/pushfail:1: .*connection refused/) });
  });
  it("…and the same push through Docker's containerd image store, where the failing step is the push itself", () => {
    expect(classify(f({ logTail: rec("push-containerd") }))).toMatchObject({ outcome: "infrastructure", reason: "push_failed", detail: expect.stringMatching(/connection refused/) });
  });
  it("an unreachable Docker daemon: infrastructure/daemon_unavailable", () => {
    expect(classify(f({ logTail: rec("daemon") }))).toMatchObject({ outcome: "infrastructure", reason: "daemon_unavailable" });
  });
});

describe("classify, by rule", () => {
  it.each<[string, Partial<Finished>, object]>([
    ["exit 0: built", { exitCode: 0 }, { outcome: "built", reason: "built" }],
    ["137 with oom_kill > 0: oom_killed", { exitCode: 137, oomKill: 1 }, { outcome: "failed", reason: "oom_killed", exitCode: 137 }],
    ["137 with oom_kill 0 is not an OOM", { exitCode: 137, oomKill: 0 }, { outcome: "failed", reason: "step_failed", exitCode: 137 }],
    ["137 with no memory.events read is not an OOM", { exitCode: 137 }, { outcome: "failed", reason: "step_failed", exitCode: 137 }],
    ["an OOM kill counted, but a step failing with an exit code of its own, is not an OOM", { exitCode: 1, oomKill: 2, logTail: ["#6 [2/2] RUN make", "#6 ERROR: process \"/bin/sh -c make\" did not complete successfully: exit code: 1"] },
      { outcome: "failed", reason: "step_failed", exitCode: 1 }],
    ["the runner's deadline", { status: "deadline", exitCode: 124 }, { outcome: "failed", reason: "deadline" }],
    ["a cancel envd asked for", { status: "cancelled", exitCode: 143, cancelRequested: true }, { outcome: "cancelled", reason: "caller" }],
    ["a context that couldn't be materialized", { status: "context", logTail: ["error: object abc missing"] }, { outcome: "infrastructure", reason: "context_unavailable", detail: "error: object abc missing" }],
    ["a service that wouldn't start", { status: "service" }, { outcome: "infrastructure", reason: "service_unavailable" }],
    ["a failed push", { status: "push" }, { outcome: "infrastructure", reason: "push_failed" }],
    ["a full disk", { logTail: ["ERROR: failed to solve: write /var/lib/docker/tmp/x: no space left on device"] }, { outcome: "infrastructure", reason: "disk_full" }],
    ["Docker Hub's rate limit", { logTail: ["ERROR: failed to solve: alpine:3: toomanyrequests: You have reached your pull rate limit"] }, { outcome: "infrastructure", reason: "base_pull_failed" }],
    // On the builder VM, buildx exits 1 and reports the step's 137; the slice's memory.events counts the kill.
    ["a RUN step the build's slice OOM-killed, as buildx reports it", { exitCode: 1, oomKill: 1, logTail: ["#6 [2/2] RUN head -c 3000m /dev/zero | tail", "#6 ERROR: process \"/bin/sh -c head -c 3000m /dev/zero | tail\" did not complete successfully: exit code: 137"] },
      { outcome: "failed", reason: "oom_killed", exitCode: 137, failedStep: "[2/2] RUN head -c 3000m /dev/zero | tail" }],
    // Recorded on the builder VM: the kernel killed the step's tail in the slot, and BuildKit reported it as ENOMEM.
    ["a step BuildKit reports as unable to allocate memory, after the slot counted a kill", { exitCode: 102, oomKill: 1, logTail: [
      "#5 [2/2] RUN head -c 3000m /dev/zero | tail", "#5 5.220 Killed",
      "#5 ERROR: process \"/bin/sh -c head -c 3000m /dev/zero | tail\" did not complete successfully: cannot allocate memory",
      "ERROR: failed to build: failed to solve: ResourceExhausted: process \"/bin/sh -c head -c 3000m /dev/zero | tail\" did not complete successfully: cannot allocate memory"] },
      { outcome: "failed", reason: "oom_killed", exitCode: 137, failedStep: "[2/2] RUN head -c 3000m /dev/zero | tail" }],
    ["buildx dying with no word after the slot counted a kill", { exitCode: 255, oomKill: 2, logTail: ["#5 [2/2] RUN head -c 3000m /dev/zero | tail"] },
      { outcome: "failed", reason: "oom_killed", exitCode: 137, failedStep: "[2/2] RUN head -c 3000m /dev/zero | tail" }],
    ["…and the same step's 137 with no OOM kill counted is the step's own", { exitCode: 1, oomKill: 0, logTail: ["#6 [2/2] RUN kill -9 $$", "#6 ERROR: process \"/bin/sh -c kill -9 $$\" did not complete successfully: exit code: 137"] },
      { outcome: "failed", reason: "step_failed", exitCode: 137 }],
    ["stopped by the builder's memory floor", { status: "memory_floor", exitCode: 143 }, { outcome: "infrastructure", reason: "memory_floor" }],
    // systemd may stop the unit when the kernel OOM-kills a step under its slice; the runner then reports a stop envd never asked for.
    ["a stop envd didn't ask for, after the slice counted an OOM kill", { status: "cancelled", exitCode: 130, oomKill: 1, logTail: ["#5 [2/2] RUN head -c 3000m /dev/zero | tail", "pixie: cancelled"] },
      { outcome: "failed", reason: "oom_killed", exitCode: 137, failedStep: "[2/2] RUN head -c 3000m /dev/zero | tail" }],
    ["…while a stop envd asked for stays the caller's", { status: "cancelled", exitCode: 130, oomKill: 1, cancelRequested: true }, { outcome: "cancelled", reason: "caller" }],
    ["…and one with no OOM kill counted is the builder's own stop, never the caller's", { status: "cancelled", exitCode: 130, oomKill: 0 },
      { outcome: "infrastructure", reason: "host_lost", detail: expect.stringMatching(/stopped without a cancel from envd/) }],
  ])("%s", (_n, o, want) => expect(classify(f(o))).toMatchObject(want));
});

describe("a build's detail", () => {
  it("is never the runner's own progress lines", () => {
    const c = classify(f({ exitCode: 255, logTail: ["pixie: context sent 72 bytes to the builder", "pixie: docker buildx build, deadline 900s", "#5 [2/2] RUN make"] }));
    expect(c).toMatchObject({ outcome: "failed", reason: "step_failed", exitCode: 255 });
    expect(c).not.toHaveProperty("detail");
  });
});

describe("Docker Hub's rate limit (BLD-19)", () => {
  it("is base_pull_failed whose detail names toomanyrequests, so a caller can tell it from a missing image", () => {
    const tail = [
      "#2 [internal] load metadata for docker.io/library/alpine:3.20",
      "#2 ERROR: failed to authorize: failed to fetch anonymous token: unexpected status from GET request to https://auth.docker.io/token?scope=repository%3Alibrary%2Falpine%3Apull&service=registry.docker.io: 429 Too Many Requests",
      "#2 toomanyrequests: You have reached your unauthenticated pull rate limit. https://www.docker.com/increase-rate-limit",
      "ERROR: failed to solve: alpine:3.20: failed to resolve source metadata for docker.io/library/alpine:3.20: failed to authorize: 429 Too Many Requests",
    ];
    const c = classify(f({ logTail: tail }));
    expect(c).toMatchObject({ outcome: "infrastructure", reason: "base_pull_failed" });
    expect(c.detail).toMatch(/toomanyrequests: You have reached your unauthenticated pull rate limit/);
    // A missing image is base_pull_failed too, and names no rate limit.
    expect(classify(f({ logTail: rec("pull") })).detail).not.toMatch(/toomanyrequests/);
  });
});
