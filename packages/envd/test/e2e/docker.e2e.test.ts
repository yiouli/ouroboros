/**
 * Local runtime end to end against real Docker (design §15, M3). Runs only with
 * PIXIE_ENV_E2E_DOCKER=1: two envs at once, SSR and browser using the same URL from musl and glibc
 * containers (risk 2), the cross-subdomain cookie (risk 1), verify_run with an HTTP scenario and a
 * signed-in Playwright scenario in a container (M6), read-only env_sql, a warm restart that builds
 * nothing, a one-file update that rebuilds only its service, and pg-template clones and resets (M4).
 *
 * PIXIE_ENV_E2E_PLAYWRIGHT_IMAGE overrides the Playwright image (default: the operator default).
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseConfig } from "../../src/config.js";
import { startDaemon, type Daemon } from "../../src/daemon.js";
import { silentLogger } from "../../src/log.js";
import type { VerifyRunResult } from "../../src/protocol/ipc.js";
import type { EnvStatus } from "../../src/protocol/types.js";

const RUN = process.env.PIXIE_ENV_E2E_DOCKER === "1";
const EXAMPLE = fileURLToPath(new URL("../../examples/hello-stack", import.meta.url));
const PG_TEMPLATE_SPEC = fileURLToPath(new URL("../../examples/profiles/hello/pg-template.env.yaml", import.meta.url));
const PLAYWRIGHT_IMAGE = process.env.PIXIE_ENV_E2E_PLAYWRIGHT_IMAGE;

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "e2e", GIT_AUTHOR_EMAIL: "e2e@x", GIT_COMMITTER_NAME: "e2e", GIT_COMMITTER_EMAIL: "e2e@x" } }).toString();
}

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

/** GET (or POST) through the gateway with the route's Host header, as a browser would. */
function get(url: string, headers: Record<string, string> = {}, method = "GET"): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: Number(u.port), path: u.pathname + u.search, method, headers: { host: u.host, ...headers } }, async (res) => {
      let text = "";
      for await (const c of res) text += c;
      resolve({ status: res.statusCode!, headers: res.headers, text });
    });
    req.on("error", reject);
    req.end();
  });
}

