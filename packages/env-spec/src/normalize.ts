import { parseDuration } from "./duration.js";
import type {
  BuildRule, Claims, CloudSpec, DataSpec, ExpectSpec, ExposeRule, Finding, Footprint, HttpRequestSpec, ProbeSpec,
  RuntimeKind, ScenarioSpec, SecretSpec, ServiceCommand, VerifySpec, XEnv,
} from "./types.js";
import { RUNTIME_KINDS } from "./types.js";

/** The spec's claims: the runner and each built service's builder, leaving out any that states nothing. */
export function claimsOf(x: XEnv): Claims {
  const stated = (f: Footprint | undefined): Footprint | undefined => {
    const set = Object.fromEntries(Object.entries(f ?? {}).filter(([, v]) => v !== undefined));
    return Object.keys(set).length ? set : undefined;
  };
  const runner = stated(x.runtime.resources);
  const builds = Object.fromEntries(Object.entries(x.build).flatMap(([svc, b]) => { const f = stated(b.resources); return f ? [[svc, f]] : []; }));
  return { ...(runner ? { runner } : {}), ...(Object.keys(builds).length ? { builds } : {}) };
}

export const DEFAULT_SYNC_EXCLUDE = [
  ".git/", "node_modules/", ".pnpm-store/", "dist/", ".next/", ".turbo/", "coverage/", "*.tsbuildinfo",
];
export const PROJECT_RE = /^[a-z][a-z0-9-]{0,30}$/;
export const ROUTE_RE = /^[a-z0-9]([a-z0-9-]{0,18}[a-z0-9])?$/;
const SECRET_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const HOUR = 3_600_000;

/**
 * Applies defaults to a raw `x-env` block and records schema problems as findings instead of
 * throwing, so `check()` can report every problem at once. Unknown values fall back to defaults.
 */
