/** Where a spec comes from (design §7.1, spec-reference "Where the spec comes from"), end to end through envd. */
import { loadSpec, SpecError } from "@pixie/env-spec";
import { describe, expect, it } from "vitest";
import { COMPOSE, FakeGit, harness, SPEC, WT } from "./fakes.js";

const OPS_SPEC = SPEC.replace("    api: { service: api, port: 3003 }\n", "    api: { service: api, port: 3003 }\n    admin: { service: api, port: 3004 }\n");

describe("the spec's source (design §7.1)", () => {
  it("uses the operator profile's projects.<p>.spec over the repo's, end to end", async () => {
    const h = harness({ project: { spec: "/ops/shop.env.yaml" } });
    h.git.addRepo("/ops", { "shop.env.yaml": OPS_SPEC.replace("include: [compose.yaml]", `include: [${WT}/compose.yaml]`) });
    const st0 = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    const st = await h.controller.status(st0.id);
    expect(st.phase).toBe("ready");
    expect(Object.keys(st.urls).sort()).toEqual(["admin", "api", "web"]);
  });

  it("without a profile spec, prefers compose.env.yaml, then an x-env key in the repo's compose file", async () => {
    const git = new FakeGit();
    git.addRepo("/r1", { "compose.env.yaml": "x-env: { version: 1, project: envfile }\nservices: { a: { image: x } }\n", "compose.yaml": "x-env: { version: 1, project: compose }\nservices: { a: { image: x } }\n" });
    git.addRepo("/r2", { "compose.yaml": "x-env: { version: 1, project: compose }\nservices: { a: { image: x } }\n" });
    git.addRepo("/r3", { "compose.yaml": COMPOSE });
    expect((await loadSpec({ repoRoot: "/r1" }, git.specFs)).xenv.project).toBe("envfile");
    expect((await loadSpec({ repoRoot: "/r2" }, git.specFs)).xenv.project).toBe("compose");
    await expect(loadSpec({ repoRoot: "/r3" }, git.specFs)).rejects.toThrow(/no environment spec found/);
  });

  it("names the spec's file next to each field path when env_up refuses a spec with errors", async () => {
    const h = harness({ project: { spec: "/ops/shop.env.yaml" } });
    h.git.addRepo("/ops", { "shop.env.yaml": OPS_SPEC.replace("include: [compose.yaml]", `include: [${WT}/compose.yaml]`).replace("    admin: { service: api, port: 3004 }\n", "    admin: { service: nosuch, port: 3004 }\n") });
    await expect(h.local.up("user:alice", { worktree: WT })).rejects.toThrow(/\/ops\/shop\.env\.yaml: x-env\.expose\.admin\.service: /);
  });

  it("names the file and the field path in a SpecError, and fails the env_up with it", async () => {
    const git = new FakeGit();
    git.addRepo("/r", { "compose.env.yaml": "services: { a: { image: x } }\n" });
    const err = (await loadSpec({ repoRoot: "/r" }, git.specFs).catch((e: unknown) => e)) as SpecError;
    expect(err).toBeInstanceOf(SpecError);
    expect([err.file, err.path, err.message]).toEqual(["/r/compose.env.yaml", "x-env", "/r/compose.env.yaml (x-env): missing x-env block"]);

    const h = harness();
    h.git.write(WT, "compose.env.yaml", "services: { a: { image: x } }\n");
    await expect(h.local.up("user:alice", { worktree: WT })).rejects.toThrow(`${WT}/compose.env.yaml (x-env): missing x-env block`);
  });
});
