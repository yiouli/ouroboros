/**
 * The local API's I2 handler (design §4.3, §5.2): authenticates each connection's token, checks its scope against
 * every call and audits it with redacted arguments. Control methods go on through I12 and live ones through I5;
 * it alone reads the worktree and the result directories, through LocalOps.
 */
import type { ControlApi, EnvRecord, LocalOps, ProgressFn } from "../protocol/control.js";
import { auditableRequest } from "../protocol/images.js";
import { evidenceSummary, runResult } from "@pixie/verify";
import { IpcError, UP_WAIT_MAX_S, WAIT_MAX_S, SECRET_CALL_MS, within, type Method, type Params, type StepFn } from "../protocol/ipc.js";
import type { AgentRpc } from "../protocol/live.js";
import { redact, redactValue } from "../protocol/redact.js";
import { parseCsv, psqlArgv, readOnlyViolation, sqlScript } from "../protocol/sql.js";
import { allowsEnv, allowsMethod, hashToken, mintToken, type TokenScope, type TokenStore } from "../protocol/tokens.js";
import type { Clock, EnvStatus, LogLine } from "../protocol/types.js";
import type { Logger } from "../log.js";

/** A minted token's lifetime when the caller names none, as `pixie-env mcp-config` uses. */
export const DEFAULT_TOKEN_TTL_HOURS = 72;

export interface ApiDeps {
  /** I12: the control plane, in process self-hosted. */
  control: ControlApi;
  /** The local API's side (design §4.3): the only part that reads a worktree or a result directory. */
  local: LocalOps;
  tokens: TokenStore;
  /** I5: the executor's live operations. */
  rpc: AgentRpc;
  clock: Clock;
  /** env.up calls allowed per principal per minute (design §13). */
  upPerMinute?: number;
  /** Pins a gate scenario's hash in the operator config (`pixie-env verify approve`). */
  approveGate?: (project: string, scenario: string, sha256: string) => Promise<void>;
  /** Starts the pixie.ai client from the connector the config now names (design §9.5). Absent in the client role. */
  publicLogin?: () => Promise<{ connector: string; domain: string }>;
  /** A hosted service's project secrets, set on the project's executor through the relay. Absent self-hosted. */
  secrets?: {
    set(project: string, name: string, value: Uint8Array, step: StepFn): Promise<{ name: string }>;
    list(project: string, step: StepFn): Promise<{ names: string[] }>;
    remove(project: string, name: string, step: StepFn): Promise<{ removed: boolean }>;
  };
  /** envd's log, which records a secret call that ran out of time. */
  log?: Logger;
  /**
   * This machine's gateway, which every env URL a person opens goes through. The control plane builds an env's URLs
   * once, for every machine (a hosted one names port 7480), so each status this API answers names this port instead.
   * Absent when no local gateway listens (a public-tunnel exposer): the URLs then stay as built.
   */
  gateway?: { port: number; domain: string };
}

export type { ProgressFn } from "../protocol/control.js";

const MAX_OUTPUT = 64 * 1024;

export class Api {
  private readonly upCalls = new Map<string, number[]>();

  constructor(private readonly deps: ApiDeps) {}

  /** Checks a token. Throws `unauthorized` for unknown, expired or revoked tokens. */
  /** When a live token expires; null for a token that is unknown, revoked, expired, or has no expiry. */
  tokenExpiry(token: string): number | null {
    const row = this.deps.tokens.tokenByHash(hashToken(token));
    if (!row || row.revoked_at !== null || row.expires_at === null || row.expires_at <= this.deps.clock.now()) return null;
    return row.expires_at;
  }

  /** Revokes one token, such as the CLI token the daemon just replaced. */
  revoke(token: string): void {
    this.deps.tokens.revokeTokenByHash(hashToken(token), this.deps.clock.now());
  }

  authenticate(token: string): TokenScope {
    const row = this.deps.tokens.tokenByHash(hashToken(token));
    const now = this.deps.clock.now();
    if (!row || row.revoked_at !== null || (row.expires_at !== null && row.expires_at <= now)) {
      throw new IpcError("unauthorized", "invalid or expired token");
    }
    return row.scope;
  }