export function normalize(raw: unknown): { xenv: XEnv; findings: Finding[] } {
  const findings: Finding[] = [];
  const r = new Reader(findings);
  const x = r.obj(raw, "x-env");

  if (x.version !== 1) r.err("x-env.version", "schema.version", `version must be 1, got ${JSON.stringify(x.version)}`);
  const project = typeof x.project === "string" ? x.project : "";
  if (!PROJECT_RE.test(project)) r.err("x-env.project", "schema.project", "project must match ^[a-z][a-z0-9-]{0,30}$");

  const rt = r.obj(x.runtime, "x-env.runtime");
  const footprint = (v: unknown, p: string): Footprint => {
    const o = r.obj(v, p);
    return { cpus: r.optNum(o.cpus, `${p}.cpus`), memoryGb: r.optNum(o.memory_gb, `${p}.memory_gb`), diskGb: r.optNum(o.disk_gb, `${p}.disk_gb`) };
  };
  const runtime: XEnv["runtime"] = {
    default: r.oneOf(rt.default, RUNTIME_KINDS, "local-compose", "x-env.runtime.default") as RuntimeKind,
    resources: footprint(rt.resources, "x-env.runtime.resources"),
  };

  const comp = r.obj(x.compose, "x-env.compose");
  const compose = { files: r.strs(comp.files, "x-env.compose.files"), profiles: r.strs(comp.profiles, "x-env.compose.profiles") };

  const sy = r.obj(x.sync, "x-env.sync");
  const sync = {
    exclude: sy.exclude === undefined ? [...DEFAULT_SYNC_EXCLUDE] : r.strs(sy.exclude, "x-env.sync.exclude"),
    shipIgnored: r.strs(sy.ship_ignored, "x-env.sync.ship_ignored"),
  };

  const expose: Record<string, ExposeRule> = {};
  for (const [name, v] of Object.entries(r.obj(x.expose, "x-env.expose"))) {
    const p = `x-env.expose.${name}`;
    if (!ROUTE_RE.test(name)) r.err(p, "schema.route_name", "route names must be DNS labels of at most 20 characters");
    const e = r.obj(v, p);
    expose[name] = {
      service: r.str(e.service, `${p}.service`),
      port: r.port(e.port, `${p}.port`),
      kind: r.oneOf(e.kind, ["http", "tcp"], "http", `${p}.kind`) as ExposeRule["kind"],
      websocket: r.bool(e.websocket, false, `${p}.websocket`),
      mode: r.oneOf(e.mode, ["subdomain", "port"], "subdomain", `${p}.mode`) as ExposeRule["mode"],
      public: r.bool(e.public, false, `${p}.public`),
    };
    if (expose[name].public && expose[name].kind === "tcp") r.err(`${p}.public`, "schema.public_tcp", "a tcp route can't be public; only http routes get internet addresses");
  }

  const pub = r.obj(x.public, "x-env.public");
  const publicSpec = { provider: r.oneOf(pub.provider, ["pixie", "none"], "none", "x-env.public.provider") as XEnv["public"]["provider"] };

  const build: Record<string, BuildRule> = {};
  for (const [svc, v] of Object.entries(r.obj(x.build, "x-env.build"))) {
    const p = `x-env.build.${svc}`;
    const b = r.obj(v, p);
    build[svc] = { paths: r.strs(b.paths, `${p}.paths`) };
    if (b.share_with !== undefined) build[svc].shareWith = r.str(b.share_with, `${p}.share_with`);
    if (b.resources !== undefined) build[svc].resources = footprint(b.resources, `${p}.resources`);
  }

  const data: Record<string, DataSpec> = {};
  for (const [name, v] of Object.entries(r.obj(x.data, "x-env.data"))) {
    const p = `x-env.data.${name}`;
    const d = r.obj(v, p);
    const provider = r.oneOf(d.provider, ["migrate", "pg-template"], "", `${p}.provider`) as DataSpec["provider"];
    const spec: DataSpec = {
      name, provider,
      seed: r.strs(d.seed, `${p}.seed`).map((s, i) => r.svcCmd(s, `${p}.seed[${i}]`)),
      resetVolumes: r.strs(d.reset_volumes, `${p}.reset_volumes`),
    };
    for (const [k, yamlKey] of [["migrateService", "migrate_service"], ["template", "template"], ["templateVersion", "template_version"], ["db", "db"], ["server", "server"]] as const) {
      if (d[yamlKey] !== undefined) spec[k] = r.str(d[yamlKey], `${p}.${yamlKey}`);
    }
    if (provider === "pg-template") {
      for (const req of ["template", "template_version", "db", "server"]) {
        if (d[req] === undefined) r.err(`${p}.${req}`, "schema.required", `${req} is required for provider pg-template`);
      }
    }
    data[name] = spec;
  }

  const cloud: Record<string, CloudSpec> = {};
  for (const [name, v] of Object.entries(r.obj(x.cloud, "x-env.cloud"))) {
    const p = `x-env.cloud.${name}`;
    const c = r.obj(v, p);
    cloud[name] = {
      name,
      mode: r.oneOf(c.mode, ["localstack"], "localstack", `${p}.mode`) as "localstack",
      service: r.str(c.service, `${p}.service`),
      init: r.strs(c.init, `${p}.init`),
    };
  }

  const secrets: Record<string, SecretSpec> = {};
  for (const [name, v] of Object.entries(r.obj(x.secrets, "x-env.secrets"))) {
    const p = `x-env.secrets.${name}`;
    if (!SECRET_NAME_RE.test(name)) r.err(p, "schema.secret_name", "secret names must be valid environment variable names");
    const s = r.obj(v, p);
    const targets = typeof s.target === "string" ? [s.target] : r.strs(s.target, `${p}.target`);
    if (targets.length === 0) r.err(`${p}.target`, "schema.required", "target is required");
    secrets[name] = { name, targets, required: r.bool(s.required, true, `${p}.required`), asEnv: r.bool(s.as_env, false, `${p}.as_env`) };
  }

  const hk = r.obj(x.hooks, "x-env.hooks");
  const hooks = { afterUp: r.strs(hk.after_up, "x-env.hooks.after_up").map((s, i) => r.svcCmd(s, `x-env.hooks.after_up[${i}]`)) };

  const rd = r.obj(x.ready, "x-env.ready");
  const probes: ProbeSpec[] = r.arr(rd.probes, "x-env.ready.probes").map((pv, i) => {
    const p = `x-env.ready.probes[${i}]`;
    const o = r.obj(pv, p);
    return { route: r.str(o.route, `${p}.route`), path: r.str(o.path, `${p}.path`), expect: r.codes(o.expect, `${p}.expect`) };
  });
  const exposedServices = [...new Set(Object.values(expose).map((e) => e.service))];
  const ready = {
    completed: r.strs(rd.completed, "x-env.ready.completed"),
    healthy: rd.healthy === undefined ? exposedServices : r.strs(rd.healthy, "x-env.ready.healthy"),
    probes,
    timeoutMs: r.dur(rd.timeout, 45 * 60_000, "x-env.ready.timeout"),
  };

  const lc = r.obj(x.lifecycle, "x-env.lifecycle");
  const lifecycle = {
    idleTtlMs: r.dur(lc.idle_ttl, 15 * 60_000, "x-env.lifecycle.idle_ttl"),
    maxTtlMs: r.dur(lc.max_ttl, 72 * HOUR, "x-env.lifecycle.max_ttl"),
    onIdle: r.oneOf(lc.on_idle, ["sleep", "destroy"], "sleep", "x-env.lifecycle.on_idle") as "sleep" | "destroy",
    onMax: r.oneOf(lc.on_max, ["sleep", "destroy"], "destroy", "x-env.lifecycle.on_max") as "sleep" | "destroy",
    wakeOnRequest: r.bool(lc.wake_on_request, false, "x-env.lifecycle.wake_on_request"),
  };

  const verify = normalizeVerify(r, r.obj(x.verify, "x-env.verify"));
  r.unknownFields();

  return {
    xenv: { version: 1, project, runtime, compose, sync, expose, public: publicSpec, build, data, cloud, secrets, hooks, ready, lifecycle, verify },
    findings,
  };
}

