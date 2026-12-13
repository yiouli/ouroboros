import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compile, loadSpec, type CompiledEnv } from "@pixie/env-spec";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { ComposeOnHostRuntime, bootScript, parseEdgePort, parseInspect } from "../src/runtime/compose-stack.js";
import { REGISTRY_CREDS, startRegistry, type RegistryGrant } from "../src/runtime/ec2/registry-access.js";
import { LocalHost, LocalTransport, checkDocker, compareVersion } from "../src/runtime/local/local-host.js";
import type { ExecResult } from "../src/protocol/types.js";
import type { HostTransport, StepContext } from "../src/runtime/types.js";
import { noPlugins } from "../src/plugins/api.js";
import { COMPOSE, FakeGit, SPEC, WT } from "./fakes.js";

const ok = (stdout = ""): ExecResult => ({ code: 0, stdout, stderr: "", truncated: false });

/** Records argv; answers from a script keyed by the first matching prefix. */
class ScriptedTransport implements HostTransport {
  runs: string[][] = [];
  files = new Map<string, { content: string; mode?: number }>();
  removed: string[] = [];
  detached: { script: string; log: string }[] = [];
  constructor(public answers: [RegExp, (argv: string[]) => ExecResult][] = []) {}
  async run(argv: string[]) {
    this.runs.push(argv);
    const line = argv.join(" ");
    for (const [re, f] of this.answers) if (re.test(line)) return f(argv);
    // An empty stack renders as an empty model.
    if (line.endsWith(" config --format json")) return ok("{}");
    return ok();
  }
  async *stream() {}
  async sync() {
    return { bytes: 0 };
  }
  async detach(script: string, log: string) {
    this.detached.push({ script, log });
  }
  async writeFile(path: string, content: string, mode?: number) {
    this.files.set(path, { content, mode });
  }
  async removeDir(path: string) {
    this.removed.push(path);
  }
  async forward(p: number) {
    return { host: "127.0.0.1" as const, port: p };
  }
  async close() {}
}

const ctx: StepContext = { log() {}, signal: new AbortController().signal, heartbeat: async () => {}, plugins: noPlugins, now: () => Date.now() };

async function compiled(compiledDir = "/state/envs/env_1/compiled") {
  const git = new FakeGit();
  git.addRepo(WT, { "compose.env.yaml": SPEC.replace("STRIPE_KEY: { target: api, required: false }", "STRIPE_KEY: { target: api, required: false, as_env: true }"), "compose.yaml": COMPOSE });
  const spec = await loadSpec({ repoRoot: WT }, git.specFs);
  return compile(spec, {
    envId: "env_1", slug: "feat-1234", generation: 2, runtime: "local-compose", gateway: { port: 7480, domain: "localhost" },
    paths: { root: WT, compiledDir }, dataOutputs: {}, secretNames: ["STRIPE_KEY"], digests: { api: "a1", web: "w1", migrate: "m1" },
  });
}

function runtime(t: ScriptedTransport) {
  return new ComposeOnHostRuntime(new LocalHost({ envsDir: "/state/envs", transport: t }), { pollMs: 1 });
}
const H = { kind: "local-compose", id: "env_1", slug: "feat-1234", project: "shop" };