  /** Mints a token directly (daemon bootstrap and tests). Every token has a TTL (design §14.1). */
  mint(scope: TokenScope, ttlHours = DEFAULT_TOKEN_TTL_HOURS): { token: string; id: string; expiresAt: number } {
    if (!(ttlHours > 0)) throw new IpcError("invalid", "a token's TTL must be a positive number of hours");
    const token = mintToken();
    const now = this.deps.clock.now();
    const expiresAt = now + ttlHours * 3_600_000;
    const id = this.deps.tokens.insertToken(hashToken(token), scope, now, expiresAt);
    return { token, id, expiresAt };
  }

  async handle<M extends Method>(scope: TokenScope, method: M, params: Params[M], progress: ProgressFn = () => {}): Promise<unknown> {
    if (!method.startsWith("secret.")) return this.handled(scope, method, params, progress, () => {});
    // A secret call, its audit included, answers or fails within SECRET_CALL_MS, naming the step it was on (GH-3).
    const p = params as Params["secret.set"];
    const project = p.project ?? scope.project ?? "the project";
    let waiting = `asking the control plane where ${project} runs`;
    return within(this.handled(scope, method, params, progress, (s) => { waiting = s; }), SECRET_CALL_MS, () => {
      this.deps.log?.warn("a secret call timed out", { method, project, waiting });
      const late = method === "secret.set" ? ` ${p.name} may still be set: run pixie-env secret list before setting it again.` : " Try again in a minute.";
      return new IpcError("busy", `the hosted service didn't answer within ${SECRET_CALL_MS / 1000} s: envd was ${waiting}.${late}`);
    });
  }

  private async handled(scope: TokenScope, method: Method, params: unknown, progress: ProgressFn, step: StepFn): Promise<unknown> {
    const now = this.deps.clock.now();
    const envRef = (params as { env?: string }).env;
    const env = envRef ? await this.deps.control.find(envRef) ?? undefined : undefined;
    try {
      if (!allowsMethod(scope, method)) throw new IpcError("forbidden", `this token may not call ${method}`);
      if (envRef) {
        if (!env) throw new IpcError("not_found", `no env ${envRef}`);
        if (!allowsEnv(scope, env)) throw new IpcError("forbidden", `env ${env.slug} belongs to another principal`);
        if (method.startsWith("env.")) await this.deps.control.activity([env.id], now);
      }
      const result = await this.dispatch(scope, method, params, env, progress, step);
      step("recording the call in the hosted service's audit log");
      // A run waiting for a lock, or holding it, asks every few seconds: its release is audited, its asks are not.
      if (method === "lock.ask") return result;
      const logged = await this.auditable(method, params);
      await this.audit(now, scope.principal, method, env?.id ?? (result as { id?: string } | null)?.id ?? null, logged.detail, env, logged.paths);
      return result;
    } catch (err) {
      step("recording the call in the hosted service's audit log");
      const logged = await this.auditable(method, params);
      await this.audit(now, scope.principal, method, env?.id ?? null, { params: logged.detail, error: err instanceof Error ? err.message : String(err) }, env, logged.paths);
      // An unexpected error goes to envd's log as well as to the caller: it may quote a command or its output,
      // so the project's secret values are redacted from it here, where they are known (design §14.1).
      throw err instanceof IpcError ? err : redactedError(err, await this.known(env));
    }
  }

  /** The project a call names, else the worktree's own, read from its spec as env_up reads it; checked against the token. */
  private async projectOf(scope: TokenScope, p: { project?: string; worktree?: string }): Promise<string> {
    if (scope.project && p.project && p.project !== scope.project) throw new IpcError("forbidden", `this token is limited to project ${scope.project}`);
    const project = p.project ?? scope.project ?? (await this.deps.local.prepareUp({ ...(p.worktree ? { worktree: p.worktree } : {}) })).project;
    await this.deps.control.resolve({ project });
    return project;
  }

  /** Every call is audited with its arguments redacted here, before they reach the control plane (design §14.1),
   *  and with every worktree path the call named taken out of them and of its error. */
  private async audit(at: number, actor: string, action: string, envId: string | null, detail: unknown, env: EnvRecord | undefined, paths: string[] = []): Promise<void> {
    await this.deps.control.audit({ at, actor, action, envId, detail: withoutPaths(redactValue(detail, await this.known(env)), paths) }).catch(() => {});
  }

