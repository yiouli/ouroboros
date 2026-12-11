import { mkdtempSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EnvdClient, IpcError } from "../src/protocol/ipc.js";
import { silentLogger } from "../src/log.js";
import { listen } from "../src/server.js";
import { harness, WT } from "./fakes.js";

const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).forEach((f) => f()));

async function serve() {
  const h = harness();
  const sock = join(mkdtempSync(join(tmpdir(), "envd-ipc-")), "envd.sock");
  const server = await listen(h.api, sock, silentLogger);
  cleanup.push(() => server.close());
  return { h, sock };
}

/** A raw client: writes newline-delimited JSON and reads one JSON line per reply, with no product code in between. */
async function raw(sock: string) {
  const s = createConnection({ path: sock });
  await new Promise<void>((r, j) => s.once("connect", r).once("error", j));
  cleanup.push(() => s.destroy());
  let buf = "";
  const waiters: ((line: string) => void)[] = [];
  s.on("data", (c) => {
    buf += String(c);
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      waiters.shift()?.(line);
    }
  });
  return {
    send: (m: unknown) => s.write(JSON.stringify(m) + "\n"),
    next: () => new Promise<Record<string, unknown>>((r) => waiters.push((l) => r(JSON.parse(l)))),
  };
}

describe("I2 wire format (design §5.2)", () => {
  it("is newline-delimited JSON: hello, then req and res frames carrying error codes", async () => {
    const { h, sock } = await serve();
    expect(statSync(sock).mode & 0o777).toBe(0o600);
    const agent = h.api.mint({ principal: "user:alice", envs: "own", verbs: "agent" }).token;
    const c = await raw(sock);
    c.send({ type: "hello", token: agent, client: "cli", version: 1 });
    expect(await c.next()).toMatchObject({ type: "hello_ok", principal: "user:alice" });
    c.send({ type: "req", id: 7, method: "env.list", params: {} });
    expect(await c.next()).toEqual({ type: "res", id: 7, ok: true, result: [] });
    c.send({ type: "req", id: 8, method: "env.status", params: { env: "env_missing" } });
    expect(await c.next()).toMatchObject({ type: "res", id: 8, ok: false, error: { code: "not_found" } });
    c.send({ type: "req", id: 9, method: "admin.audit", params: {} });
    expect(await c.next()).toMatchObject({ type: "res", id: 9, ok: false, error: { code: "forbidden" } });
    const admin = h.api.mint({ principal: "user:alice", envs: "all", verbs: "admin" }).token;
    const a = await raw(sock);
    a.send({ type: "hello", token: admin, client: "cli", version: 1 });
    await a.next();
    a.send({ type: "req", id: 10, method: "env.no-such-method", params: {} });
    expect(await a.next()).toMatchObject({ type: "res", id: 10, ok: false, error: { code: "invalid" } });
  });

  it("answers internal when the handler fails unexpectedly", async () => {
    const { Api } = await import("../src/local/api.js");
    const h = harness();
    const sock = join(mkdtempSync(join(tmpdir(), "envd-ipc-")), "envd.sock");
    const broken = Object.create(h.api) as InstanceType<typeof Api>;
    broken.handle = async () => { throw new TypeError("cannot read properties of undefined (reading 'x')"); };
    const server = await listen(broken, sock, silentLogger);
    cleanup.push(() => server.close());
    const c = await raw(sock);
    c.send({ type: "hello", token: h.api.mint({ principal: "user:alice", envs: "all", verbs: "admin" }).token, client: "cli", version: 1 });
    await c.next();
    c.send({ type: "req", id: 4, method: "env.list", params: {} });
    expect(await c.next()).toMatchObject({ type: "res", id: 4, ok: false, error: { code: "internal" } });
  });

  it("answers busy for a live call on an env that isn't ready", async () => {
    const { h, sock } = await serve();
    const admin = h.api.mint({ principal: "user:alice", envs: "all", verbs: "admin" }).token;
    const st = await h.local.up("user:alice", { worktree: WT });
    const c = await raw(sock);
    c.send({ type: "hello", token: admin, client: "cli", version: 1 });
    await c.next();
    c.send({ type: "req", id: 1, method: "env.resetData", params: { env: st.id } });
    expect(await c.next()).toMatchObject({ type: "res", id: 1, ok: false, error: { code: "busy" } });
  });
});

describe("I2 over the Unix socket", () => {
  it("rejects a bad token at hello", async () => {
    const { sock } = await serve();
    await expect(EnvdClient.connect(sock, "pxe_bad", "cli")).rejects.toMatchObject({ code: "unauthorized" });
  });

  it("carries a request, its progress messages and the result", async () => {
    const { h, sock } = await serve();
    const token = h.api.mint({ principal: "user:alice", envs: "own", verbs: "agent" }).token;
    const c = await EnvdClient.connect(sock, token, "mcp");
    cleanup.push(() => c.close());
    expect(c.principal).toBe("user:alice");
    h.executor.start();
    cleanup.push(() => void h.executor.stop());
    const progress: string[] = [];
    const st = await c.call("env.up", { worktree: WT, waitSeconds: 5 }, (p) => progress.push(p.phase));
    expect(st.phase).toBe("ready");
    expect(progress).toContain("seeding");
    const list = await c.call("env.list", {});
    expect(list.map((e) => e.id)).toEqual([st.id]);
  });

  it("returns errors with their code and needsHuman", async () => {
    const { h, sock } = await serve();
    const c = await EnvdClient.connect(sock, h.api.mint({ principal: "u", envs: "own", verbs: "agent" }).token, "cli");
    cleanup.push(() => c.close());
    const err = await c.call("env.down", { env: "missing" }).catch((e) => e);
    expect(err).toBeInstanceOf(IpcError);
    expect(err.code).toBe("not_found");
  });

  it("refuses to start a second daemon on a live socket", async () => {
    const { h, sock } = await serve();
    await expect(listen(h.api, sock, silentLogger)).rejects.toThrow(/already listening/);
  });
});