describe.skipIf(!RUN)("local-compose E2E (PIXIE_ENV_E2E_DOCKER=1)", () => {
  let d: Daemon;
  let main: string;
  let wt2: string;
  const up = (worktree: string) => d.api.handle(d.api.authenticate(token), "env.up", { worktree, waitSeconds: 600 }) as Promise<EnvStatus>;
  let token: string;
  let state: string;
  const verifyRun = (env: string, scenario: string) => d.api.handle(d.api.authenticate(token), "verifier.run", { env, scenario, report: false }) as Promise<VerifyRunResult>;
  const sql = (env: string, query: string) => d.api.handle(d.api.authenticate(token), "env.sql", { env, query }) as Promise<{ rows: string[][] }>;

  beforeAll(async () => {
    main = realpathSync(mkdtempSync(join(tmpdir(), "hello-main-")));
    cpSync(EXAMPLE, main, { recursive: true });
    git(main, "init", "-q", "-b", "main");
    git(main, "add", "-A");
    git(main, "commit", "-qm", "hello-stack");
    execFileSync("npm", ["install", "--no-audit", "--no-fund", "--silent"], { cwd: main }); // @playwright/test, gitignored
    wt2 = join(realpathSync(mkdtempSync(join(tmpdir(), "hello-wt-"))), "feat-two");
    git(main, "worktree", "add", "-q", wt2, "-b", "feat/two");
    state = mkdtempSync(join(tmpdir(), "pixie-env-e2e-"));
    mkdirSync(join(state, "projects/hellopg"), { recursive: true });
    cpSync(PG_TEMPLATE_SPEC, join(state, "projects/hellopg/pg-template.env.yaml"));
    const port = await freePort();
    const verify = PLAYWRIGHT_IMAGE ? `verify: { playwright_image: "${PLAYWRIGHT_IMAGE}" }\n` : "";
    d = await startDaemon({
      stateDir: state, log: silentLogger, tickMs: 2_000,
      config: parseConfig(`gateway: { port: ${port} }\nmcp: { port: 0 }\nlimits: { local: { max_envs: 4, min_free_mem_gb: 0 } }\n${verify}projects:\n  hello:\n    repo: ${main}\n  hellopg:\n    repo: ${main}\n    spec: ${join(state, "projects/hellopg/pg-template.env.yaml")}\n`, state),
    });
    token = d.api.mint({ principal: "user:e2e", envs: "all", verbs: "admin" }).token;
  }, 120_000);

  afterAll(async () => {
    if (!d) return;
    for (const e of await d.controller.list()) await d.controller.down(e.id);
    const deadline = Date.now() + 120_000;
    while ((await d.controller.list()).some((e) => e.phase !== "destroyed") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 1_000));
    await d.stop();
  }, 180_000);

  it("brings two envs up at once, each at its own hostnames", async () => {
    const [a, b] = await Promise.all([up(main), up(wt2)]);
    expect([a.phase, b.phase]).toEqual(["ready", "ready"]);
    expect(a.slug).not.toBe(b.slug);
    const ra = await get(`${a.urls.api}/api/hello`);
    const rb = await get(`${b.urls.api}/api/hello`);
    expect(JSON.parse(ra.text).host).toBe(new URL(a.urls.api!).host);
    expect(JSON.parse(rb.text).host).toBe(new URL(b.urls.api!).host);
    // Each edge publishes one ephemeral port on loopback only, read back from Docker, so envs never collide.
    // The edge listens on the gateway's port inside the env (a random free one in this suite).
    const published = [a, b].map((e) => execFileSync("docker", ["port", `${e.slug}-pixie-edge-1`, new URL(e.urls.web!).port]).toString().trim());
    for (const p of published) expect(p).toMatch(/^127\.0\.0\.1:\d+$/);
    expect(new Set(published).size).toBe(2);
  }, 900_000);

  it("builds every image once on the local builder through the image API, and runs each as the image it loaded (EBD-6)", async () => {
    const a = await d.controller.status((await d.controller.list()).find((e) => d.worktrees.get(d.store.getEnv(e.id)!.env_key) === main)!.id);
    expect(a.phase).toBe("ready");
    const services = Object.keys(a.build!.services).sort();
    expect(services.length).toBeGreaterThan(0);
    for (const svc of services) {
      const s = a.build!.services[svc]!;
      expect(s.image).toMatch(new RegExp(`^pixie/hello-[a-z0-9-]+:[0-9a-f]{16}$`));
      // The local builder loaded it, labelled with its request's hash; the container runs exactly that image.
      expect(execFileSync("docker", ["image", "inspect", "-f", "{{index .Config.Labels \"pixie.request-hash\"}}", s.image]).toString().trim()).toMatch(/^[0-9a-f]{64}$/);
      const running = execFileSync("docker", ["ps", "-a", "--filter", `label=pixie.env=${a.id}`, "--filter", `label=com.docker.compose.service=${svc}`, "--format", "{{.Image}}"]).toString().trim().split("\n")[0];
      expect(running).toBe(s.image);
    }
    // Each image was one build on the local builder, both envs waiting on the ones they share.
    const rows = d.store.listBuilds().filter((b) => b.builder_region === "local" && b.outcome === "built");
    for (const svc of services) expect(rows.filter((b) => b.key === a.build!.services[svc]!.image)).toHaveLength(1);
    // The overlay pins each built service to the loaded image, never building on up.
    const overlay = readFileSync(join(state, "envs", a.id, "compiled", "compose.pixie.yaml"), "utf8");
    expect(overlay).toContain("pull_policy: never");
    expect(overlay).toContain("build: !reset null");
  }, 300_000);

  it("serves SSR that fetched the API through the same URL the browser uses (musl), and the API reaches web (glibc)", async () => {
    for (const wt of [main, wt2]) {
      const a = await d.controller.status((await d.controller.list()).find((e) => d.worktrees.get(d.store.getEnv(e.id)!.env_key) === wt)!.id);
      const page = await get(a.urls.web!);
      expect(page.status).toBe(200);
      // The API's whole reply, host included, so web reached this env's API and no other.
      expect(page.text).toContain(`<p id="ssr">200 ${JSON.stringify({ hello: "from api", host: new URL(a.urls.api!).host })}</p>`);
      expect(page.text).toContain(`<p id="built">${a.urls.api}</p>`);
      expect(JSON.parse((await get(`${a.urls.api}/api/ping-web`)).text)).toEqual({ web: 200 });
    }
  });

  it("returns ready from a repeat env_up with unchanged code in under a second, queueing no job", async () => {
    const id = (await d.controller.list()).find((e) => d.worktrees.get(d.store.getEnv(e.id)!.env_key) === main)!.id;
    const jobs = () => d.store.db.prepare("SELECT count(*) AS n FROM jobs WHERE env_id = ?").get(id) as { n: number };
    const before = jobs().n;
    const t0 = performance.now();
    const st = await up(main);
    const ms = performance.now() - t0;
    expect(st.phase).toBe("ready");
    expect(ms).toBeLessThan(1_000);
    expect(jobs().n).toBe(before);
  });

  it("sets the session cookie for the env's domain, which web reads back", async () => {
    const a = await d.controller.status((await d.controller.list()).find((e) => d.worktrees.get(d.store.getEnv(e.id)!.env_key) === main)!.id);
    const login = await get(`${a.urls.api}/api/login`);
    expect(String(login.headers["set-cookie"])).toContain(`Domain=${a.slug}.localhost`);
    const who = await get(`${a.urls.web}/whoami`, { cookie: "hello_session=s3cret" });
    expect(JSON.parse(who.text)).toEqual({ cookie: "s3cret" });
  });

  it("verifies an HTTP scenario against the real database, with a DB diff in the evidence bundle", async () => {
    const id = (await d.controller.list()).find((e) => d.worktrees.get(d.store.getEnv(e.id)!.env_key) === main)!.id;
    const r = await verifyRun(id, "greet");
    expect([r.verdict, r.scenarios[0]!.verdict]).toEqual(["pass", "pass"]);
    expect(existsSync(join(r.bundlePath, "manifest.json"))).toBe(true);
    expect(readFileSync(r.scenarios[0]!.dbDiff!, "utf8")).toContain("e2e");
  }, 300_000);

  it("runs a Playwright scenario that signs in through the app, in a container on the env, with trace and video", async () => {
    const id = (await d.controller.list()).find((e) => d.worktrees.get(d.store.getEnv(e.id)!.env_key) === main)!.id;
    const r = await verifyRun(id, "signed-in");
    expect([r.verdict, r.scenarios[0]!.failedAssertion]).toEqual(["pass", undefined]);
    const files = r.scenarios[0]!.artifacts.map((a) => a.split("/").pop());
    expect(files).toContain("trace.zip");
    expect(files.some((f) => f!.endsWith(".webm"))).toBe(true);
    const rows = (await sql(id, "select name from greetings where name like 'visitor-%'")).rows;
    expect(rows).toEqual([[expect.stringMatching(/^visitor-[a-z0-9]+$/)]]);
  }, 600_000);

  it("runs hello-stack's home scenario through verify_run, its files under evidence/<run-id>/ (design §15 increment 6)", async () => {
    const id = (await d.controller.list()).find((e) => d.worktrees.get(d.store.getEnv(e.id)!.env_key) === main)!.id;
    const r = await verifyRun(id, "home");
    expect([r.verdict, r.scenarios[0]!.failedAssertion]).toEqual(["pass", undefined]);
    const dir = join(state, "evidence", r.runId);
    expect(r.bundlePath).toBe(dir);
    expect(existsSync(join(dir, "manifest.json"))).toBe(true);
    expect(r.scenarios[0]!.artifacts.length).toBeGreaterThan(0);
    for (const a of r.scenarios[0]!.artifacts) {
      expect(a.startsWith(dir + "/")).toBe(true);
      expect(existsSync(a)).toBe(true);
    }
  }, 600_000);

  it("answers env_sql in a read-only transaction, and refuses writes", async () => {
    const id = (await d.controller.list()).find((e) => d.worktrees.get(d.store.getEnv(e.id)!.env_key) === main)!.id;
    expect((await sql(id, "select 1 as one")).rows).toEqual([["1"]]);
    await expect(sql(id, "insert into greetings (name) values ('sneaky')")).rejects.toThrow(/read-only transaction/);
    expect((await sql(id, "select count(*) from greetings where name = 'sneaky'")).rows).toEqual([["0"]]);
  });

  it("wakes from sleep without building anything", async () => {
    const id = (await d.controller.list()).find((e) => d.worktrees.get(d.store.getEnv(e.id)!.env_key) === main)!.id;
    await d.controller.sleep(id);
    const deadline = Date.now() + 120_000;
    while ((await d.controller.status(id)).phase !== "sleeping" && Date.now() < deadline) await new Promise((r) => setTimeout(r, 500));
    expect((await get((await d.controller.status(id)).urls.web!)).status).toBe(503);
    const builds = () => (d.store.db.prepare("SELECT result_json FROM jobs WHERE env_id = ? AND kind = 'build' ORDER BY rowid").all(id) as { result_json: string }[]).map((r) => JSON.parse(r.result_json).built);
    const before = builds().length;
    expect((await up(main)).phase).toBe("ready");
    expect(builds().length).toBe(before);
  }, 300_000);

  it("rebuilds only the edited service after a one-file change, at the same URLs", async () => {
    const id = (await d.controller.list()).find((e) => d.worktrees.get(d.store.getEnv(e.id)!.env_key) === main)!.id;
    const urls = (await d.controller.status(id)).urls;
    writeFileSync(join(main, "api/server.mjs"), `${(await import("node:fs")).readFileSync(join(main, "api/server.mjs"), "utf8")}\n// edit ${Date.now()}\n`);
    const t0 = Date.now();
    const st = await up(main);
    expect([st.phase, st.behind]).toEqual(["ready", false]);
    expect(st.urls).toEqual(urls);
    const last = d.store.db.prepare("SELECT result_json FROM jobs WHERE env_id = ? AND kind = 'build' ORDER BY rowid DESC LIMIT 1").get(id) as { result_json: string };
    expect(JSON.parse(last.result_json).built).toEqual(["api"]);
    console.log(`one-file update took ${Math.round((Date.now() - t0) / 1000)} s`);
  }, 600_000);

  it("clones each env's database from the golden template, and resets it by re-cloning (pg-template)", async () => {
    const auth = d.api.authenticate(token);
    const st = (await d.api.handle(auth, "env.up", { worktree: main, project: "hellopg", name: "pg", waitSeconds: 600 })) as EnvStatus;
    expect(st.phase).toBe("ready");
    const db = `app_${st.slug.replace(/-/g, "_")}`;
    const names = async (database = db) => ((await d.api.handle(auth, "env.sql", { env: st.id, db: database, query: "select name from greetings order by id" })) as { rows: string[][] }).rows;
    expect(await names()).toEqual([["golden-seed"]]);
    expect((await get(`${st.urls.api}/api/greet`, { "content-type": "application/json" }, "POST")).status).toBe(201);
    expect(await names()).toEqual([["golden-seed"], ["anon"]]);
    const t0 = Date.now();
    await d.api.handle(auth, "env.resetData", { env: st.id });
    console.log(`pg-template reset took ${Date.now() - t0} ms`);
    expect(await names()).toEqual([["golden-seed"]]);
    expect(await names("golden_v1")).toEqual([["golden-seed"]]); // the template itself is untouched
  }, 600_000);
});
