/**
 * I5 in the relay, the executor's side (design §5.5, §13.2): one stream per call. A call's stream carries its
 * arguments in OPEN and answers `{ result }` or `{ error }` as JSON; logs answer one JSON line per log line; a
 * gateway connection (`upstream`), a tcp route (`forward`) and `ssh` carry raw bytes both ways; a source push
 * carries its pack as the stream's body.
 */
import { spawn } from "node:child_process";
import { connect } from "node:net";
import type { ImageRpc } from "../protocol/jobs.js";
import type { AgentRpc, HostedRpc, RpcTarget, SecretsCall } from "../protocol/live.js";
import type { BuildRequest } from "../protocol/images.js";
import { redact } from "../protocol/redact.js";
import { readAll, type RelayStream } from "./mux.js";
import type { StreamContext } from "./session.js";

export interface LiveServices extends AgentRpc, HostedRpc {
  /** The record's metadata of an env this executor serves, from its own index or I4's directory. */
  target(envId: string): Promise<RpcTarget | null>;
  images?: ImageRpc;
  /** The command that opens an env VM's SSH session on this executor, with the env's key and pinned host key. */
  sshArgv?(envId: string, target: RpcTarget, argv: string[]): Promise<string[]>;
  /**
   * A project's secrets, on an executor that serves several organizations: `value` is the stream's body for a set.
   * Absent on an executor whose operator profile names its projects' secrets.
   */
  secrets?(project: string, call: SecretsCall, value: Buffer | null): Promise<unknown>;
}

/**
 * Exec output and log lines leave through the relay redacted of the project's secret values, which `known` looks up
 * under the key they are stored by: the developer's machine holds none of them to redact with (design §14.5).
 */
export function redactedLive(live: Pick<LiveServices, "exec" | "logs">, known: (project: string) => Promise<string[]>): Pick<LiveServices, "exec" | "logs"> {
  return {
    exec: async (id, t, r) => {
      const values = await known(t.project);
      const out = await live.exec(id, t, r);
      return { ...out, stdout: redact(out.stdout, values), stderr: redact(out.stderr, values) };
    },
    logs: async function* (id, t, r) {
      const values = await known(t.project);
      for await (const l of live.logs(id, t, r)) yield { ...l, line: redact(l.line, values) };
    },
  };
}

const MAX_PUSH = 1 << 30;
/** A secret's value is small; the store's own limit, which is lower, names the size it refuses. */
const MAX_SECRET_BODY = 64 * 1024;

/** The code and message of a thrown error, as the local API's IpcError carries them. */
export function errorBody(e: unknown): { code: string; message: string; needsHuman?: string } {
  const x = e as { code?: unknown; error?: { code?: string; message?: string; needsHuman?: string }; message?: string; needsHuman?: string };
  if (x?.error?.code) return { code: x.error.code === "source_missing" ? "invalid" : "internal", message: x.error.message ?? "", ...(x.error.needsHuman ? { needsHuman: x.error.needsHuman } : {}) };
  const msg = String(x?.message ?? e);
  const m = /^(unauthorized|forbidden|not_found|invalid|busy|internal): ([\s\S]*)$/.exec(msg);
  const code = typeof x?.code === "string" && ["unauthorized", "forbidden", "not_found", "invalid", "busy", "internal"].includes(x.code) ? x.code : m?.[1] ?? "internal";
  return { code, message: m?.[2] ?? msg, ...(x?.needsHuman ? { needsHuman: x.needsHuman } : {}) };
}

/** Answers a JSON call: the result, or the error, then the stream's end. */
async function reply(s: RelayStream, fn: () => Promise<unknown>): Promise<void> {
  let body: unknown;
  try { body = { result: (await fn()) ?? null }; } catch (e) { body = { error: errorBody(e) }; }
  s.end(JSON.stringify(body));
}

const pipeTcp = (s: RelayStream, host: string, port: number) => {
  const sock = connect(port, host);
  sock.on("error", (e) => s.destroy(e));
  s.on("close", () => sock.destroy());
  sock.on("close", () => s.end());
  s.pipe(sock);
  sock.pipe(s);
};

export function serveStream(svc: LiveServices, s: RelayStream, ctx: StreamContext): void {
  void serve(svc, s, ctx).catch((e) => s.destroy(new Error(`${errorBody(e).code}: ${errorBody(e).message}`)));
}