  /**
   * A call's params as the audit log keeps them. The control plane never stores a worktree path (design §5.12), so a
   * `worktree` is replaced by the env key the local API indexes it under, as the control plane knows the env, or left
   * out when no env has one. An image build's request keeps its git context, minus inline file content and its
   * localRepo paths.
   */
  private async auditable(method: Method, params: unknown): Promise<{ detail: unknown; paths: string[] }> {
    if (method.startsWith("secret.")) {
      // The audit keeps which secret a call named, and never a value.
      const { value: _value, worktree, ...rest } = (params ?? {}) as { value?: unknown; worktree?: unknown };
      return { detail: rest, paths: typeof worktree === "string" ? [worktree] : [] };
    }
    if (method === "image.build") {
      const r = (params ?? {}) as { context?: unknown; namedContexts?: Record<string, unknown> };
      const repos = [r.context, ...Object.values(r.namedContexts ?? {})]
        .map((c) => (c as { git?: { localRepo?: unknown } } | undefined)?.git?.localRepo)
        .filter((repo): repo is string => typeof repo === "string");
      return { detail: auditableRequest(params), paths: repos };
    }
    const { worktree, ...rest } = (params ?? {}) as { worktree?: unknown; name?: string };
    if (typeof worktree !== "string") return { detail: params, paths: [] };
    const key = await this.deps.local.envKeyFor(worktree, rest.name).catch(() => undefined);
    const top = key ? this.deps.local.worktreeOf(key) : undefined;
    return { detail: { ...rest, ...(key ? { envKey: key } : {}) }, paths: [worktree, ...(top && top !== worktree ? [top] : [])] };
  }

