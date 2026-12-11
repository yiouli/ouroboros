import { compile, loadSpec, type CompiledEnv, type DataSpec } from "@pixie/env-spec";
import { describe, expect, it } from "vitest";
import { MigrateProvider } from "../src/data/migrate.js";
import { PgTemplateProvider } from "../src/data/pg-template.js";
import type { DataContext } from "../src/data/types.js";
import { noPlugins } from "../src/plugins/api.js";
import { parseCsv, psqlArgv, sqlScript } from "../src/protocol/sql.js";
import { FakeClock, FakeGit, FakeRuntime, harness, COMPOSE, SPEC, WT } from "./fakes.js";

async function compiledWith(dataYaml: string): Promise<CompiledEnv> {
  const git = new FakeGit();
  const spec = SPEC.replace("    postgres: { provider: migrate, migrate_service: migrate }", dataYaml);
  git.addRepo(WT, { "compose.env.yaml": spec, "compose.yaml": COMPOSE });
  return compile(await loadSpec({ repoRoot: WT }, git.specFs), {
    envId: "env_1", slug: "feat-1234", generation: 3, runtime: "local-compose", gateway: { port: 7480, domain: "localhost" },
    paths: { root: WT, compiledDir: "/state/envs/env_1/compiled" }, dataOutputs: {}, secretNames: [], digests: {},
  });
}

function ctx(rt: FakeRuntime, clock: FakeClock, compiled: CompiledEnv, spec: DataSpec, generation = 3): DataContext {
  return {
    envId: "env_1", generation, spec, compiled, runtime: rt, handle: { kind: "local-compose", id: "env_1", slug: "feat-1234" },
    step: { log() {}, signal: new AbortController().signal, heartbeat: async () => {}, plugins: noPlugins, now: () => clock.now() },
  };
}

