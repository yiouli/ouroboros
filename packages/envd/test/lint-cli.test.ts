import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";

const SPEC = (extra = "") => `x-env:
  version: 1
  project: shop
  expose:
    web: { service: web, port: 3000 }
services:
  web:
    image: nginx${extra}
`;

function repo(spec: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pixie-lint-")));
  writeFileSync(join(dir, "compose.env.yaml"), spec);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  return dir;
}

const cwd = process.cwd();
const home = process.env.PIXIE_ENV_HOME;
afterEach(() => {
  process.chdir(cwd);
  if (home === undefined) delete process.env.PIXIE_ENV_HOME;
  else process.env.PIXIE_ENV_HOME = home;
});

async function lint(dir: string, ...args: string[]) {
  return lintWith(undefined, dir, ...args);
}

/** Lint with an operator config.yaml in the (daemon-less) state dir. */
async function lintWith(config: string | undefined, dir: string, ...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  process.chdir(dir);
  // No daemon: point the state dir at an empty directory, so a socket can't be found.
  process.env.PIXIE_ENV_HOME = mkdtempSync(join(tmpdir(), "pixie-lint-home-"));
  if (config !== undefined) writeFileSync(join(process.env.PIXIE_ENV_HOME, "config.yaml"), config);
  const code = await runCli(["lint", ...args], { out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("pixie-env lint (design §5.3, §11.2)", () => {
  it("checks this worktree's spec without a daemon, and passes a clean one", async () => {
    const r = await lint(repo(SPEC()));
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/compose\.env\.yaml: 0 errors, 0 warnings$/m);
    // What a hosted service sizes the env's VM by: nginx's image and the need it makes.
    expect(r.out).toMatch(/^image   web: about 190 MB \(pulled\)\nneed    2\.1 GB memory, 6\.3 GB disk$/m);
    expect(r.out).toMatch(/^claim   runner: none$/m);
  });

  it("prints the VMs the spec claims, which a hosted service sizes the env and its builds by", async () => {
    const spec = SPEC().replace("    image: nginx", "    build: { context: . }").replace("  project: shop\n", "  project: shop\n  runtime: { resources: { cpus: 2, memory_gb: 6, disk_gb: 30 } }\n  build:\n    web: { paths: [], resources: { memory_gb: 4, disk_gb: 25 } }\n");
    const r = await lint(repo(spec));
    expect(r.out).toMatch(/^claim   runner: 2 vCPUs, 6 GB memory, 30 GB disk\nclaim   build web: 4 GB memory, 25 GB disk$/m);
  });

  it("prints each finding with its path and rule, and exits 1 on an error", async () => {
    const r = await lint(repo(SPEC("\n    privileged: true")));
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^error\s+services\.web\.privileged: .*\[policy\.privileged\]$/m);
    expect(r.out).toMatch(/1 errors?, \d+ warnings$/m);
  });

  it("checks the operator profile's spec when the project names one, as env_up would use it (design §7.1)", async () => {
    const dir = repo(SPEC());
    const external = join(realpathSync(mkdtempSync(join(tmpdir(), "pixie-lint-profile-"))), "shop.env.yaml");
    writeFileSync(external, SPEC("\n    privileged: true"));
    const r = await lintWith(`projects:\n  shop:\n    repo: ${dir}\n    spec: ${external}\n`, dir);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^error\s+services\.web\.privileged: .*\[policy\.privileged\]$/m);
    expect(r.out).toContain(`${external}: 1 error`);
    // Found by --project too, and by the project the repo's own spec names when no repo is configured.
    expect((await lintWith(`projects:\n  shop:\n    spec: ${external}\n`, dir, "--project", "shop")).out).toContain(external);
    expect((await lintWith(`projects:\n  shop:\n    spec: ${external}\n`, dir)).out).toContain(external);
  });

  it("passes a feature the operator profile allows for the project, and names projects.<p>.allow when it doesn't", async () => {
    const dir = repo(SPEC("\n    privileged: true"));
    const refused = await lintWith(`projects:\n  shop:\n    repo: ${dir}\n`, dir);
    expect(refused.code).toBe(1);
    expect(refused.out).toMatch(/^error\s+services\.web\.privileged: .*projects\.shop\.allow: \[privileged\] \[policy\.privileged\]$/m);
    const allowed = await lintWith(`projects:\n  shop:\n    repo: ${dir}\n    allow: [privileged]\n`, dir);
    expect([allowed.code, allowed.out], allowed.err).toEqual([0, expect.stringMatching(/0 errors, 0 warnings$/m)]);
  });

  it("exits 1 with the reason when the worktree has no spec", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "pixie-lint-")));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    const r = await lint(dir);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/no environment spec found/);
  });
});