  private async dispatch(scope: TokenScope, method: Method, params: unknown, env: EnvRecord | undefined, progress: ProgressFn, step: StepFn): Promise<unknown> {
    const c = this.deps.control;
    switch (method) {
      case "env.up": {
        const p = params as Params["env.up"];
        this.rateLimit(scope.principal);
        if (scope.project && p.project && p.project !== scope.project) throw new IpcError("forbidden", `this token is limited to project ${scope.project}`);
        // A longer wait is refused, never cut short without a word: env_wait waits on (pixie-env up --wait does).
        if ((p.waitSeconds ?? 0) > UP_WAIT_MAX_S) throw new IpcError("invalid", `waitSeconds is at most ${UP_WAIT_MAX_S}; wait longer with env_wait`);
        const { waitSeconds: _wait, ...req } = p;
        // The local API turns the worktree into metadata; the control plane never sees a path (design §5.12).
        const up = await this.deps.local.prepareUp({ ...req, ...(scope.project && !p.project ? { project: scope.project } : {}) });
        await c.resolve({ project: up.project });
        const existing = await c.findByKey(up.envKey);
        if (existing && !allowsEnv(scope, existing)) throw new IpcError("forbidden", `env ${existing.id} belongs to another principal`);
        const st = this.withWorktree(await c.up(scope.principal, up));
        const wait = p.waitSeconds ?? 0;
        if (wait <= 0) return st;
        // The wait's status is fresh, but a word env_up carried (the budget notice) is the call's, and stays on it.
        const waited = await this.waitFor(st.id, "ready", wait * 1000, progress);
        return st.notice ? { ...waited, notice: st.notice } : waited;
      }
      case "env.wait": {
        const p = params as Params["env.wait"];
        if (p.timeoutSeconds > WAIT_MAX_S) throw new IpcError("invalid", `timeoutSeconds is at most ${WAIT_MAX_S}; call env_wait again to wait longer`);
        return this.waitFor(env!.id, p.until, p.timeoutSeconds * 1000, progress);
      }
      case "env.status": {
        const p = params as Params["env.status"];
        if (env) return this.liveStatus(env);
        const key = p.worktree ? await this.deps.local.envKeyFor(p.worktree) : undefined;
        const found = key ? await c.findByKey(key) : undefined;
        if (!found) throw new IpcError("not_found", "no env for this worktree; run env_up");
        if (!allowsEnv(scope, found)) throw new IpcError("forbidden", "this worktree's env belongs to another principal");
        await c.activity([found.id], this.deps.clock.now());
        return this.liveStatus(found);
      }
      case "env.list":
        return Promise.all((await c.list()).filter((e) => allowsEnv(scope, e)).map(async (e) => this.withWorktree(await c.status(e.id))));
      case "env.logs": {
        const p = params as Params["env.logs"];
        return { lines: await this.logs(env!, p) };
      }
      case "env.exec": {
        const p = params as Params["env.exec"];
        mustBeAwake(env!, "exec");
        const r = await this.deps.rpc.exec(env!.id, env!.target, {
          service: p.service, argv: p.argv, timeoutMs: Math.min(p.timeoutSeconds ?? 120, 1800) * 1000,
        });
        const known = await this.known(env);
        return { code: r.code, stdout: cap(redact(r.stdout, known)), stderr: cap(redact(r.stderr, known)), truncated: r.truncated || r.stdout.length > MAX_OUTPUT || r.stderr.length > MAX_OUTPUT };
      }
      case "env.forward": {
        const p = params as Params["env.forward"];
        const up = await this.deps.rpc.forward(env!.id, env!.target, p.route).catch((err) => {
          throw new IpcError("invalid", (err as Error).message);
        });
        return { route: p.route, host: up.host, port: up.port };
      }
      case "env.sql":
        return this.sql(env!, params as Params["env.sql"]);
      case "env.rebuild":
        // A forced build, then the normal start and seed; the result carries the new digests (design §6.2).
        return this.waitFor(env!.id, "ready", 30 * 60_000, progress, (await c.rebuild(env!.id, (params as Params["env.rebuild"]).services)).generation);
      case "env.resetData":
        return c.resetData(env!.id);
      case "env.sleep":
        return c.sleep(env!.id);
      case "env.down":
        return c.down(env!.id);
      case "env.extend":
        return c.extend(env!.id, (params as Params["env.extend"]).hours);
      case "admin.retry":
        return c.admin({ op: "retry", env: env!.id });
      case "admin.keep":
        return c.admin({ op: "keep", env: env!.id, keep: (params as Params["admin.keep"]).keep });
      case "admin.tokenMint": {
        const p = params as Params["admin.tokenMint"];
        return this.mint(p.scope, p.ttlHours);
      }
      case "admin.release":
        return c.admin({ op: "release", principal: (params as Params["admin.release"]).principal });
      case "admin.audit": {
        const p = params as Params["admin.audit"];
        return c.admin({ op: "audit", ...(p.env ? { env: p.env } : {}), ...(p.limit ? { limit: p.limit } : {}) });
      }
      case "admin.usage":
        return c.admin({ op: "usage", sinceMs: (params as Params["admin.usage"]).sinceMs ?? 7 * 86_400_000 });
      case "secret.set":
      case "secret.list":
      case "secret.remove": {
        const p = params as Params["secret.set"] & Params["secret.list"];
        const secrets = this.deps.secrets;
        if (!secrets) throw new IpcError("invalid", "secrets are set through envd only on a hosted service; here they are refs in ~/.pixie-env/config.yaml, under projects.<name>.secrets");
        const project = await this.projectOf(scope, p);
        if (method === "secret.list") return { project, names: (await secrets.list(project, step)).names };
        if (method === "secret.remove") return { project, name: p.name, removed: (await secrets.remove(project, p.name, step)).removed };
        await secrets.set(project, p.name, Buffer.from(p.value, "base64"), step);
        return { project, name: p.name };
      }
      case "lock.ask":
      case "lock.release": {
        const p = params as Params["lock.ask"];
        const project = await this.projectOf(scope, p);
        if (method === "lock.release") {
          await c.unlock({ project, name: p.name, holder: p.holder });
          return { project };
        }
        return { project, ...(await c.lock({ project, name: p.name, holder: p.holder, machine: p.machine })) };
      }
      case "verifier.run": {
        const p = params as Params["verifier.run"];
        const treeId = await this.deps.local.currentTree(env!.envKey, env!.shipIgnored);
        const run = await c.verify({ env: env!.id, treeId, ...(p.scenario ? { scenario: p.scenario } : {}), ...(p.gates ? { gates: true } : {}), ...(p.all ? { all: true } : {}), ...(p.report !== undefined ? { report: p.report } : {}) });
        // The control plane keeps the run id and verdicts; the verifier builds the rest from the run's result directory.
        await this.deps.local.fetchEvidence?.(run.runId, env!);
        const m = this.deps.local.evidenceManifest(run.runId);
        if (!m) throw new IpcError("internal", `verify run ${run.runId} left no result directory`);
        return runResult(m as never, this.deps.local.bundlePath(run.runId), run.statuses);
      }
      case "verifier.list":
        return { scenarios: await c.scenarios(env!.id) };
      case "verifier.evidence": {
        const runId = (params as Params["verifier.evidence"]).run_id;
        if (!/^vr_[0-9T]{15}_[0-9a-f]{6}$/.test(runId ?? "")) throw new IpcError("invalid", "run_id must be the runId verify_run returned, like vr_20260101T120000_abc123");
        // Whose run it is comes from the control plane's record of it, never from the result directory.
        const run = await c.verifyRun(runId);
        const owner = run ? await c.find(run.envId) : null;
        if (owner && allowsEnv(scope, owner) && !this.deps.local.evidenceManifest(runId)) await this.deps.local.fetchEvidence?.(runId, owner).catch(() => {});
        const manifest = this.deps.local.evidenceManifest(runId);
        if (!run || !manifest) throw new IpcError("not_found", `no evidence bundle ${runId}`);
        if (!owner || !allowsEnv(scope, owner)) throw new IpcError("forbidden", `evidence ${runId} belongs to another principal's env`);
        return evidenceSummary(manifest as never, this.deps.local.bundlePath(runId));
      }
      case "admin.publicLogin":
        if (!this.deps.publicLogin) throw new IpcError("invalid", "this envd can't serve public addresses: it runs in hosted mode, which gets them from its executor");
        return this.deps.publicLogin();
      case "admin.verifyApprove": {
        const p = params as Params["admin.verifyApprove"];
        if (!this.deps.approveGate) throw new IpcError("invalid", "this envd cannot write the operator config");
        const sha = await this.deps.local.gateHash(p.project, p.scenario, p.worktree);
        await this.deps.approveGate(p.project, p.scenario, sha);
        return { specSha256: sha };
      }
      case "admin.reap":
        return c.admin({ op: "reap" });
      case "image.resolve": case "image.build": case "image.wait": case "image.status": case "image.logs": case "image.cancel": case "image.list":
      case "builder.status": case "admin.builderStop": case "admin.builderServiceStop": case "admin.imageAdopt":
        return c.image(scope, method, params, (m) => progress("building", m));
      default:
        throw new IpcError("invalid", `${method} is not available in this envd yet`);
    }
  }