describe("migrate provider (design §10)", () => {
  it("seeds once per generation, keyed by a marker on the host", async () => {
    const clock = new FakeClock();
    const rt = new FakeRuntime(clock);
    const c = await compiledWith('    postgres: { provider: migrate, migrate_service: migrate, seed: ["api: ./bin/seed --fixture smoke"], reset_volumes: [pgdata] }');
    const p = new MigrateProvider({ pollMs: 1, sleep: async () => {} });
    await p.provision(ctx(rt, clock, c, c.data.postgres!));
    await p.provision(ctx(rt, clock, c, c.data.postgres!));
    expect(rt.execs.map((e) => e.argv)).toEqual([["sh", "-c", "./bin/seed --fixture smoke"]]);
    await p.provision(ctx(rt, clock, c, c.data.postgres!, 4));
    expect(rt.execs).toHaveLength(2);
  });

  it("reset removes the reset volumes, boots again, waits for migrate in that boot and seeds", async () => {
    const clock = new FakeClock();
    const rt = new FakeRuntime(clock);
    const c = await compiledWith('    postgres: { provider: migrate, migrate_service: migrate, seed: ["api: ./bin/seed"], reset_volumes: [pgdata] }');
    const st = await new MigrateProvider({ pollMs: 1, sleep: async () => {} }).reset(ctx(rt, clock, c, c.data.postgres!));
    expect(st.provider).toBe("migrate");
    expect(rt.transportRuns.find((a) => a[1] === "volume")).toEqual(["docker", "volume", "rm", "-f", "feat-1234_pgdata"]);
    expect(rt.calls.map((x) => x.method).filter((m) => ["stopStack", "up", "awaitBoot", "stackStatus", "exec"].includes(m)))
      .toEqual(["stopStack", "up", "awaitBoot", "stackStatus", "exec"]);
  });

  it("provision waits for the migrate service to exit 0 in this boot before seeding, even when ready.completed doesn't name it", async () => {
    const clock = new FakeClock();
    const rt = new FakeRuntime(clock);
    const c = await compiledWith('    postgres: { provider: migrate, migrate_service: migrate, seed: ["api: ./bin/seed"] }');
    c.ready.completed = [];
    let polls = 0;
    rt.serviceState = (_c, boot) => [{ name: "migrate", state: ++polls > 2 ? "exited" as const : "running" as const, exitCode: 0, startedAt: boot, image: "m" }];
    const seededAfter: number[] = [];
    rt.execResult = () => (seededAfter.push(polls), { code: 0, stdout: "", stderr: "", truncated: false });
    await new MigrateProvider({ pollMs: 1, sleep: async () => {} }).provision({ ...ctx(rt, clock, c, c.data.postgres!), bootStartedAt: 0 });
    expect(seededAfter).toEqual([3]);
  });

  it("provision fails without seeding when the migrate service exits non-zero", async () => {
    const clock = new FakeClock();
    const rt = new FakeRuntime(clock);
    const c = await compiledWith('    postgres: { provider: migrate, migrate_service: migrate, seed: ["api: ./bin/seed"] }');
    rt.serviceState = (_c, boot) => [{ name: "migrate", state: "exited" as const, exitCode: 3, startedAt: boot, image: "m" }];
    await expect(new MigrateProvider({ pollMs: 1, sleep: async () => {} }).provision({ ...ctx(rt, clock, c, c.data.postgres!), bootStartedAt: 0 }))
      .rejects.toMatchObject({ error: { code: "boot_failed", message: expect.stringContaining("migrate exited 3") } });
    expect(rt.execs).toEqual([]);
  });

  it("reset removes the reset volumes before it boots again, migrates and seeds", async () => {
    const clock = new FakeClock();
    const rt = new FakeRuntime(clock);
    const c = await compiledWith('    postgres: { provider: migrate, migrate_service: migrate, seed: ["api: ./bin/seed"], reset_volumes: [pgdata] }');
    const seq: string[] = [];
    rt.transportAnswer = (argv) => (argv[1] === "volume" ? (seq.push(`volume rm (ups so far: ${rt.count("up")})`), undefined) : undefined);
    rt.execResult = () => (seq.push(`seed (ups so far: ${rt.count("up")})`), { code: 0, stdout: "", stderr: "", truncated: false });
    await new MigrateProvider({ pollMs: 1, sleep: async () => {} }).reset(ctx(rt, clock, c, c.data.postgres!));
    expect(seq).toEqual(["volume rm (ups so far: 0)", "seed (ups so far: 1)"]);
  });

  it("reset removes the containers before their volumes, and rebuilds nothing", async () => {
    const clock = new FakeClock();
    const rt = new FakeRuntime(clock);
    const c = await compiledWith('    postgres: { provider: migrate, migrate_service: migrate, seed: ["api: ./bin/seed"], reset_volumes: [pgdata, cache] }');
    await new MigrateProvider({ pollMs: 1, sleep: async () => {} }).reset(ctx(rt, clock, c, c.data.postgres!));
    const docker = rt.transportRuns.filter((a) => a[0] === "docker").map((a) => (a[1] === "compose" ? `compose ${a[a.indexOf("rm") >= 0 ? a.indexOf("rm") : a.length - 1]}` : a.slice(1, 3).join(" ") + " " + a.at(-1)));
    expect(docker).toEqual(["compose rm", "volume rm feat-1234_pgdata", "volume rm feat-1234_cache"]);
    expect(rt.transportRuns.some((a) => a.includes("build"))).toBe(false);
  });

  it("in the pipeline, seeds only after the migrate one-shot has exited 0 in this boot", async () => {
    const h = harness({ migrate: new MigrateProvider({ pollMs: 1, sleep: async () => {} }) });
    h.git.write(WT, "compose.env.yaml", SPEC.replace("    postgres: { provider: migrate, migrate_service: migrate }", '    postgres: { provider: migrate, migrate_service: migrate, seed: ["api: ./bin/seed"] }'));
    let polls = 0;
    let migrated = false;
    h.runtime.serviceState = (c, boot) => {
      migrated = ++polls > 2;
      return c.ready.completed.map((name) => migrated
        ? { name, state: "exited" as const, exitCode: 0, startedAt: boot, image: name }
        : { name, state: "running" as const, startedAt: boot, image: name })
        .concat(c.ready.healthy.map((name) => ({ name, state: "running" as const, health: "healthy" as const, startedAt: boot, image: name })));
    };
    const seededAfterMigrate: boolean[] = [];
    const ran = h.runtime.execResult;
    h.runtime.execResult = (req) => {
      if (req.argv.join(" ") === "sh -c ./bin/seed") seededAfterMigrate.push(migrated);
      return ran(req);
    };
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("ready");
    expect(seededAfterMigrate).toEqual([true]);
  });
});

