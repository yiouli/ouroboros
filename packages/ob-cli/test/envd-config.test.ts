import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { main } from "../src/index.js";
import { fakeCommandCenter } from "./helpers.js";

/** An operator config with comments and two projects, as envd's setup writes it. */
const FIXTURE = `# envd operator config
gateway:
  port: 7400 # the gateway's port
projects:
  # a project that runs only on this machine
  local-only:
    repo: /work/local-only
    runtimes:
      allowed: [local-compose]
  hello:
    repo: /home/me/.pixie-env/smoke/hello-stack
    runtimes:
      allowed:
        - local-compose # the only runtime on this machine
      default: local-compose
limits:
  max_active_envs: 4
`;

/**
 * Stand-ins for the user service manager and pixie-env. systemctl logs each call, with whether a request held the
 * command center's heavy-run queue when it ran; pixie-env's ls lists no environment.
 */
const SYSTEMCTL = `#!/bin/sh
held=no; node -e 'fetch(process.argv[1]).then((r) => r.json()).then((v) => process.exit(v.holder ? 0 : 1))' "$OB_TEST_QUEUE" && held=yes
echo "$* held=$held" >> "$(dirname "$0")/calls.log"
`;
const PIXIE_ENV = `#!/bin/sh
echo "pixie-env $*" >> "$(dirname "$0")/calls.log"
[ "$1" = ls ] && echo "no envs"
exit 0
`;

const saved = { ...process.env };
let home: string;
let userHome: string;
let bin: string;
let checkout: string;
let envd: ChildProcess | undefined;
let commandCenter: Awaited<ReturnType<typeof fakeCommandCenter>>;
const config = () => join(home, "config.yaml");
const out: string[] = [];
const io = { out: (s: string) => out.push(s), err: (s: string) => out.push(s) };

beforeEach(async () => {
  commandCenter = await fakeCommandCenter();
  Object.assign(process.env, commandCenter.env, { OB_TEST_QUEUE: `${commandCenter.url}/api/queue` });
  home = mkdtempSync(join(tmpdir(), "ob-envd-home-"));
  checkout = mkdtempSync(join(tmpdir(), "ob-envd-repo-"));
  mkdirSync(join(checkout, "relay"));
  writeFileSync(join(checkout, "relay", "compose.env.yaml"), "services: {}\n");
  writeFileSync(config(), FIXTURE);
  process.env.PIXIE_ENV_HOME = home;
  process.env.OB_STATE_HOME = mkdtempSync(join(tmpdir(), "ob-envd-state-"));
  // A scratch HOME with no user service, so no test reaches the machine's own envd.
  userHome = mkdtempSync(join(tmpdir(), "ob-envd-user-"));
  process.env.HOME = userHome;
  bin = mkdtempSync(join(tmpdir(), "ob-envd-bin-"));
  for (const [name, text] of [["systemctl", SYSTEMCTL], ["launchctl", SYSTEMCTL], ["pixie-env", PIXIE_ENV]] as const) { writeFileSync(join(bin, name), text); chmodSync(join(bin, name), 0o755); }
  process.env.PATH = `${bin}:${saved.PATH}`;
  out.length = 0;
});
afterEach(() => { envd?.kill(); envd = undefined; commandCenter.close(); process.env = { ...saved }; });

/** Installs a stand-in user service, and an envd answering on its socket in a process of its own. */
async function withService(): Promise<void> {
  const unit = process.platform === "darwin" ? join(userHome, "Library/LaunchAgents/com.pixie.envd.plist") : join(userHome, ".config/systemd/user/pixie-envd.service");
  mkdirSync(join(unit, ".."), { recursive: true });
  writeFileSync(unit, "[Service]\n");
  envd = spawn(process.execPath, ["-e", `require("node:net").createServer((s) => s.end()).listen(process.argv[1], () => console.log("up"))`, join(home, "envd.sock")]);
  await new Promise<void>((resolve) => envd!.stdout!.once("data", () => resolve()));
}
const calls = () => (existsSync(join(bin, "calls.log")) ? readFileSync(join(bin, "calls.log"), "utf8").trim().split("\n") : []);
const restarts = () => calls().filter((l) => /^(--user restart pixie-envd|kickstart -k )/.test(l));

