/**
 * Acceptance check 8 (design §16): checks 1 to 3 pass through the hosted control plane; every tool result has the
 * same JSON keys as self-hosted, and the update in check 2 includes its source push. From the developer's machine,
 * the median of 200 sequential requests to `http://web.<slug>.localhost:7480/` through the relay is at most 30 ms above
 * the median of 200 over a direct SSM SSH forward to the environment's VM (RLY-12) (G3, G7).
 *
 * On the environment check 7 brought up, through the developer's envd in the client role: check 1's page, presigned
 * upload, websocket and markers; check 2's one-line change within 90 seconds and its no-op repeat within 1 second;
 * check 3's sign-in, agent tools and signed-in scenario. Each tool result's keys are compared with the self-hosted
 * keys pinned in tool-keys.json (env-cloud's tool-shapes spec holds envd's local role to them).
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { gatewayFetch } from "../../src/agent/verify-target.js";
import type { EnvStatus } from "../../src/protocol/types.js";
import { MIN, OWN_SERVICES, PKG, wsEcho } from "./harness.js";
import { HOSTED, REGION, SANDBOX, api, awsJson, cli, edgePortOf, keep, loadSession, ready, relayLatencyFindings, sleep, sourcePushes, taggedInstances, median, type Session } from "./hosted.js";
import { keyDrift, TOOL_KEYS_FILE, type ToolKeys } from "./tool-keys.js";

describe.skipIf(!HOSTED)("check 8: checks 1 to 3 through the hosted control plane (PIXIE_ENV_E2E_BYOC=1)", () => {
  let s: Session;
  let env: EnvStatus;

  beforeAll(async () => {
    s = await ready();
    env = await (await api(s)).call("env.status", { worktree: s.wt! });
    keep(s, "env.status", env);
  }, 3 * 60 * MIN);

  // ---- check 1 ----

  it("check 1: pixie-env up reached ready on EC2 in the customer account, on the plan's large size, and Pixie holds no code for the project", async () => {
    // The CLI's last status, as self-hosted prints it.
    const last = s.up!.out.split("--- wait\n").at(-1)!.split("\n")[0]!;
    expect(last).toMatch(/^\S+\s+ready\s+gen 1\/1\s+ec2$/);
    expect([env.phase, env.runtime, env.servedGeneration]).toEqual(["ready", "ec2", 1]);
    expect(env.services.map((x) => x.name).sort()).toEqual(["admin", "api", "clickhouse", "ingest", "localstack", "mailpit", "migrate", "opensearch",
      "postgres", "rabbitmq", "realtime", "redis", "scheduler", "web", "worker"]);
    expect(Object.keys(env.urls)).toEqual(expect.arrayContaining(["web", "api", "files", "rt"]));
    const list = await (await api(s)).call("env.list", {});
    keep(s, "env.list", list);
    // The VM: in the customer account, tagged with the executor and the account's organization, the type the spec's
    // runner claim of 8 vCPUs and 32 GB asks for, launched by this run's up.
    const [vm, ...more] = taggedInstances("pixie:env", env.id, "running");
    expect(more).toEqual([]);
    expect(vm!.InstanceType).toBe("m7i-flex.2xlarge");
    expect(vm!.Tags?.find((t) => t.Key === "pixie:machine")?.Value).toBe(s.executorId);
    expect(vm!.Tags?.find((t) => t.Key === "pixie:tenant")?.Value).toMatch(/^org_[0-9a-f]{12}$/);
    expect(Date.parse((vm as unknown as { LaunchTime: string }).LaunchTime)).toBeGreaterThan(s.up!.startedAt - 60_000);
    // grep exits 1 when nothing matches: Pixie's sources name none of the stack's components.
    const grep = (() => {
      try { return { code: 0, out: execFileSync("sh", ["-c", "grep -rlE 'rabbitmq|opensearch|clickhouse' packages/*/src"], { cwd: join(PKG, "../..") }).toString() }; } catch (err) {
        return { code: (err as { status: number }).status, out: String((err as { stdout: Buffer }).stdout) };
      }
    })();
    expect(grep).toEqual({ code: 1, out: "" });
  }, 10 * MIN);

  it("check 1: GET ENV_URL_web returns 200 with the string the web server fetched from ENV_URL_api while rendering", async () => {
    const r = await gatewayFetch(env.urls.web!);
    expect(r.status).toBe(200);
    const version = /<span id="version">([^<]*)<\/span>/.exec(await r.text())?.[1];
    const apiVersion = /VERSION = "([^"]+)"/.exec(readFileSync(join(s.wt!, "services/api/src/version.ts"), "utf8"))![1];
    expect(version).toBe(apiVersion);
    expect(readFileSync(join(s.wt!, "apps/web/server.ts"), "utf8")).not.toContain(apiVersion);
    expect(await (await gatewayFetch(`${env.urls.api}/api/version`)).text()).toBe(apiVersion);
  }, 5 * MIN);

  it("check 1: a presigned PUT to ENV_URL_files returns 200, and a GET of the same key returns the same bytes", async () => {
    const key = `acceptance-${Date.now()}.txt`;
    const r = await gatewayFetch(`${env.urls.api}/api/files/${key}/upload-url`, { method: "POST" });
    expect(r.status).toBe(200);
    const { url, getUrl } = (await r.json()) as { url: string; getUrl: string };
    expect(new URL(url).host).toBe(new URL(env.urls.files!).host);
    expect(new URL(url).searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
    // The bytes carry the marker: they cross the relay, which check 9 holds to have forwarded no byte of it in the clear.
    const bytes = `bytes for ${key}: ${s.marker}`;
    expect((await gatewayFetch(url, { method: "PUT", body: bytes })).status).toBe(200);
    const back = await gatewayFetch(getUrl);
    expect([back.status, await back.text()]).toEqual([200, bytes]);
  }, 5 * MIN);

  it("check 1: the API's test session signs in as admin, and the signed-in scenario passes through verify_run", async () => {
    expect((await gatewayFetch(`${env.urls.api}/api/me`)).status).toBe(401);
    const cookie = (await gatewayFetch(`${env.urls.api}/api/test/session`, { method: "POST" })).headers.get("set-cookie")!.split(";")[0]!;
    const me = await gatewayFetch(`${env.urls.api}/api/me`, { headers: { cookie } });
    expect([me.status, await me.text()]).toEqual([200, "admin"]);
    const r = await (await api(s)).call("verifier.run", { env: env.id, scenario: "signed-in", report: false });
    keep(s, "verifier.run", r);
    expect(r.scenarios.find((x) => x.name === "signed-in")?.verdict, JSON.stringify(r).slice(0, 1500)).toBe("pass");
  }, 30 * MIN);

  it("check 1: a websocket to the rt route echoes a message", async () => {
    const message = `echo ${Date.now()}`;
    expect(await wsEcho(env.urls.rt!, message)).toBe(message);
  }, 5 * MIN);

  it("check 1: the markers are where the harness planted them: each own service's start line, the secret, the spec label, a database row", async () => {
    const c = await api(s);
    const logs = await c.call("env.logs", { env: env.id, grep: s.marker!, tail: 5000 });
    keep(s, "env.logs", logs);
    expect([...new Set(logs.lines.map((l) => l.service))].sort()).toEqual([...OWN_SERVICES].sort());
    // The secret, set through the relay, came from the customer account's Secrets Manager, resolved on the executor.
    const secret = await c.call("env.exec", { env: env.id, service: "api", argv: ["printenv", "SESSION_SIGNING_KEY"] });
    keep(s, "env.exec", secret);
    expect(secret.stdout.trim()).toBe(s.marker);
    const label = await cli(s, s.wt!, "ssh", env.slug, "--", `docker ps --filter label=com.docker.compose.service=api --format '{{.Label "test.acceptance.marker"}}'`);
    expect(label.out.trim(), label.err).toBe(s.marker);
    await c.call("env.sql", { env: env.id, query: `insert into notes (body) values ('${s.marker}')`, write: true });
    const row = await c.call("env.sql", { env: env.id, query: `select body from notes where body = '${s.marker}'` });
    expect(row.rows).toEqual([[s.marker]]);
  }, 10 * MIN);

  // ---- check 2 ----

  it("check 2: a one-line change to version.ts is served within 90 s with its source push, rebuilding only the API; a repeat env_up returns within 3 s through the hosted control plane", async () => {
    const c = await api(s);
    const file = join(s.wt!, "services/api/src/version.ts");
    const next = `acceptance-8-${Date.now()}`;
    writeFileSync(file, readFileSync(file, "utf8").replace(/VERSION = "[^"]+"/, `VERSION = "${next}"`));
    const pushed = sourcePushes(s).length;
    const before = await c.call("env.status", { env: env.id });
    const t0 = Date.now();
    const up = await c.call("env.up", { worktree: s.wt!, waitSeconds: 300 });
    const seconds = (Date.now() - t0) / 1000;
    keep(s, "env.up --wait", up);
    console.log(`one-line change served through the hosted mode in ${seconds.toFixed(1)} s`);
    expect([up.phase, up.servedGeneration], JSON.stringify(up).slice(0, 1500)).toEqual(["ready", before.generation + 1]);
    expect(seconds).toBeLessThan(90);
    const page = await (await gatewayFetch(up.urls.web!)).text();
    expect(/<span id="version">([^<]*)<\/span>/.exec(page)?.[1]).toBe(next);
    const changed = Object.entries(up.build!.services).filter(([, x]) => x.reason !== "present").map(([name, x]) => [name, x.reason]);
    expect(changed).toEqual([["api", "digest_changed"]]);
    // Under the executor's prefix, and the account's organization's own under it.
    for (const x of Object.values(up.build!.services)) expect(x.image).toMatch(new RegExp(`^${s.account}\\.dkr\\.ecr\\.[a-z0-9-]+\\.amazonaws\\.com/pixie/${s.executorId}/org_[0-9a-f]{12}/large-[a-z]+@sha256:[0-9a-f]{64}$`));
    // The update went with its source push: one push, of the changed blob and the trees on its path.
    const pushes = sourcePushes(s).slice(pushed);
    expect(pushes.length, JSON.stringify(pushes)).toBe(1);
    expect(pushes[0]!.objects).toBe(1 + "services/api/src/version.ts".split("/").length);
    // No change: env_up returns at the same generation, without a push, within the hosted mode's
    // 3 s (G3; 1 s self-hosted, issue 706; bringing it under 1 s is issue 711).
    const t1 = Date.now();
    const again = await c.call("env.up", { worktree: s.wt! });
    const ms = Date.now() - t1;
    keep(s, "env.up", again);
    expect([again.phase, again.generation]).toEqual(["ready", up.generation]);
    console.log(`repeat env_up with no change returned through the hosted mode in ${ms} ms`);
    expect(ms).toBeLessThan(3_000);
    expect(sourcePushes(s).length).toBe(pushed + 1);
    keep(s, "env.wait", await c.call("env.wait", { env: env.id, until: "ready", timeoutSeconds: 10 }));
  }, 20 * MIN);

  // ---- check 3 ----

  it("check 3: GET /api/me returns 200 with admin under the cookie POST /api/test/session sets, and 401 without it", async () => {
    expect((await gatewayFetch(`${env.urls.api}/api/me`)).status).toBe(401);
    const session = await gatewayFetch(`${env.urls.api}/api/test/session`, { method: "POST" });
    expect(session.status).toBe(200);
    const cookie = session.headers.get("set-cookie")!.split(";")[0]!;
    expect(cookie).toMatch(/^sid=[0-9a-f]{32}\.[0-9a-f]{32}$/);
    const me = await gatewayFetch(`${env.urls.api}/api/me`, { headers: { cookie } });
    expect([me.status, await me.text()]).toEqual([200, "admin"]);
  }, 5 * MIN);

  it("check 3: env_logs, env_exec, env_sql and env_reset_data each return without error", async () => {
    const c = await api(s);
    const logs = await c.call("env.logs", { env: env.id, service: "api", tail: 50 });
    expect(logs.lines.some((l) => l.line.includes("api started"))).toBe(true);
    const exec = await c.call("env.exec", { env: env.id, service: "api", argv: ["true"] });
    expect(exec.code).toBe(0);
    const sql = await c.call("env.sql", { env: env.id, query: "select 1" });
    keep(s, "env.sql", sql);
    expect(sql.rows).toEqual([["1"]]);
    const reset = await c.call("env.resetData", { env: env.id });
    keep(s, "env.resetData", reset);
    expect((await c.call("env.sql", { env: env.id, query: "select count(*) from sessions" })).rows).toEqual([["0"]]);
    expect((await c.call("env.status", { env: env.id })).phase).toBe("ready");
  }, 15 * MIN);

  it("check 3: scenarios/signed-in.spec.ts passes through verify_run and leaves its result files under the evidence directory", async () => {
    const r = await (await api(s)).call("verifier.run", { env: env.id, scenario: "signed-in", report: false });
    const sc = r.scenarios.find((x) => x.name === "signed-in")!;
    expect(sc.verdict, JSON.stringify(sc)).toBe("pass");
    const bundle = join(s.home, "evidence", r.runId);
    expect(r.bundlePath).toBe(bundle);
    const files = readdirSync(join(bundle, "signed-in"), { recursive: true }).map(String);
    expect(files.some((f) => f.endsWith("trace.zip")), files.join(", ")).toBe(true);
    expect(existsSync(join(bundle, "manifest.json"))).toBe(true);
  }, 30 * MIN);

  // ---- RLY-12: the relay's latency ----

  it("RLY-12: the median of 200 requests to web through the relay is at most 30 ms above the median of 200 over a direct SSM SSH forward to the VM", async () => {
    const [vm] = taggedInstances("pixie:env", env.id, "running");
    // The environment's key and pinned host key, as the executor keeps them in the sandbox account's Secrets Manager.
    const keys = JSON.parse(awsJson(SANDBOX, "secretsmanager", "get-secret-value", "--secret-id", `pixie-env/${s.executorId}/envs/${env.id}/ssh`).SecretString as string) as Record<string, string>;
    const dir = join(s.work, "direct-ssh");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "id_ed25519"), keys.id_ed25519!, { mode: 0o600 });
    writeFileSync(join(dir, "known_hosts"), `${vm!.InstanceId} ${keys["host_ed25519.pub"]!.trim().split(" ").slice(0, 2).join(" ")}\n`, { mode: 0o600 });
    writeFileSync(join(dir, "config"), [`Host direct`, `  HostName ${vm!.InstanceId}`, "  User ubuntu", `  IdentityFile ${join(dir, "id_ed25519")}`, "  IdentitiesOnly yes",
      `  HostKeyAlias ${vm!.InstanceId}`, `  UserKnownHostsFile ${join(dir, "known_hosts")}`, "  StrictHostKeyChecking yes",
      `  ProxyCommand aws ssm start-session --target %h --document-name AWS-StartSSHSession --parameters portNumber=%p --region ${REGION} --profile ${SANDBOX}`, ""].join("\n"), { mode: 0o600 });
    const ssh = (...a: string[]) => spawnSync("ssh", ["-F", join(dir, "config"), ...a], { encoding: "utf8", timeout: 120_000 });
    const ps = ssh("direct", "docker ps --format '{{.Names}} {{.Ports}}'");
    expect(ps.status, ps.stderr).toBe(0);
    const edge = edgePortOf(ps.stdout);
    const port = await new Promise<number>((r) => { const x = createServer(); x.listen(0, "127.0.0.1", () => { const p = (x.address() as { port: number }).port; x.close(() => r(p)); }); });
    const forward = spawn("ssh", ["-F", join(dir, "config"), "-N", "-o", "ExitOnForwardFailure=yes", "-L", `127.0.0.1:${port}:127.0.0.1:${edge}`, "direct"], { stdio: "ignore" });
    try {
      const host = `web.${env.slug}.localhost`;
      const once = (url: string, headers: string[] = []) => {
        const r = spawnSync("curl", ["-sS", "-o", "/dev/null", "-w", "%{http_code} %{time_total}", ...headers.flatMap((h) => ["-H", h]), url], { encoding: "utf8" });
        const [code, seconds] = r.stdout.trim().split(" ");
        if (code !== "200") throw new Error(`${url} answered ${code}: ${r.stderr}`);
        return Number(seconds) * 1000;
      };
      // The forward is up once its port answers.
      for (let i = 0; ; i++) {
        try { once(`http://127.0.0.1:${port}/`, [`Host: ${host}`]); break; } catch (e) { if (i >= 30) throw e; await sleep(2_000); }
      }
      once(`http://${host}:7480/`);
      const relay: number[] = [], direct: number[] = [];
      for (let i = 0; i < 200; i++) relay.push(once(`http://${host}:7480/`));
      for (let i = 0; i < 200; i++) direct.push(once(`http://127.0.0.1:${port}/`, [`Host: ${host}`]));
      console.log(`RLY-12: relay median ${median(relay).toFixed(1)} ms, direct median ${median(direct).toFixed(1)} ms`);
      expect(relayLatencyFindings(relay, direct, 30)).toEqual([]);
    } finally {
      forward.kill("SIGTERM");
    }
  }, 30 * MIN);

  // ---- the same JSON keys ----

  it("every tool result has the same JSON keys as self-hosted", () => {
    const pinned = JSON.parse(readFileSync(TOOL_KEYS_FILE, "utf8")) as ToolKeys;
    const results = loadSession(s.work).results ?? {};
    expect(Object.keys(results).sort()).toEqual(["env.exec", "env.list", "env.logs", "env.resetData", "env.sql", "env.status", "env.up", "env.up --wait", "env.wait", "verifier.run"]);
    const drift = Object.fromEntries(Object.entries(results).map(([tool, r]) => [tool, keyDrift(tool, r, pinned)]).filter(([, d]) => (d as { missing: string[]; extra: string[] }).missing.length || (d as { extra: string[] }).extra.length));
    expect(drift).toEqual({});
  });
});