describe("pg-template provider (design §10)", () => {
  const spec = "    postgres: { provider: pg-template, template: golden, template_version: v3, db: \"app_${ENV_ID}\", server: postgres }";

  function pg(rt: FakeRuntime, existing: Set<string>) {
    rt.execResult = (req) => {
      const sql = req.stdin ?? "";
      const m = /datname = '([^']+)'/.exec(sql);
      if (/^SELECT 1 FROM pg_database/.test(sql) && m) return { code: 0, stdout: existing.has(m[1]!) ? "?column?\n1\n" : "?column?\n", stderr: "", truncated: false };
      const created = /CREATE DATABASE "([^"]+)"/.exec(sql);
      if (created) existing.add(created[1]!);
      const dropped = /DROP DATABASE IF EXISTS "([^"]+)"/.exec(sql);
      if (dropped) existing.delete(dropped[1]!);
      return { code: 0, stdout: "", stderr: "", truncated: false };
    };
  }

  it("clones the golden database per env and exposes its URL", async () => {
    const clock = new FakeClock();
    const rt = new FakeRuntime(clock);
    const c = await compiledWith(spec);
    const dbs = new Set(["golden_v3"]);
    pg(rt, dbs);
    const st = await new PgTemplateProvider().provision(ctx(rt, clock, c, c.data.postgres!));
    expect(st.outputs).toEqual({ url: "postgres://postgres@postgres:5432/app_feat_1234", db: "app_feat_1234" });
    const sqls = rt.execs.map((e) => e.stdin!.trim());
    expect(sqls.slice(-2)).toEqual([
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'golden_v3' AND pid <> pg_backend_pid();",
      'CREATE DATABASE "app_feat_1234" TEMPLATE "golden_v3";',
    ]);
    expect(rt.execs.every((e) => e.service === "postgres")).toBe(true);
    const again = rt.execs.length;
    await new PgTemplateProvider().provision(ctx(rt, clock, c, c.data.postgres!));
    expect(rt.execs.slice(again).some((e) => e.stdin!.includes("CREATE DATABASE"))).toBe(false);
  });

  it("reset drops and clones again", async () => {
    const clock = new FakeClock();
    const rt = new FakeRuntime(clock);
    const c = await compiledWith(spec);
    pg(rt, new Set(["golden_v3", "app_feat_1234"]));
    await new PgTemplateProvider().reset(ctx(rt, clock, c, c.data.postgres!));
    expect(rt.execs.map((e) => e.stdin!.trim().split(" ").slice(0, 2).join(" "))).toEqual(["DROP DATABASE", "SELECT pg_terminate_backend(pid)", "CREATE DATABASE"]);
  });

  it("asks a person to create the golden database when it's missing", async () => {
    const clock = new FakeClock();
    const rt = new FakeRuntime(clock);
    const c = await compiledWith(spec);
    pg(rt, new Set());
    await expect(new PgTemplateProvider().provision(ctx(rt, clock, c, c.data.postgres!)))
      .rejects.toMatchObject({ error: { code: "policy", needsHuman: "create database golden_v3 from masked data on the postgres service, then retry" } });
  });

  it("serializes clones of one template", async () => {
    const clock = new FakeClock();
    const rt = new FakeRuntime(clock);
    const c = await compiledWith(spec);
    const dbs = new Set(["golden_v3"]);
    pg(rt, dbs);
    const order: string[] = [];
    const base = rt.execResult;
    rt.execResult = (req) => {
      if (req.stdin?.startsWith("SELECT pg_terminate") || req.stdin?.startsWith("CREATE")) order.push(req.stdin.slice(0, 6));
      return base(req);
    };
    const p = new PgTemplateProvider();
    await Promise.all([p.reset(ctx(rt, clock, c, c.data.postgres!)), p.reset(ctx(rt, clock, c, c.data.postgres!))]);
    expect(order).toEqual(["SELECT", "CREATE", "SELECT", "CREATE"]);
  });

  it("plans the database URL before provisioning, and the compiler injects it as ${ENV_DATA_<name>_url}", async () => {
    const c = await compiledWith(spec);
    expect(new PgTemplateProvider().plannedOutputs(c.data.postgres!, { id: "env_1", slug: "feat-1234" })).toEqual({ url: "postgres://postgres@postgres:5432/app_feat_1234", db: "app_feat_1234" });
    const p = new PgTemplateProvider();
    const h = harness({ plannedData: (d, env) => (d.provider === "pg-template" ? p.plannedOutputs(d, env) : {}) });
    h.git.write(WT, "compose.env.yaml", SPEC.replace("    postgres: { provider: migrate, migrate_service: migrate }", spec));
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    const vars = h.compiled(st.id).files["env.vars"]!;
    const db = `app_${st.slug.replace(/-/g, "_")}`;
    expect(vars).toContain(`ENV_DATA_postgres_url=postgres://postgres@postgres:5432/${db}\n`);
    expect(vars).toContain(`ENV_DATA_postgres_db=${db}\n`);
  });
});