/** The lines of `after` that are not in `before`, keeping every line of `before` in order. */
function added(before: string, after: string): string[] {
  const a = after.split("\n");
  const extra: string[] = [];
  let i = 0;
  for (const line of before.split("\n")) {
    while (i < a.length && a[i] !== line) extra.push(a[i++]!);
    expect(i < a.length, `line kept: ${line}`).toBe(true);
    i++;
  }
  return [...extra, ...a.slice(i)];
}

describe("ob envd project", () => {
  it("adds one project entry, keeping every other line, and copies no other project's runtimes", () => {
    expect(main(["envd", "project", "acme-relay", "--repo", checkout, "--spec", join(checkout, "relay", "compose.env.yaml")], io), out.join("\n")).toBe(3);
    const after = readFileSync(config(), "utf8");
    expect(added(FIXTURE, after).length).toBeGreaterThan(0);
    const parsed = parse(after) as { projects: Record<string, { repo: string; spec: string; runtimes: unknown }> };
    expect(parsed.projects["acme-relay"]).toEqual({ repo: checkout, spec: join(checkout, "relay", "compose.env.yaml") });
    expect(out.join("\n")).not.toContain("runtimes from");
  });

  it("updates an entry in place, reads a relative spec from the checkout, and copies the runtimes --runtimes-from names", () => {
    expect(main(["envd", "project", "acme-relay", "--repo", checkout, "--spec", "relay/compose.env.yaml", "--runtimes-from", "local-only"], io)).toBe(3);
    const first = readFileSync(config(), "utf8");
    expect((parse(first) as { projects: Record<string, { spec: string; runtimes: unknown }> }).projects["acme-relay"]).toMatchObject({ spec: join(checkout, "relay", "compose.env.yaml"), runtimes: { allowed: ["local-compose"] } });
    expect(main(["envd", "project", "acme-relay", "--repo", checkout, "--spec", join(checkout, "relay", "compose.env.yaml"), "--runtimes-from", "hello"], io)).toBe(3);
    const second = readFileSync(config(), "utf8");
    added(FIXTURE, second);
    const p = (parse(second) as { projects: Record<string, { spec: string; runtimes: { allowed: string[] } }> }).projects;
    expect(Object.keys(p)).toEqual(["local-only", "hello", "acme-relay"]);
    expect(p["acme-relay"]).toMatchObject({ spec: join(checkout, "relay", "compose.env.yaml"), runtimes: { allowed: ["local-compose"], default: "local-compose" } });
  });

  it("creates the config when there is none", () => {
    process.env.PIXIE_ENV_HOME = join(home, "fresh");
    expect(main(["envd", "project", "acme", "--repo", checkout, "--spec", join(checkout, "relay", "compose.env.yaml")], io)).toBe(3);
    const parsed = parse(readFileSync(join(home, "fresh", "config.yaml"), "utf8")) as { projects: Record<string, unknown> };
    expect(parsed.projects.acme).toEqual({ repo: checkout, spec: join(checkout, "relay", "compose.env.yaml") });
  });

  it("refuses a missing --runtimes-from project, bad arguments and a spec that isn't there, changing nothing", () => {
    expect(main(["envd", "project", "acme", "--repo", checkout, "--spec", join(checkout, "relay", "compose.env.yaml"), "--runtimes-from", "nope"], io)).toBe(1);
    expect(main(["envd", "project", "acme", "--repo", checkout, "--spec", join(checkout, "missing.yaml")], io)).toBe(1);
    expect(main(["envd", "project", "acme", "--repo", checkout], io)).toBe(64);
    expect(main(["envd", "project", "acme", "--repo", checkout, "--spec", join(checkout, "relay", "compose.env.yaml"), "--ec2-from", join(home, "aws.json")], io)).toBe(64);
    expect(main(["envd", "project", "bad name", "--repo", checkout, "--spec", "x"], io)).toBe(64);
    expect(main(["envd", "bogus"], io)).toBe(64);
    expect(readFileSync(config(), "utf8")).toBe(FIXTURE);
  });

  it("adds --runtime to an existing entry's allowed list once and makes it the default, keeping every other line", () => {
    expect(main(["envd", "project", "local-only", "--repo", "/work/local-only", "--spec", join(checkout, "relay", "compose.env.yaml"), "--runtime", "local-compose"], io), out.join("\n")).toBe(3);
    const after = readFileSync(config(), "utf8");
    // Every line stays, comments included.
    added(FIXTURE, after);
    const p = (parse(after) as { projects: Record<string, { runtimes: { allowed: string[]; default: string } }> }).projects;
    expect(p["local-only"]!.runtimes).toEqual({ allowed: ["local-compose"], default: "local-compose" });
    expect(p.hello).toEqual((parse(FIXTURE) as { projects: Record<string, unknown> }).projects.hello);
    expect(main(["envd", "project", "x", "--repo", checkout, "--spec", join(checkout, "relay", "compose.env.yaml"), "--runtime", "ec2"], io)).toBe(64);
    expect(main(["envd", "project", "x", "--repo", checkout, "--spec", join(checkout, "relay", "compose.env.yaml"), "--runtime", "kubernetes"], io)).toBe(64);
  });

  it("restarts envd once, in the heavy-run queue's turn it holds, and not again when the entry is unchanged", async () => {
    await withService();
    const args = ["envd", "project", "acme-api", "--repo", checkout, "--spec", join(checkout, "relay", "compose.env.yaml"), "--runtime", "local-compose"];
    expect(main(args, io), out.join("\n")).toBe(0);
    expect(restarts()).toHaveLength(1);
    expect(restarts()[0]).toMatch(/held=yes$/);
    expect(main(args, io), out.join("\n")).toBe(0);
    expect(restarts()).toHaveLength(1);
    expect((await commandCenter.view()).holder).toBeNull();
  });

  it("refuses a config in the older mode: client shape, naming pixie-env connect, and writes beside a hosted block", () => {
    const client = "mode: client\ncontrol:\n  url: https://envd.example.com\n";
    writeFileSync(config(), client);
    expect(main(["envd", "project", "acme", "--repo", checkout, "--spec", join(checkout, "relay", "compose.env.yaml")], io)).toBe(1);
    expect(out.join("\n")).toContain("pixie-env connect");
    expect(readFileSync(config(), "utf8")).toBe(client);
    const connected = `${FIXTURE}hosted:\n  control:\n    url: https://envd.example.com # the service\n`;
    writeFileSync(config(), connected);
    expect(main(["envd", "project", "acme", "--repo", checkout, "--spec", join(checkout, "relay", "compose.env.yaml"), "--runtime", "local-compose"], io), out.join("\n")).toBe(3);
    const after = readFileSync(config(), "utf8");
    added(connected, after);
    expect((parse(after) as { projects: Record<string, { runtimes: unknown }> }).projects.acme!.runtimes).toEqual({ allowed: ["local-compose"], default: "local-compose" });
  });
});

describe("ob envd restart", () => {
  it("restarts the user service in its turn in the heavy-run queue and waits for envd's socket", async () => {
    await withService();
    expect(main(["envd", "restart"], io), out.join("\n")).toBe(0);
    expect(restarts()).toHaveLength(1);
    expect(restarts()[0]).toMatch(process.platform === "darwin" ? /^kickstart -k gui\/\d+\/com\.pixie\.envd held=yes$/ : /^--user restart pixie-envd held=yes$/);
  });

  it("exits 3 when no user service is installed, running nothing", () => {
    expect(main(["envd", "restart"], io)).toBe(3);
    expect(out.join("\n")).toContain("pixie-env install-service");
    expect(calls()).toEqual([]);
  });
});