async function serve(svc: LiveServices, s: RelayStream, ctx: StreamContext): Promise<void> {
  const a = (ctx.args ?? {}) as Record<string, unknown>;
  const env = ctx.env;
  const target = env ? await svc.target(env) : null;
  if (env && !target) throw new Error(`not_found: no environment ${env}`);
  const t = target!;
  switch (ctx.verb) {
    case "exec": return reply(s, () => svc.exec(env!, t, a.req as never));
    case "sql": return reply(s, () => svc.sqlDefaults(env!, t));
    case "verifier": return reply(s, () => svc.scenarios(env!, t));
    case "evidence": return reply(s, () => svc.evidence(env!, String(a.runId)));
    case "logs": {
      try {
        for await (const line of svc.logs(env!, t, a.req as never)) {
          if (!s.write(`${JSON.stringify(line)}\n`)) await new Promise((r) => s.once("drain", r));
        }
        s.end();
      } catch (e) {
        s.destroy(new Error(`${errorBody(e).code}: ${errorBody(e).message}`));
      }
      return;
    }
    case "upstream": {
      const up = await svc.upstream(env!, t);
      return pipeTcp(s, up.host, up.port);
    }
    case "forward": {
      const up = await svc.forward(env!, t, String(a.route));
      return pipeTcp(s, up.host, up.port);
    }
    case "ssh": {
      if (!svc.sshArgv) throw new Error("invalid: this executor can't open ssh sessions");
      const [cmd, ...rest] = await svc.sshArgv(env!, t, Array.isArray(a.argv) ? (a.argv as string[]).map(String) : []);
      const child = spawn(cmd!, rest, { stdio: ["pipe", "pipe", "pipe"] });
      s.pipe(child.stdin);
      child.stdout.pipe(s, { end: false });
      child.stderr.pipe(s, { end: false });
      child.on("error", (e) => s.destroy(e));
      child.on("close", (code) => (code ? s.destroy(new Error(`exit ${code}`)) : s.end()));
      s.on("close", () => child.kill());
      return;
    }
    case "source": {
      const project = ctx.project;
      if (a.op === "syncPlan") return reply(s, () => svc.syncPlan(project));
      if (a.op === "known") return reply(s, () => svc.sourceKnown(project, (a.candidates as string[]) ?? []));
      if (a.op === "push") {
        // The body is `u32 length | header JSON | pack`: a header's inline files can be far larger than an OPEN frame.
        const body = await readAll(s, MAX_PUSH);
        return reply(s, async () => {
          const n = body.length >= 4 ? body.readUInt32BE(0) : -1;
          if (n < 0 || 4 + n > body.length) throw new Error("invalid: the push's header is cut short");
          return svc.pushSource(project, JSON.parse(body.subarray(4, 4 + n).toString()) as never, body.subarray(4 + n));
        });
      }
      throw new Error(`invalid: no source call ${String(a.op)}`);
    }
    case "secrets": {
      if (!svc.secrets) throw new Error("invalid: this executor's secrets are set in its operator profile, under projects.<name>.secrets");
      const project = ctx.project;
      const name = String(a.name ?? "");
      if (a.op === "set") {
        // The value is the stream's body, so it is in no argument and so in no audit record.
        const value = await readAll(s, MAX_SECRET_BODY);
        return reply(s, () => svc.secrets!(project, { op: "set", name }, value));
      }
      if (a.op === "list") return reply(s, () => svc.secrets!(project, { op: "list" }, null));
      if (a.op === "remove") return reply(s, () => svc.secrets!(project, { op: "remove", name }, null));
      throw new Error(`invalid: no secrets call ${String(a.op)}`);
    }
    case "images": {
      if (a.op === "pushBuildRequest") {
        const body = await readAll(s, MAX_PUSH);
        return reply(s, async () => svc.pushBuildRequest(String(a.requestHash), JSON.parse(body.toString()) as BuildRequest));
      }
      const im = svc.images;
      if (!im) throw new Error("invalid: this executor has no image builder");
      const p = (a.params ?? []) as unknown;
      switch (a.op) {
        case "buildContent": return reply(s, () => im.buildContent(...(p as [string, string?])));
        case "buildLog": return reply(s, () => im.buildLog(...(p as [string, object, string?])));
        case "imageCheck": return reply(s, () => im.imageCheck(...(p as [string, never[]])));
        case "builderStatus": return reply(s, () => im.builderStatus(...(p as [string, { running: number; queued: number }])));
        case "builderServiceStop": return reply(s, () => im.builderServiceStop(...(p as [string, string, string])));
        case "builderStop": return reply(s, () => im.builderStop(...(p as [string])));
      }
      throw new Error(`invalid: no image call ${String(a.op)}`);
    }
  }
}