describe("pg-template's URL carries the server's credentials (design §10)", () => {
  it("takes the role and password from the server service's Compose environment, PGUSER first", async () => {
    const p = new PgTemplateProvider();
    const d = (await compiledWith("    postgres: { provider: pg-template, template: golden, template_version: v1, db: \"app_${ENV_ID}\", server: postgres }")).data.postgres!;
    expect(p.plannedOutputs(d, { id: "env_1", slug: "s", serverEnv: { POSTGRES_USER: "app", POSTGRES_PASSWORD: "p@ss word" } }).url).toBe("postgres://app:p%40ss%20word@postgres:5432/app_s");
    expect(p.plannedOutputs(d, { id: "env_1", slug: "s", serverEnv: { POSTGRES_USER: "app", PGUSER: "reader" } }).url).toBe("postgres://reader@postgres:5432/app_s");
    const h = harness({ plannedData: (dd, env) => (dd.provider === "pg-template" ? p.plannedOutputs(dd, env) : {}) });
    h.git.write(WT, "compose.env.yaml", SPEC.replace("    postgres: { provider: migrate, migrate_service: migrate }", "    postgres: { provider: pg-template, template: golden, template_version: v1, db: \"app_${ENV_ID}\", server: postgres }"));
    h.git.write(WT, "compose.yaml", COMPOSE.replace("postgres: { image: postgres:16 }", "postgres: { image: postgres:16, environment: [POSTGRES_USER=app, \"POSTGRES_PASSWORD=s3 cret\"] }"));
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    const vars = h.compiled(st.id).files["env.vars"]!;
    expect(vars).toContain(`ENV_DATA_postgres_url=postgres://app:s3%20cret@postgres:5432/app_${st.slug.replace(/-/g, "_")}\n`);
  });
});

