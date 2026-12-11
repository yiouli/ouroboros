import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { UP_WAIT_MAX_S } from "../src/protocol/ipc.js";
import { LARGE, OWN_SERVICES, PKG, plantMarkers } from "./acceptance/harness.js";

const RUNNER = fileURLToPath(new URL("./acceptance/run.mjs", import.meta.url));
const dry = (...args: string[]) => spawnSync(process.execPath, [RUNNER, ...args], { env: { ...process.env, PIXIE_ACCEPTANCE_DRY_RUN: "1" }, encoding: "utf8" });

describe("the acceptance harness (design §15 inputs)", () => {
  it("runs check-<n>.test.ts for --check n, a range and a list, as pnpm passes them after --", () => {
    expect(dry("--", "--check", "19").stdout.trim().split("\n")).toEqual(["test/acceptance/check-19.test.ts"]);
    expect(dry("--check", "19-20").stdout.trim().split("\n")).toEqual(["test/acceptance/check-19.test.ts", "test/acceptance/check-20.test.ts"]);
    expect(dry("--check", "8,11-12").stdout.trim().split("\n")).toEqual(["# --config test/acceptance/vitest.hosted.config.ts", ...["8", "11", "12"].map((n) => `test/acceptance/check-${n}.test.ts`)]);
  });

  it("is what pnpm --filter @pixie/envd test:acceptance -- --check runs", () => {
    const r = spawnSync("pnpm", ["--silent", "--filter", "@pixie/envd", "test:acceptance", "--", "--check", "19,20"], { cwd: join(PKG, "../.."), env: { ...process.env, PIXIE_ACCEPTANCE_DRY_RUN: "1" }, encoding: "utf8" });
    expect([r.status, r.stdout.trim().split("\n")], r.stderr).toEqual([0, ["test/acceptance/check-19.test.ts", "test/acceptance/check-20.test.ts"]]);
    // pnpm's own start over the workspace takes 2 to 3 s on an idle machine (the script under it, 0.2 s), so 5 s is too
    // little while the whole suite runs; a pnpm that hangs still fails here.
  }, 30_000);

  it("refuses a missing or malformed --check, and a check that has no file, with exit 64", () => {
    expect([dry().status, dry("--check", "one").status]).toEqual([64, 64]);
    const missing = dry("--check", "1-99");
    expect([missing.status, missing.stderr]).toEqual([64, expect.stringContaining("check-99.test.ts")]);
  });

  it("plants one marker in a source comment, a spec label, every own service's start line and the secret", () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "large-")));
    const state = realpathSync(mkdtempSync(join(tmpdir(), "state-")));
    cpSync(LARGE, repo, { recursive: true });
    const { marker, secretFile } = plantMarkers(repo, state);
    expect(marker).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(readFileSync(join(repo, "services/api/src/version.ts"), "utf8")).toContain(`// acceptance marker ${marker}`);
    const spec = parse(readFileSync(join(repo, "compose.env.yaml"), "utf8"));
    expect(spec.services.api.labels["test.acceptance.marker"]).toBe(marker);
    for (const s of OWN_SERVICES) expect(spec.services[s].environment.START_NOTE, s).toBe(marker);
    // The planted spec still carries everything it had, such as the env's own URLs.
    expect(spec.services.api.environment.WEB_URL).toBe("${ENV_URL_web}");
    expect([readFileSync(secretFile, "utf8"), statSync(secretFile).mode & 0o777]).toEqual([marker, 0o600]);
    // Each own service logs its start line through the stack's started(), which carries START_NOTE.
    const entry: Record<string, string> = {
      web: "apps/web/server.ts", admin: "apps/admin/server.ts", api: "services/api/src/server.ts", realtime: "services/realtime/server.ts",
      worker: "services/api/src/worker.ts", scheduler: "services/api/src/scheduler.ts", ingest: "services/ingest/ingest.ts",
    };
    for (const [svc, file] of Object.entries(entry)) expect(readFileSync(join(LARGE, file), "utf8"), svc).toMatch(new RegExp(`started\\("${svc}"`));
    const line = spawnSync(process.execPath, ["--input-type=module", "-e", `import { started } from ${JSON.stringify(join(LARGE, "packages/shared/src/log.ts"))}; started("api", 'version="v1"');`],
      { env: { ...process.env, START_NOTE: marker }, encoding: "utf8" });
    expect(line.stdout.trim()).toBe(`api started version="v1" note=${marker}`);
    const migrate = spawnSync("sh", ["-c", readFileSync(join(LARGE, "services/api/migrate.sh"), "utf8").split("\n").filter((l) => l.startsWith("echo")).join("\n")],
      { env: { ...process.env, START_NOTE: marker }, encoding: "utf8" });
    expect(migrate.stdout).toContain(`note=${marker}`);
    expect([...Object.keys(entry), "migrate"].sort()).toEqual([...OWN_SERVICES].sort());
    // Two plantings never share a marker.
    writeFileSync(join(repo, "compose.env.yaml"), readFileSync(join(LARGE, "compose.env.yaml")));
    expect(plantMarkers(repo, state).marker).not.toBe(marker);
  });
});

describe("the live suites' env_up waits (ACC-7)", () => {
  it("never ask env.up to wait past UP_WAIT_MAX_S, which the API refuses: they wait out the rest with env.wait", () => {
    const dirs = ["e2e", "acceptance"].map((d) => fileURLToPath(new URL(`./${d}/`, import.meta.url)));
    const over = dirs.flatMap((dir) => readdirSync(dir).filter((f) => f.endsWith(".ts")).flatMap((f) =>
      [...readFileSync(join(dir, f), "utf8").matchAll(/"env\.up",\s*\{[^}]*?waitSeconds:\s*(\d+)/g)]
        .filter((m) => Number(m[1]) > UP_WAIT_MAX_S).map((m) => `${f}: waitSeconds ${m[1]}`)));
    expect(over).toEqual([]);
  });
});