  /** Waits until the env reaches `until`, fails, or the timeout passes. Returns the status either way. */
  async waitFor(envId: string, until: Parameters<ControlApi["wait"]>[1], timeoutMs: number, progress: ProgressFn, served = 0) {
    return this.withWorktree(await this.deps.control.wait(envId, until, timeoutMs, progress, served)) as EnvStatus & { events: { at: number; msg: string }[] };
  }

  /** `env_sql` (design §5.1): psql in the env's Postgres, in a read-only transaction unless `write`. */
  private async sql(env: EnvRecord, p: Params["env.sql"]): Promise<{ columns: string[]; rows: string[][]; truncated: boolean }> {
    mustBeAwake(env, "sql");
    const d = p.service && p.db ? {} : await this.deps.rpc.sqlDefaults(env.id, env.target);
    const service = p.service ?? d.service;
    if (!service) throw new IpcError("invalid", "name the database service: the spec has no verify.db_diff.service or pg-template server");
    const db = p.db ?? d.db ?? "postgres";
    const why = p.write ? null : readOnlyViolation(p.query);
    if (why) throw new IpcError("invalid", why);
    const r = await this.deps.rpc.exec(env.id, env.target, { service, argv: psqlArgv(db), stdin: sqlScript(p.query, p.write ?? false), timeoutMs: 120_000 });
    const known = await this.known(env);
    if (r.code !== 0) throw new IpcError("invalid", redact(r.stderr.trim() || `psql exited ${r.code}`, known));
    const [columns = [], ...rows] = parseCsv(r.stdout);
    const MAX = 1000;
    return { columns, rows: rows.slice(0, MAX).map((row) => row.map((v) => redact(v, known))), truncated: rows.length > MAX || r.truncated };
  }

  private async logs(env: EnvRecord, p: Params["env.logs"]): Promise<LogLine[]> {
    const tail = Math.min(p.tail ?? 200, 2000);
    const lines: LogLine[] = [];
    // Redacted by the project's resolved secret values too, not only by secret shapes (design §14.1).
    const known = await this.known(env);
    for await (const l of this.deps.rpc.logs(env.id, env.target, { ...(p.service ? { service: p.service } : {}), ...(p.since ? { since: p.since } : {}), tail })) {
      if (p.grep && !l.line.includes(p.grep)) continue;
      lines.push({ ...l, line: redact(l.line, known) });
    }
    return lines.slice(-tail);
  }

