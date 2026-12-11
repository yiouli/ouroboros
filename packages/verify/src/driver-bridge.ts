/**
 * The driver bridge (docs/ouroboros/implementation.md, section 12.5): what lets an agent in
 * another process act and observe through the drivers of the run that started it. The `agent`
 * runner opens it for its run; the MCP server the agent is given, `ob-engine cases drivers-mcp`,
 * connects to it and offers what it offers as tools. So every action and observation the agent
 * makes goes through a driver, against the run's own target, and is kept with the time the driver
 * read it, as a timeline keeps its observations.
 *
 * Each driver gives two tools, `<driver>_act` and `<driver>_observe`, one alone for a driver that
 * says it offers one side. A tool takes `step`, the id of the case's step the call serves, and
 * `call`, the driver's call. A call that names no step of the case, or a driver the case does not
 * list, is answered as an error and never reaches a driver.
 *
 * The bridge listens on a Unix socket and speaks one JSON object per line: `{ id, method: "tools" }`
 * and `{ id, method: "call", name, arguments }`, each answered `{ id, result }`. The file
 * `drivers-bridge.json` in the run's folder names the socket.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Driver, Observation, RunContext, RunEvidence, RunTarget } from "./run.js";

/** The file in a run's folder that names the bridge's socket. */
export const BRIDGE_FILE = "drivers-bridge.json";
/** The longest answer a tool gives back, in characters; a longer result leaves its value out. */
const MAX_ANSWER = 20_000;
/** A Unix socket's path has a short limit, so a run folder with a long path gets its socket in a scratch folder. */
const MAX_SOCKET_PATH = 100;

export interface BridgeTool { name: string; description: string; inputSchema: object }
export interface BridgeAnswer { text: string; isError: boolean }
/** One call an agent made through a driver: the step it served, what the driver saw, and when. */
export interface DriverCall { step: string; driver: string; how: "act" | "observe"; call: unknown; at: string; ok: boolean; seen: string; evidence?: string[] }

export interface DriverBridgeOptions {
  /** The drivers the case lists, by name. */
  drivers: Map<string, Driver>;
  /** The ids of the case's steps. */
  steps: string[];
  target: RunTarget;
  out: RunEvidence;
  ctx: RunContext;
}