describe("ComposeOnHostRuntime", () => {
  it("stages the compiled files and secrets 0600, with env files for as_env targets (SEC-1)", async () => {
    const t = new ScriptedTransport();
    const c = await compiled();
    await runtime(t).stage(H, c, { STRIPE_KEY: "sk_test_123 456" });
    expect(t.removed).toEqual(["/state/envs/env_1/compiled/secrets"]);
    expect([...t.files.keys()].sort()).toEqual([
      "/state/envs/env_1/compiled/compose.pixie.yaml", "/state/envs/env_1/compiled/edge.Caddyfile", "/state/envs/env_1/compiled/env.vars",
      "/state/envs/env_1/compiled/secrets/STRIPE_KEY", "/state/envs/env_1/compiled/secrets/api.env", "/state/envs/env_1/compiled/spec.compose.yaml",
    ]);
    expect([...t.files.values()].every((f) => f.mode === 0o600)).toBe(true);
    expect(t.files.get("/state/envs/env_1/compiled/secrets/api.env")!.content).toBe('STRIPE_KEY="sk_test_123 456"\n');
  });

  it("delivers each resolved secret on the host as a 0600 Compose secret file, and as_env ones in a 0600 env file the target service reads (SEC-1)", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "stage-")), "env_1", "compiled");
    const c = await compiled(dir);
    // The real transport, writing to this machine's disk as the local runtime does.
    await new ComposeOnHostRuntime(new LocalHost({ envsDir: join(dir, "..", "..") })).stage(H, c, { STRIPE_KEY: "sk_test_123 456" });
    const mode = (f: string) => statSync(join(dir, f)).mode & 0o777;
    expect([mode("secrets/STRIPE_KEY"), mode("secrets/api.env"), mode("secrets")]).toEqual([0o600, 0o600, 0o700]);
    expect(readFileSync(join(dir, "secrets/STRIPE_KEY"), "utf8")).toBe("sk_test_123 456");
    expect(readFileSync(join(dir, "secrets/api.env"), "utf8")).toBe('STRIPE_KEY="sk_test_123 456"\n');
    // The compiled overlay hands them to Compose: a top-level secret from that file, mounted into its target, which also reads the env file.
    const overlay = parse(readFileSync(join(dir, "compose.pixie.yaml"), "utf8"), { logLevel: "silent" }) as { secrets: Record<string, { file: string }>; services: Record<string, { secrets?: string[]; env_file?: string[] }> };
    expect(overlay.secrets).toEqual({ STRIPE_KEY: { file: join(dir, "secrets/STRIPE_KEY") } });
    expect(overlay.services.api).toMatchObject({ secrets: ["STRIPE_KEY"], env_file: [join(dir, "secrets/api.env")] });
    expect(overlay.services.web?.secrets).toBeUndefined();
    // Nothing but the secret files and the env file holds the value.
    for (const f of Object.keys(c.files)) expect(readFileSync(join(dir, f), "utf8")).not.toContain("sk_test_123");
  });

  const GRANT: RegistryGrant = { bucket: "b", region: "us-east-2", folder: "org_a", creds: { accessKeyId: "AKIA-1", secretAccessKey: "s", sessionToken: "t", expiresAt: 1_800_000_000_000 } };

  it("runs the host's registry for the length of a boot that may pull, from settings written before it, and none for a host that needs none (GH-1160)", async () => {
    const t = new ScriptedTransport();
    const c = await compiled();
    const asked: unknown[] = [];
    const rt = new ComposeOnHostRuntime(new LocalHost({ envsDir: "/state/envs", transport: t }), {
      pollMs: 1, registry: async (h) => { asked.push(h); return (h as { tenant?: string }).tenant ? GRANT : null; },
    });
    const ticket = await rt.up({ ...H, tenant: "org_a" }, c, { generation: 2 }, ctx);
    expect(JSON.parse(t.files.get(REGISTRY_CREDS)!.content)).toMatchObject({ AccessKeyId: "AKIA-1" });
    expect(t.files.get(REGISTRY_CREDS)!.mode).toBe(0o600);
    // The registry starts before the up, stops after it whatever the up did, and the up's code reaches the marker.
    expect(t.detached[0]!.script).toBe(bootScript(c, ticket.marker!, undefined, false, GRANT));
    expect(t.detached[0]!.script.startsWith(`{ ${startRegistry(GRANT)}; } && docker compose -p feat-1234 `)).toBe(true);
    expect(t.detached[0]!.script).toMatch(/--remove-orphans; code=\$\?; docker rm -f pixie-registry >\/dev\/null 2>&1; rm -f \S+creds\.json; \(exit \$code\); echo \$\? > /);
    t.files.clear();
    const plain = await rt.up(H, c, { generation: 3 }, ctx);
    expect(asked).toHaveLength(2);
    expect(t.files.has(REGISTRY_CREDS)).toBe(false);
    expect(t.detached[1]!.script).toBe(bootScript(c, plain.marker!));
  });

  it("boots detached, writing the exit code to this boot's marker", async () => {
    const t = new ScriptedTransport();
    const c = await compiled();
    const ticket = await runtime(t).up(H, c, { generation: 2 }, ctx);
    expect(ticket.bootId).toMatch(/^g2-[0-9a-f]{8}$/);
    expect(ticket.marker).toBe(`/state/envs/env_1/compiled/boot/${ticket.bootId}.done`);
    expect(t.detached).toEqual([{ script: bootScript(c, ticket.marker!), log: `/state/envs/env_1/compiled/boot/${ticket.bootId}.log` }]);
    expect(t.detached[0]!.script).toMatch(/^docker compose -p feat-1234 .* up -d --no-build --remove-orphans; echo \$\? > .*\.done\.tmp && mv .*\.done\.tmp .*\.done$/);
  });

  it("removes the images no container uses after a boot that succeeded, on a VM of its own only", async () => {
    const t = new ScriptedTransport();
    const c = await compiled();
    class VmHost extends LocalHost {
      override readonly caps = { ...new LocalHost({ envsDir: "/state/envs" }).caps, isolation: "vm" as const };
    }
    await new ComposeOnHostRuntime(new VmHost({ envsDir: "/state/envs", transport: t }), { pollMs: 1 }).up(H, c, { generation: 2 }, ctx);
    expect(t.detached[0]!.script).toMatch(/up -d --no-build --remove-orphans; code=\$\?; echo \$code > .*\.done\.tmp && mv .*\.done\.tmp .*\.done; \[ \$code -ne 0 \] \|\| docker image prune -af >\/dev\/null 2>&1$/);
    // A developer's own Docker keeps every image.
    await runtime(t).up(H, c, { generation: 3 }, ctx);
    expect(t.detached[1]!.script).not.toMatch(/prune/);
  });

  it("renders the model where the stack runs and refuses a boot the policy lint refuses, before starting anything (design §14.3)", async () => {
    const rendered = { services: { api: { image: "x", privileged: true, volumes: [{ type: "bind", source: "/", target: "/host" }] } } };
    const t = new ScriptedTransport([[/ config --format json$/, () => ok(JSON.stringify(rendered))]]);
    const c = { ...(await compiled()), policy: { allow: [] } };
    await expect(runtime(t).up(H, c, { generation: 2 }, ctx)).rejects.toMatchObject({ error: { code: "policy", retryable: false } });
    expect(t.runs.map((a) => a.join(" "))).toContain(`docker compose ${c.composeArgs.join(" ")} config --format json`);
    expect(t.detached).toEqual([]);
    // What the operator allows for the project, the rendered check allows too.
    const allowed = { ...c, policy: { allow: ["privileged", "outside_mounts"] as const } };
    await runtime(t).up(H, allowed, { generation: 3 }, ctx);
    expect(t.detached).toHaveLength(1);
  });

  it("refuses a boot when Compose can't render the model", async () => {
    const t = new ScriptedTransport([[/ config --format json$/, () => ({ ...ok(), code: 1, stderr: "yaml: bad" })]]);
    await expect(runtime(t).up(H, await compiled(), { generation: 2 }, ctx)).rejects.toMatchObject({ error: { code: "policy" } });
    expect(t.detached).toEqual([]);
  });

  it("waits for the marker, never a port, and returns the log tail on failure", async () => {
    let calls = 0;
    const t = new ScriptedTransport([
      [/^cat .*\.done$/, () => (++calls < 3 ? { ...ok(), code: 1 } : ok("17\n"))],
      [/^tail -n 40 .*\.log$/, () => ok("pulling…\nservice api: exit 1\n")],
    ]);
    const out = await runtime(t).awaitBoot(H, { bootId: "g2-x", generation: 2, startedAt: 0, marker: "/c/boot/g2-x.done" }, 60_000, ctx);
    expect(out).toEqual({ bootId: "g2-x", exitCode: 17, logTail: ["pulling…", "service api: exit 1"] });
    expect(calls).toBe(3);
    expect(t.runs.some((a) => a.join(" ").includes("curl") || a.join(" ").includes("nc "))).toBe(false);
  });

  it("times out a boot whose marker never appears", async () => {
    const t = new ScriptedTransport([[/^cat /, () => ({ ...ok(), code: 1 })]]);
    await expect(runtime(t).awaitBoot(H, { bootId: "g1-x", generation: 1, startedAt: 0, marker: "/m.done" }, 5, ctx)).rejects.toMatchObject({ error: { code: "timeout" } });
  });

  it("reads service state from docker inspect, without the edge", async () => {
    const inspect = JSON.stringify([
      { Config: { Image: "pixie/shop-api:a1", Labels: { "com.docker.compose.service": "api" } }, State: { Status: "running", StartedAt: "2026-10-08T12:00:00Z", Health: { Status: "healthy" } } },
      { Config: { Image: "pixie/shop-api:m1", Labels: { "com.docker.compose.service": "migrate" } }, State: { Status: "exited", ExitCode: 0, StartedAt: "2026-10-08T12:00:01Z" } },
      { Config: { Image: "caddy", Labels: { "com.docker.compose.service": "pixie-edge" } }, State: { Status: "running" } },
    ]);
    const t = new ScriptedTransport([[/ ps -a -q$/, () => ok("c1\nc2\nc3\n")], [/^docker inspect c1 c2 c3$/, () => ok(inspect)]]);
    const st = await runtime(t).stackStatus(H, await compiled());
    expect(st.services).toEqual([
      { name: "api", state: "running", health: "healthy", image: "pixie/shop-api:a1", startedAt: Date.parse("2026-10-08T12:00:00Z") },
      { name: "migrate", state: "exited", exitCode: 0, image: "pixie/shop-api:m1", startedAt: Date.parse("2026-10-08T12:00:01Z") },
    ]);
  });

  it("finds the edge's published port and caches it until forgotten", async () => {
    const t = new ScriptedTransport([[/^docker ps /, () => ok("127.0.0.1:49153->7480/tcp\n")]]);
    const rt = runtime(t);
    expect(await rt.upstream(H)).toEqual({ host: "127.0.0.1", port: 49153 });
    await rt.upstream(H);
    expect(t.runs.filter((a) => a[1] === "ps")).toHaveLength(1);
    rt.forget(H);
    await rt.upstream(H);
    expect(t.runs.filter((a) => a[1] === "ps")).toHaveLength(2);
    expect(t.runs[0]).toContain("label=com.docker.compose.project=feat-1234");
  });

  it("execs, logs and tears down through compose", async () => {
    const t = new ScriptedTransport([[/ logs /, () => ok("2026-10-08T12:00:00.000000000Z listening\n")]]);
    const rt = runtime(t);
    const c = await compiled();
    await rt.exec(H, c, { service: "api", argv: ["ls", "-la"], user: "node" });
    expect(t.runs.at(-1)!.slice(-6)).toEqual(["exec", "-T", "-u", "node", "api", "ls", "-la"].slice(-6));
    const lines = [];
    for await (const l of rt.logs(H, c, { service: "api", tail: 10 })) lines.push(l);
    expect(lines).toEqual([{ at: Date.parse("2026-10-08T12:00:00Z"), service: "api", line: "listening" }]);
    await rt.down(H, null, { volumes: true });
    expect(t.runs.at(-1)).toEqual(["docker", "compose", "-p", "feat-1234", "down", "--remove-orphans", "--volumes"]);
    await rt.sleepHost(H, ctx);
    expect(t.runs.at(-1)).toEqual(["docker", "compose", "-p", "feat-1234", "stop"]);
  });

  it("sleeps a VM that stopped itself without reaching it: its containers stopped with it", async () => {
    const t = new ScriptedTransport();
    class StoppedHost extends LocalHost {
      override async inspectHost() {
        return { state: "stopped" as const, bootstrapped: true, expiryArmedUntil: null };
      }
    }
    const rt = new ComposeOnHostRuntime(new StoppedHost({ envsDir: "/state/envs", transport: t }), { pollMs: 1 });
    await rt.sleepHost(H, ctx);
    expect(t.runs.filter((a) => a.includes("compose"))).toEqual([]);
  });

  it("lists pixie images for the build plan", async () => {
    const t = new ScriptedTransport([[/^docker image ls/, () => ok("pixie/shop-api:a1\npixie/shop-web:w0\n")]]);
    expect(await runtime(t).images(H)).toEqual(new Set(["pixie/shop-api:a1", "pixie/shop-web:w0"]));
  });
});