  /** The env's project's secret values, which the audit redacts: an agent may pass one in a command. */
  private async known(env: EnvRecord | undefined): Promise<string[]> {
    return env ? this.deps.local.secretValues(env.project).catch(() => []) : [];
  }

  /** env_status with `behind` against the tree the worktree holds now, which only the local API can read. */
  private async liveStatus(env: EnvRecord): Promise<EnvStatus> {
    if (env.phase === "destroyed") return this.withWorktree(await this.deps.control.status(env.id));
    const tree = await this.deps.local.currentTree(env.envKey, env.shipIgnored);
    return this.withWorktree(await this.deps.control.status(env.id, tree ?? undefined));
  }

  /** The worktree an env's status names, from the local API's index, and its URLs at this machine's gateway. */
  private withWorktree<S extends EnvStatus>(st: S): S {
    return {
      ...st, worktree: st.envKey ? this.deps.local.worktreeOf(st.envKey) ?? null : null,
      ...(this.deps.gateway && st.urls ? { urls: atGateway(st.urls, this.deps.gateway) } : {}),
      ...(st.verified ? { verified: { ...st.verified, bundlePath: this.deps.local.bundlePath(st.verified.runId) } } : {}),
    };
  }

  private rateLimit(principal: string): void {
    const limit = this.deps.upPerMinute ?? 30;
    const now = this.deps.clock.now();
    const recent = (this.upCalls.get(principal) ?? []).filter((t) => t > now - 60_000);
    if (recent.length >= limit) throw new IpcError("busy", `env.up is limited to ${limit} calls a minute`);
    recent.push(now);
    this.upCalls.set(principal, recent);
  }
}

/**
 * A command runs only in an env whose host is up (GH-602). A sleeping env's VM or containers are stopped: the command
 * can't run there, and an answer such as exit 0 would say it did. A refusal says so and how to wake it.
 */
function mustBeAwake(env: EnvRecord, verb: "exec" | "sql"): void {
  if (env.phase === "sleeping") throw new IpcError("invalid", `env ${env.slug} is sleeping, so ${verb} can't run in it; wake it with env_up (pixie-env up) first`);
  if (env.phase === "waking") throw new IpcError("invalid", `env ${env.slug} is waking, so ${verb} can't run in it yet; wait for it with env_wait (pixie-env wait)`);
}

/** Env URLs under the gateway's domain, at the gateway's port; any other URL as it is. */
export function atGateway(urls: Record<string, string>, gateway: { port: number; domain: string }): Record<string, string> {
  const suffix = `.${gateway.domain}`.toLowerCase();
  return Object.fromEntries(Object.entries(urls).map(([route, url]) => {
    const m = /^(http:\/\/)([^/:?#]+)(:\d+)?/i.exec(url);
    if (!m || !m[2]!.toLowerCase().endsWith(suffix)) return [route, url];
    return [route, `${m[1]}${m[2]}:${gateway.port}${url.slice(m[0].length)}`];
  }));
}

/** A copy of an unexpected error with known secret values and secret shapes redacted from its message and stack. */
function redactedError(err: unknown, known: string[]): Error {
  const src = err instanceof Error ? err : new Error(String(err));
  const out = new Error(redact(src.message, known));
  out.name = src.name;
  if (src.stack !== undefined) out.stack = redact(src.stack, known);
  return out;
}

function cap(s: string): string {
  return s.length > MAX_OUTPUT ? s.slice(-MAX_OUTPUT) : s;
}

/** Replaces each path in a JSON value's strings, such as an error that quotes a spec file's path, by `<worktree>`. */
function withoutPaths(v: unknown, paths: string[]): unknown {
  const sorted = paths.filter((p) => p.length > 1).sort((a, b) => b.length - a.length);
  if (sorted.length === 0) return v;
  const walk = (x: unknown): unknown => {
    if (typeof x === "string") return sorted.reduce((s, p) => s.split(p).join("<worktree>"), x);
    if (Array.isArray(x)) return x.map(walk);
    if (x && typeof x === "object") return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, walk(y)]));
    return x;
  };
  return walk(v);
}