const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export class DriverBridge {
  /** Every call so far, in the order the drivers answered. */
  readonly calls: DriverCall[] = [];
  private server: Server | undefined;
  private scratch: string | undefined;
  private readonly sockets = new Set<Socket>();
  private readonly since = new Map<string, number>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly o: DriverBridgeOptions) {}

  tools(): BridgeTool[] {
    const schema = (what: string) => ({
      type: "object", required: ["step", "call"],
      properties: { step: { type: "string", enum: this.o.steps, description: "The id of the step this call serves" }, call: { type: "object", description: what } },
    });
    const out: BridgeTool[] = [];
    for (const d of this.o.drivers.values()) {
      const act = d.about ? d.about.act : `An action of the ${d.name} driver.`;
      const observe = d.about ? d.about.observe : `An observation of the ${d.name} driver.`;
      if (act) out.push({ name: `${d.name}_act`, description: act, inputSchema: schema("The action, as the description says") });
      if (observe) out.push({ name: `${d.name}_observe`, description: observe, inputSchema: schema("What to observe, as the description says") });
    }
    return out;
  }

  /** One tool call, run through its driver once the calls before it have ended. */
  call(name: string, args: unknown): Promise<BridgeAnswer> {
    const next = this.queue.then(() => this.run(name, args));
    this.queue = next.catch(() => {});
    return next;
  }

  private async run(name: string, args: unknown): Promise<BridgeAnswer> {
    const m = /^(.*)_(act|observe)$/.exec(name);
    const driver = m ? this.o.drivers.get(m[1]!) : undefined;
    if (!m || !driver || !this.tools().some((t) => t.name === name)) return { text: `no tool ${name}; the tools are ${this.tools().map((t) => t.name).join(", ")}`, isError: true };
    const how = m[2] as "act" | "observe";
    const step = isMap(args) ? args.step : undefined;
    if (typeof step !== "string" || !this.o.steps.includes(step)) return { text: `step names the step the call serves, and ${JSON.stringify(step)} is no step of this case; the steps are ${this.o.steps.join(", ")}`, isError: true };
    const call = isMap(args) ? args.call : undefined;
    if (!isMap(call)) return { text: "call is a map, the driver's call", isError: true };
    const { ctx, target, out } = this.o;
    if (!this.since.has(step)) this.since.set(step, ctx.clock.now());
    const sctx: RunContext = { ...ctx, step: { id: step, since: this.since.get(step)!, capture: [] } };
    let o: Observation;
    try { o = how === "act" ? await driver.act(call, target, out, sctx) : await driver.observe(call, target, out, sctx); } catch (e) {
      if (ctx.signal.aborted) throw e;
      const seen = `the ${driver.name} driver stopped: ${(e as Error).message}`;
      this.calls.push({ step, driver: driver.name, how, call, at: new Date(ctx.clock.now()).toISOString(), ok: false, seen });
      return { text: seen, isError: true };
    }
    const evidence = (o.evidence ?? []).map((e) => e.path);
    this.calls.push({ step, driver: driver.name, how, call, at: o.at, ok: o.ok, seen: o.seen, ...(evidence.length ? { evidence } : {}) });
    const whole = JSON.stringify({ ok: o.ok, seen: o.seen, at: o.at, ...(o.value !== undefined ? { value: o.value } : {}) });
    return { text: whole.length <= MAX_ANSWER ? whole : JSON.stringify({ ok: o.ok, seen: o.seen.slice(0, MAX_ANSWER / 2), at: o.at, note: "the value was left out: it is too long" }), isError: false };
  }

  /** Starts listening, writes the bridge file into the run's folder, and returns the socket's path. */
  async listen(): Promise<string> {
    let path = join(this.o.out.dir, "drivers.sock");
    if (path.length > MAX_SOCKET_PATH) {
      this.scratch = mkdtempSync(join(tmpdir(), "ob-drivers-"));
      path = join(this.scratch, "s");
    }
    rmSync(path, { force: true });
    const server = createServer((socket) => this.serve(socket));
    this.server = server;
    await new Promise<void>((done, fail) => { server.once("error", fail); server.listen(path, () => done()); });
    writeFileSync(join(this.o.out.dir, BRIDGE_FILE), `${JSON.stringify({ socket: path })}\n`, { mode: 0o600 });
    return path;
  }

  private serve(socket: Socket): void {
    this.sockets.add(socket);
    socket.on("close", () => this.sockets.delete(socket));
    socket.on("error", () => { /* the other side went away */ });
    createInterface({ input: socket }).on("line", (line) => {
      let msg: { id?: unknown; method?: unknown; name?: unknown; arguments?: unknown };
      try { msg = JSON.parse(line) as typeof msg; } catch { return; }
      const answer = (result: unknown) => { if (!socket.destroyed) socket.write(`${JSON.stringify({ id: msg.id, result })}\n`); };
      if (msg.method === "tools") { answer({ tools: this.tools() }); return; }
      if (msg.method === "call") { void this.call(String(msg.name ?? ""), msg.arguments).then(answer, (e) => answer({ text: (e as Error).message, isError: true })); return; }
      answer({ text: `no method ${String(msg.method)}`, isError: true });
    });
  }

  /** Stops listening and removes the socket and the bridge file. */
  async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    for (const socket of this.sockets) socket.destroy();
    if (server) await new Promise<void>((done) => { server.close(() => done()); });
    rmSync(join(this.o.out.dir, BRIDGE_FILE), { force: true });
    rmSync(join(this.o.out.dir, "drivers.sock"), { force: true });
    if (this.scratch) rmSync(this.scratch, { recursive: true, force: true });
  }
}

export interface BridgeClient {
  tools(): Promise<BridgeTool[]>;
  call(name: string, args: unknown): Promise<BridgeAnswer>;
  close(): void;
}

/** Connects to the bridge of the run whose folder this is. Throws when the folder names no bridge, or nothing listens on it. */
export function bridgeClient(runFolder: string): Promise<BridgeClient> {
  let path: string;
  try { path = String((JSON.parse(readFileSync(join(runFolder, BRIDGE_FILE), "utf8")) as { socket?: unknown }).socket ?? ""); } catch { path = ""; }
  if (!path) return Promise.reject(new Error(`${runFolder} holds no ${BRIDGE_FILE}: the run offers its drivers only while its agent runs`));
  return new Promise((done, fail) => {
    const socket = connect(path);
    const waiting = new Map<number, { done: (v: unknown) => void; fail: (e: Error) => void }>();
    let n = 0;
    const ask = (msg: Record<string, unknown>) => new Promise<unknown>((ok, no) => {
      const id = ++n;
      waiting.set(id, { done: ok, fail: no });
      socket.write(`${JSON.stringify({ id, ...msg })}\n`);
    });
    const gone = (e: Error) => { for (const w of waiting.values()) w.fail(e); waiting.clear(); };
    socket.once("error", (e) => { fail(new Error(`the run's drivers do not answer at ${path}: ${e.message}`)); gone(e); });
    socket.on("close", () => gone(new Error("the run closed its drivers")));
    createInterface({ input: socket }).on("line", (line) => {
      let msg: { id?: number; result?: unknown };
      try { msg = JSON.parse(line) as typeof msg; } catch { return; }
      const w = msg.id !== undefined ? waiting.get(msg.id) : undefined;
      if (!w) return;
      waiting.delete(msg.id!);
      w.done(msg.result);
    });
    socket.once("connect", () => done({
      tools: async () => ((await ask({ method: "tools" })) as { tools?: BridgeTool[] }).tools ?? [],
      call: async (name, args) => (await ask({ method: "call", name, arguments: args })) as BridgeAnswer,
      close: () => socket.destroy(),
    }));
  });
}