describe("local host checks", () => {
  it.each([
    ["v2.29.1", true], ["2.24.0", true], ["2.23.3", false], ["2.24.0-desktop.1", true], ["", false],
  ])("compose %j is %s against the 2.24 minimum (JOB-4)", async (version, good) => {
    const t = new ScriptedTransport([[/^docker info/, () => ok("27.0.1")], [/^docker compose version/, () => ok(version)]]);
    const p = checkDocker(t);
    if (good) await expect(p).resolves.toBeUndefined();
    else await expect(p).rejects.toMatchObject({ error: { code: "policy", needsHuman: "install Docker Compose 2.24.0+" } });
  });

  it("says to start Docker when it isn't running", async () => {
    const t = new ScriptedTransport([[/^docker info/, () => ({ code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon", truncated: false })]]);
    await expect(checkDocker(t)).rejects.toMatchObject({ error: { needsHuman: expect.stringMatching(/start Docker/) } });
  });

  it("refuses a local env when free memory is under limits.local.min_free_mem_gb", async () => {
    const t = new ScriptedTransport([[/^docker compose version/, () => ok("2.29.0")]]);
    const host = new LocalHost({ envsDir: mkdtempSync(join(tmpdir(), "envs-")), minFreeMemGb: 8, freeMem: () => 2 * 1024 ** 3, transport: t });
    await expect(host.ensureHost({ envId: "e", slug: "s", project: "p" } as never)).rejects.toMatchObject({ error: { code: "capacity", retryable: true } });
  });

  it("compares versions", () => {
    expect(compareVersion([2, 24, 0], [2, 24])).toBe(0);
    expect(compareVersion([2, 3], [2, 24])).toBeLessThan(0);
  });

  it.each([
    ["127.0.0.1:49153->7480/tcp", 49153],
    ["127.0.0.1:50001->8088/tcp", 50001],
    ["0.0.0.0:7480->7480/tcp, :::7480->7480/tcp", 7480],
    ["", null],
  ])("parseEdgePort(%j) → %j", (s, want) => expect(parseEdgePort(s)).toBe(want));

  it("parses a created container with no start time", () => {
    expect(parseInspect(JSON.stringify([{ Config: { Labels: { "com.docker.compose.service": "x" } }, State: { Status: "created", StartedAt: "0001-01-01T00:00:00Z" } }])))
      .toEqual([{ name: "x", state: "created", image: "" }]);
  });
});

describe("LocalTransport", () => {
  const t = new LocalTransport();

  it("runs Compose without envd's own environment: only PATH, HOME, Docker's client variables and the locale (design §14.3)", async () => {
    process.env.RT_DAEMON_SECRET = "sk_live_daemon";
    process.env.DOCKER_CONTEXT = "ctx-a";
    try {
      const host = new LocalTransport({ explicitEnv: true });
      const r = await host.run(["sh", "-c", 'echo "${RT_DAEMON_SECRET-none} ${DOCKER_CONTEXT-none} ${PIXIE_X-none}"'], { env: { PIXIE_X: "given" } });
      expect(r.stdout.trim()).toBe("none ctx-a given");
      expect((await host.run(["sh", "-c", "command -v sh"])).code).toBe(0);
      const dir = mkdtempSync(join(tmpdir(), "lt-"));
      await host.detach(`echo "\${RT_DAEMON_SECRET-none}" > ${dir}/out`, join(dir, "boot.log"));
      await new Promise((r) => setTimeout(r, 400));
      expect(readFileSync(join(dir, "out"), "utf8")).toBe("none\n");
      // A local-compose host runs this way by default.
      expect((await (await new LocalHost({ envsDir: dir }).transport()).run(["sh", "-c", 'echo "${RT_DAEMON_SECRET-none}"'])).stdout.trim()).toBe("none");
    } finally {
      delete process.env.RT_DAEMON_SECRET;
      delete process.env.DOCKER_CONTEXT;
    }
  });

  const hasCompose = (() => { try { return execFileSync("docker", ["compose", "version"], { stdio: "pipe" }).length > 0; } catch { return false; } })();
  it.runIf(hasCompose)("with the real Docker Compose: refuses the red team's interpolated escape before booting, and the daemon's secret never reaches the model", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-"));
    writeFileSync(join(dir, "compose.yaml"), [
      "services:", "  web:", "    image: alpine", '    privileged: "${X:-true}"', '    network_mode: "${X:-host}"',
      '    environment: [RT_DAEMON_SECRET, "B=${RT_DAEMON_SECRET}"]', '    volumes: ["${X:-/}:/host", "loot:/loot"]',
      "volumes:", "  loot: { driver_opts: { type: none, o: bind, device: /home } }", "",
    ].join("\n"));
    const c = { project: "p", composeArgs: ["-p", "rt-probe", "--project-directory", dir, "-f", join(dir, "compose.yaml")], policy: { allow: [] } } as unknown as CompiledEnv;
    process.env.RT_DAEMON_SECRET = "sk_live_daemon";
    try {
      const host = new LocalHost({ envsDir: dir });
      const t = await host.transport();
      const rendered = await t.run(["docker", "compose", ...c.composeArgs, "config", "--format", "json"]);
      expect(rendered.code).toBe(0);
      expect(rendered.stdout).not.toContain("sk_live_daemon");
      const err = await new ComposeOnHostRuntime(host, { pollMs: 1 }).up(H, c, { generation: 1 }, ctx).catch((e) => e);
      expect(err.error.code).toBe("policy");
      expect(err.error.message).toMatch(/services\.web\.privileged[\s\S]*services\.web\.network_mode[\s\S]*services\.web\.volumes\[0\][\s\S]*volumes\.loot\.driver_opts/);
      expect(existsSync(join(dir, "boot"))).toBe(false);
    } finally {
      delete process.env.RT_DAEMON_SECRET;
    }
  });

  it.runIf(hasCompose)("with the real Docker Compose: refuses a bind source that is a symlink in the worktree to /, which Compose leaves unresolved", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-"));
    symlinkSync("/", join(dir, "cache"));
    writeFileSync(join(dir, "base.yaml"), ["services:", "  base_web:", "    volumes: [./cache:/host]", ""].join("\n"));
    writeFileSync(join(dir, "compose.yaml"), ["services:", "  web:", "    image: alpine", "    extends: { file: base.yaml, service: base_web }", ""].join("\n"));
    const c = { project: "p", composeArgs: ["-p", "rt-link", "--project-directory", dir, "-f", join(dir, "compose.yaml")], policy: { allow: [] } } as unknown as CompiledEnv;
    const host = new LocalHost({ envsDir: dir });
    const err = await new ComposeOnHostRuntime(host, { pollMs: 1 }).up(H, c, { generation: 1 }, ctx).catch((e) => e);
    expect(err.error?.code).toBe("policy");
    expect(err.error.message).toMatch(/services\.web\.volumes\[0\]: bind mount .*cache resolves outside the worktree/);
    expect(existsSync(join(dir, "boot"))).toBe(false);
  });

  it("runs commands with stdin and reports exit codes", async () => {
    expect(await t.run(["sh", "-c", "cat; exit 3"], { stdin: "hi" })).toMatchObject({ code: 3, stdout: "hi" });
    expect((await t.run(["definitely-not-a-command-xyz"])).code).toBe(127);
  });

  it("writes files 0600 and detaches a script that outlives the call", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lt-"));
    await t.writeFile(join(dir, "a/b/secret"), "x");
    expect(statSync(join(dir, "a/b/secret")).mode & 0o777).toBe(0o600);
    await t.detach(`sleep 0.2; echo $? > ${dir}/m.tmp && mv ${dir}/m.tmp ${dir}/m.done`, join(dir, "boot.log"));
    await new Promise((r) => setTimeout(r, 600));
    expect(readFileSync(join(dir, "m.done"), "utf8")).toBe("0\n");
  });
});

describe("what the host used", () => {
  it("asks its host, which only a VM can answer, so an executor's sleep step stores the reading (GH-1145)", async () => {
    const peak = { memoryGb: 1.2, diskGb: 17.2, oom: false };
    class VmHost extends LocalHost {
      async peak() { return peak; }
    }
    expect(await new ComposeOnHostRuntime(new VmHost({ envsDir: "/state/envs" })).peak?.({ kind: "local", id: "h" } as never)).toEqual(peak);
    expect(new ComposeOnHostRuntime(new LocalHost({ envsDir: "/state/envs" })).peak).toBeUndefined();
  });
});