function normalizeVerify(r: Reader, v: Record<string, unknown>): VerifySpec {
  const out: VerifySpec = { scenarios: {} };
  if (v.db_diff !== undefined) {
    const d = r.obj(v.db_diff, "x-env.verify.db_diff");
    out.dbDiff = {
      service: r.str(d.service, "x-env.verify.db_diff.service"),
      database: r.str(d.database, "x-env.verify.db_diff.database"),
      tables: r.strs(d.tables, "x-env.verify.db_diff.tables"),
      ignoreColumns: r.strs(d.ignore_columns, "x-env.verify.db_diff.ignore_columns"),
      maxRows: d.max_rows === undefined ? 1000 : r.int(d.max_rows, "x-env.verify.db_diff.max_rows"),
    };
  }
  for (const [name, sv] of Object.entries(r.obj(v.scenarios, "x-env.verify.scenarios"))) {
    const p = `x-env.verify.scenarios.${name}`;
    const s = r.obj(sv, p);
    const runner = r.oneOf(s.runner, ["playwright", "http", "command"], "", `${p}.runner`) as ScenarioSpec["runner"];
    const sc: ScenarioSpec = {
      name, runner,
      resetData: r.bool(s.reset_data, false, `${p}.reset_data`),
      gate: r.bool(s.gate, false, `${p}.gate`),
      retries: s.retries === undefined ? 1 : r.int(s.retries, `${p}.retries`),
      expect: r.arr(s.expect, `${p}.expect`).map((e, i) => normalizeExpect(r, e, `${p}.expect[${i}]`)),
    };
    if (s.spec !== undefined) sc.spec = r.str(s.spec, `${p}.spec`);
    if (s.service !== undefined) sc.service = r.str(s.service, `${p}.service`);
    if (s.argv !== undefined) sc.argv = r.strs(s.argv, `${p}.argv`);
    if (s.requests !== undefined) {
      sc.requests = r.arr(s.requests, `${p}.requests`).map((q, i): HttpRequestSpec => {
        const qp = `${p}.requests[${i}]`;
        const o = r.obj(q, qp);
        const req: HttpRequestSpec = {
          route: r.str(o.route, `${qp}.route`),
          method: o.method === undefined ? "GET" : r.str(o.method, `${qp}.method`).toUpperCase(),
          path: r.str(o.path, `${qp}.path`),
          expect: o.expect === undefined ? [200] : r.codes(o.expect, `${qp}.expect`),
        };
        if (o.body !== undefined) req.body = o.body;
        return req;
      });
    }
    if (runner === "playwright" && !sc.spec) r.err(`${p}.spec`, "schema.required", "playwright scenarios need spec");
    if (runner === "command" && (!sc.service || !sc.argv?.length)) r.err(p, "schema.required", "command scenarios need service and argv");
    if (runner === "http" && !sc.requests?.length) r.err(`${p}.requests`, "schema.required", "http scenarios need requests");
    out.scenarios[name] = sc;
  }
  return out;
}

function normalizeExpect(r: Reader, v: unknown, p: string): ExpectSpec {
  const o = r.obj(v, p);
  const withinMs = r.dur(o.within, 30_000, `${p}.within`);
  if (typeof o.sql === "string") {
    const e: ExpectSpec = { kind: "sql", sql: o.sql, equals: o.equals, withinMs };
    if (o.service !== undefined) e.service = r.str(o.service, `${p}.service`);
    if (o.db !== undefined) e.db = r.str(o.db, `${p}.db`);
    return e;
  }
  const e: ExpectSpec = { kind: "http", route: r.str(o.route, `${p}.route`), path: r.str(o.path, `${p}.path`), withinMs };
  if (o.status !== undefined) e.status = r.int(o.status, `${p}.status`);
  if (o.json_path !== undefined) e.jsonPath = r.str(o.json_path, `${p}.json_path`);
  if ("equals" in o) e.equals = o.equals;
  return e;
}