describe("env_sql (design §5.1)", () => {
  it("refuses transaction control in a read-only query, so the query can't end the read-only transaction", async () => {
    const h = harness();
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    const sent: string[] = [];
    h.runtime.execResult = (req) => (sent.push(req.stdin ?? ""), { code: 0, stdout: "x\n1\n", stderr: "", truncated: false });
    for (const q of ["commit; insert into t values (1)", "select 1; COMMIT", "end; delete from t", "rollback; insert into t values (1)", "set session characteristics as transaction read write; insert into t values (1)", "begin; insert into t values (1)"]) {
      await expect(h.api.handle(h.admin, "env.sql", { env: st.id, service: "postgres", query: q })).rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/write: true/) });
    }
    expect(sent).toEqual([]);
    await h.api.handle(h.admin, "env.sql", { env: st.id, service: "postgres", query: "commit; insert into t values (1)", write: true });
    expect(sent).toHaveLength(1);
    await h.api.handle(h.admin, "env.sql", { env: st.id, service: "postgres", query: "select end_date, \"commit\" from t" });
    expect(sent.at(-1)).toMatch(/^SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY;\nBEGIN TRANSACTION READ ONLY;\n/);
  });

  it("runs in a read-only transaction by default and returns columns and rows", async () => {
    const h = harness();
    h.git.write(WT, "compose.env.yaml", SPEC.replace("  ready:", "  verify:\n    db_diff: { service: postgres, database: app, tables: [orders] }\n  ready:"));
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    h.runtime.execResult = () => ({ code: 0, stdout: 'id,status\n1,paid\n2,"a, b"\n', stderr: "", truncated: false });
    const r = await h.api.handle(h.admin, "env.sql", { env: st.id, query: "select id, status from orders;" });
    expect(r).toEqual({ columns: ["id", "status"], rows: [["1", "paid"], ["2", "a, b"]], truncated: false });
    const req = h.runtime.execs.at(-1)!;
    expect([req.service, req.argv.slice(-3)]).toEqual(["postgres", ["app", "-f", "-"]]);
    expect(req.stdin).toBe("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY;\nBEGIN TRANSACTION READ ONLY;\nselect id, status from orders;\nROLLBACK;\n");
    await h.api.handle(h.admin, "env.sql", { env: st.id, query: "update orders set status = 'x'", write: true });
    expect(h.runtime.execs.at(-1)!.stdin).toBe("update orders set status = 'x';\n");
  });

  it("returns psql's error as an invalid request", async () => {
    const h = harness();
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    h.runtime.execResult = () => ({ code: 3, stdout: "", stderr: "ERROR:  cannot execute UPDATE in a read-only transaction", truncated: false });
    await expect(h.api.handle(h.admin, "env.sql", { env: st.id, service: "postgres", query: "update t set x = 1" }))
      .rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/read-only transaction/) });
  });

  it.each([
    ["a,b\n1,2\n", [["a", "b"], ["1", "2"]]],
    ['x\n"multi\nline"\n', [["x"], ["multi\nline"]]],
    ['x\n"say ""hi"""\n', [["x"], ['say "hi"']]],
    ["x\n\n", [["x"], [""]]],
  ])("parseCsv(%j)", (text, rows) => expect(parseCsv(text)).toEqual(rows));

  it("strips trailing semicolons before wrapping", () => {
    expect(sqlScript("select 1;;  ", false)).toBe("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY;\nBEGIN TRANSACTION READ ONLY;\nselect 1;\nROLLBACK;\n");
  });

  // Runs the argv under a real sh with a stub psql that prints its arguments, as `docker exec` would.
  it.each([
    [{ POSTGRES_USER: "app" }, "app"],
    [{ POSTGRES_USER: "app", PGUSER: "reader" }, "reader"],
    [{}, "postgres"],
  ])("connects as the service's superuser, not the container's OS user (env %j)", async (env, user) => {
    const { execFileSync } = await import("node:child_process");
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const bin = mkdtempSync(`${tmpdir()}/psql-stub-`);
    writeFileSync(`${bin}/psql`, '#!/bin/sh\necho "$@"\n', { mode: 0o755 });
    const [cmd, ...args] = psqlArgv("app");
    const out = execFileSync(cmd!, args, { env: { PATH: `${bin}:/usr/bin:/bin`, ...env } }).toString().trim();
    expect(out).toBe(`-U ${user} -X -q --csv -v ON_ERROR_STOP=1 -d app -f -`);
    expect(psqlArgv("app", { user: "x" }).slice(0, 3)).toEqual(["psql", "-U", "x"]);
  });
});
