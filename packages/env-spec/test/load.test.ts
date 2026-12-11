import { describe, expect, it } from "vitest";
import { loadSpec, SpecError } from "../src/index.js";
import { fixtureFiles, memFs, ROOT } from "./helpers.js";

const minimal = (project = "p") => `x-env: { version: 1, project: ${project} }\nservices: { a: { image: x } }\n`;

describe("loadSpec: where the spec comes from", () => {
  it("prefers the operator's external spec over the repo's", async () => {
    const fs = memFs({ "/ops/p.yaml": minimal("ops"), [`${ROOT}/compose.env.yaml`]: minimal("repo") });
    const s = await loadSpec({ repoRoot: ROOT, externalSpec: "/ops/p.yaml" }, fs);
    expect([s.xenv.project, s.external, s.specPath]).toEqual(["ops", true, "/ops/p.yaml"]);
  });

  it("uses compose.env.yaml before an x-env key in compose.yaml", async () => {
    const fs = memFs({ [`${ROOT}/compose.env.yaml`]: minimal("envfile"), [`${ROOT}/compose.yaml`]: minimal("compose") });
    expect((await loadSpec({ repoRoot: ROOT }, fs)).xenv.project).toBe("envfile");
  });

  it("falls back to the first repo compose file that carries x-env", async () => {
    const fs = memFs({ [`${ROOT}/compose.yaml`]: "services: { a: { image: x } }\n", [`${ROOT}/docker-compose.yml`]: minimal("legacy") });
    const s = await loadSpec({ repoRoot: ROOT }, fs);
    expect([s.xenv.project, s.specPath]).toEqual(["legacy", `${ROOT}/docker-compose.yml`]);
  });

  it("throws SpecError naming the repo when there is no spec", async () => {
    const fs = memFs({ [`${ROOT}/compose.yaml`]: "services: {}\n" });
    await expect(loadSpec({ repoRoot: ROOT }, fs)).rejects.toThrow(SpecError);
  });

  it("throws when compose.env.yaml has no x-env", async () => {
    const fs = memFs({ [`${ROOT}/compose.env.yaml`]: "services: {}\n" });
    await expect(loadSpec({ repoRoot: ROOT }, fs)).rejects.toThrow(/missing x-env/);
  });

  it("names the file and the field path in a SpecError", async () => {
    const noXenv = memFs({ [`${ROOT}/compose.env.yaml`]: "services: { a: { image: x } }\n" });
    const e1 = await loadSpec({ repoRoot: ROOT }, noXenv).catch((e: unknown) => e);
    expect(e1).toBeInstanceOf(SpecError);
    expect([(e1 as SpecError).file, (e1 as SpecError).path]).toEqual([`${ROOT}/compose.env.yaml`, "x-env"]);
    expect((e1 as SpecError).message).toBe(`${ROOT}/compose.env.yaml (x-env): missing x-env block`);
    const bad = memFs({ "/ops/p.yaml": "x-env: [" });
    const e2 = await loadSpec({ repoRoot: ROOT, externalSpec: "/ops/p.yaml" }, bad).catch((e: unknown) => e);
    expect((e2 as SpecError).file).toBe("/ops/p.yaml");
  });

  it("throws SpecError on invalid YAML", async () => {
    const fs = memFs({ [`${ROOT}/compose.env.yaml`]: "x-env: [unclosed\n" });
    await expect(loadSpec({ repoRoot: ROOT }, fs)).rejects.toThrow(/invalid YAML/);
  });
});

describe("loadSpec: layering", () => {
  it("merges included services under the spec file's overrides", async () => {
    const s = await loadSpec({ repoRoot: ROOT }, memFs(fixtureFiles("generic")));
    expect(s.includeFiles).toEqual(["compose.yaml"]);
    expect(s.services.api!.def.environment).toMatchObject({
      DATABASE_URL: "postgres://app:app@postgres:5432/app",
      TRUSTED_ORIGINS: "${ENV_URL_web}",
    });
    expect(s.services.web!.def.build).toMatchObject({ context: "apps/web", args: { NODE_ENV: "production", NEXT_PUBLIC_API_URL: "${ENV_URL_api}" } });
    expect(s.hasDotEnv).toBe(true);
  });

  it("stages the spec file without include, keeping compose tags", async () => {
    const text = "include: [compose.yaml]\nx-env: { version: 1, project: p }\nservices:\n  a:\n    ports: !reset []\n";
    const fs = memFs({ [`${ROOT}/compose.env.yaml`]: text, [`${ROOT}/compose.yaml`]: "services: { a: { image: x } }\n" });
    const s = await loadSpec({ repoRoot: ROOT }, fs);
    expect(s.specCompose).not.toMatch(/include/);
    expect(s.specCompose).toMatch(/ports: !reset \[\]/);
  });

  it("resolves an external spec's relative includes against the repo root", async () => {
    const fs = memFs({ "/ops/p.yaml": `include: [compose.yaml]\n${minimal()}`, [`${ROOT}/compose.yaml`]: "services: { b: { image: y } }\n" });
    const s = await loadSpec({ repoRoot: ROOT, externalSpec: "/ops/p.yaml" }, fs);
    expect(Object.keys(s.services).sort()).toEqual(["a", "b"]);
  });

  it("reports includes that are missing or outside the repo", async () => {
    const fs = memFs({ [`${ROOT}/compose.env.yaml`]: `include: [nope.yaml, ../other/compose.yaml]\n${minimal()}` });
    const s = await loadSpec({ repoRoot: ROOT }, fs);
    expect(s.findings.map((f) => f.rule)).toEqual(["spec.include_missing", "spec.include_outside_repo"]);
  });

  it("changes contentDigest when any layered file changes", async () => {
    const files = fixtureFiles("generic");
    const a = await loadSpec({ repoRoot: ROOT }, memFs(files));
    const b = await loadSpec({ repoRoot: ROOT }, memFs({ ...files, [`${ROOT}/compose.yaml`]: files[`${ROOT}/compose.yaml`] + "# edit\n" }));
    expect(a.contentDigest).not.toBe(b.contentDigest);
  });
});