/** Small typed accessors that record a finding and return a default instead of throwing. */
class Reader {
  /** Every map read, with the keys its reader asked for. Listing a dictionary's entries, such as expose's, reads every key. */
  private readonly maps: { path: string; raw: Record<string, unknown>; read: Set<string> }[] = [];

  constructor(private readonly findings: Finding[]) {}

  /** A field no reader asked for is a typo or a field this version doesn't know (design §5.3): an error naming its path. */
  unknownFields(): void {
    for (const m of this.maps) {
      for (const k of Object.keys(m.raw)) if (!m.read.has(k)) this.err(`${m.path}.${k}`, "schema.unknown_field", `unknown field ${k}`);
    }
  }

  err(path: string, rule: string, message: string): void {
    this.findings.push({ level: "error", rule, path, message });
  }

  obj(v: unknown, path: string): Record<string, unknown> {
    if (v === undefined || v === null) return {};
    if (typeof v === "object" && !Array.isArray(v)) {
      const m = { path, raw: v as Record<string, unknown>, read: new Set<string>() };
      this.maps.push(m);
      return new Proxy(m.raw, {
        get: (t, k, r) => (typeof k === "string" && m.read.add(k), Reflect.get(t, k, r)),
        has: (t, k) => (typeof k === "string" && m.read.add(k), Reflect.has(t, k)),
      });
    }
    this.err(path, "schema.type", "expected a map");
    return {};
  }

  arr(v: unknown, path: string): unknown[] {
    if (v === undefined || v === null) return [];
    if (Array.isArray(v)) return v;
    this.err(path, "schema.type", "expected a list");
    return [];
  }

  strs(v: unknown, path: string): string[] {
    return this.arr(v, path).filter((s, i) => {
      if (typeof s === "string") return true;
      this.err(`${path}[${i}]`, "schema.type", "expected a string");
      return false;
    }) as string[];
  }

  str(v: unknown, path: string): string {
    if (typeof v === "string" && v !== "") return v;
    this.err(path, v === undefined ? "schema.required" : "schema.type", v === undefined ? "required" : "expected a non-empty string");
    return "";
  }

  bool(v: unknown, dflt: boolean, path: string): boolean {
    if (v === undefined) return dflt;
    if (typeof v === "boolean") return v;
    this.err(path, "schema.type", "expected true or false");
    return dflt;
  }

  int(v: unknown, path: string): number {
    if (typeof v === "number" && Number.isInteger(v) && v >= 0) return v;
    this.err(path, "schema.type", "expected a non-negative integer");
    return 0;
  }

  optNum(v: unknown, path: string): number | undefined {
    if (v === undefined) return undefined;
    if (typeof v === "number" && v > 0) return v;
    this.err(path, "schema.type", "expected a positive number");
    return undefined;
  }

  port(v: unknown, path: string): number {
    if (typeof v === "number" && Number.isInteger(v) && v > 0 && v < 65536) return v;
    this.err(path, v === undefined ? "schema.required" : "schema.type", "expected a port number");
    return 0;
  }

  codes(v: unknown, path: string): number[] {
    const list = Array.isArray(v) ? v : [v];
    if (list.length > 0 && list.every((c) => typeof c === "number" && c >= 100 && c < 600)) return list as number[];
    this.err(path, "schema.type", "expected an HTTP status code or a list of them");
    return [200];
  }

  dur(v: unknown, dflt: number, path: string): number {
    if (v === undefined) return dflt;
    const ms = parseDuration(v);
    if (ms !== null) return ms;
    this.err(path, "schema.duration", "expected a duration such as 30s, 45m, 4h or 3d");
    return dflt;
  }

  oneOf(v: unknown, allowed: readonly string[], dflt: string, path: string): string {
    if (v === undefined) {
      if (dflt === "") this.err(path, "schema.required", `required: one of ${allowed.join(", ")}`);
      return dflt;
    }
    if (typeof v === "string" && allowed.includes(v)) return v;
    this.err(path, "schema.enum", `expected one of ${allowed.join(", ")}`);
    return dflt;
  }

  svcCmd(s: string, path: string): ServiceCommand {
    const m = /^([A-Za-z0-9][A-Za-z0-9_.-]*):\s*(\S.*)$/.exec(s);
    if (m) return { service: m[1]!, command: m[2]! };
    this.err(path, "schema.command", 'expected "<service>: <command>"');
    return { service: "", command: s };
  }
}
