import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CHECK_IN_MS, HttpControl, startCheckIns } from "../src/local/http-control.js";

/** A stand-in control plane that answers each POST from a table and records what it was sent. */
async function fakePlane(answer: (path: string, body: { args: unknown[] }) => { status: number; body: unknown }) {
  const seen: { path: string; auth: string | undefined; body: { args: unknown[] } }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      seen.push({ path: req.url!, auth: req.headers.authorization, body });
      const a = answer(req.url!, body);
      res.writeHead(a.status, { "content-type": "application/json" }).end(JSON.stringify(a.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, close: () => new Promise((r) => server.close(r)) };
}

describe("I12 over HTTP for the client role (CLD-10)", () => {
  afterEach(() => vi.useRealTimers());

  it("calls POST /v1/<method> with the arguments as JSON and the session as a Bearer token, and returns the result (CLD-10)", async () => {
    const p = await fakePlane((path) => ({ status: 200, body: { result: path === "/v1/status" ? { id: "env_1", phase: "ready" } : null } }));
    const c = new HttpControl({ url: p.url, session: async () => "pxs_s1" });
    expect(await c.status("env_1", "tree-1")).toEqual({ id: "env_1", phase: "ready" });
    await c.up("user:ada", { project: "shop", envKey: "k", slug: "s", branch: "b", runtime: "ec2", source: { treeId: "t", headSha: "h", dirty: false }, specDigest: "d" });
    await c.checkIn(42);
    expect(p.seen).toEqual([
      { path: "/v1/status", auth: "Bearer pxs_s1", body: { args: ["env_1", "tree-1"] } },
      { path: "/v1/up", auth: "Bearer pxs_s1", body: { args: ["user:ada", expect.objectContaining({ project: "shop", envKey: "k" })] } },
      { path: "/v1/checkIn", auth: "Bearer pxs_s1", body: { args: [42] } },
    ]);
    await p.close();
  });

  it("waits past the control plane's 5-minute cap on one wait call, in slices, until the env reaches the phase or the caller's timeout (CLD-10)", async () => {
    let n = 0;
    const p = await fakePlane((path) => {
      if (path !== "/v1/wait") return { status: 200, body: { result: null } };
      n++;
      return { status: 200, body: { result: { id: "env_1", phase: n < 3 ? "provisioning" : "ready", servedGeneration: n < 3 ? 0 : 1, events: [{ at: n, msg: `slice ${n}` }] } } };
    });
    const c = new HttpControl({ url: p.url, session: async () => "pxs_s1" });
    const r = await c.wait("env_1", "ready", 40 * 60_000, undefined, 1);
    expect(r).toMatchObject({ phase: "ready", servedGeneration: 1 });
    expect(r.events.map((e) => e.msg)).toEqual(["slice 1", "slice 2", "slice 3"]);
    const slices = p.seen.filter((x) => x.path === "/v1/wait").map((x) => x.body.args[2] as number);
    expect(slices).toHaveLength(3);
    // No slice asks for more than the plane serves at once.
    expect(Math.max(...slices)).toBeLessThanOrEqual(5 * 60_000);
    // A failed env ends the wait at once, and so does the caller's own timeout.
    n = 0;
    const failing = await fakePlane(() => ({ status: 200, body: { result: { id: "env_1", phase: "failed", events: [] } } }));
    expect(await new HttpControl({ url: failing.url, session: async () => "s" }).wait("env_1", "ready", 40 * 60_000)).toMatchObject({ phase: "failed" });
    expect(failing.seen).toHaveLength(1);
    const stuck = await fakePlane(() => ({ status: 200, body: { result: { id: "env_1", phase: "provisioning", events: [] } } }));
    expect(await new HttpControl({ url: stuck.url, session: async () => "s" }).wait("env_1", "ready", 1)).toMatchObject({ phase: "provisioning" });
    expect(stuck.seen).toHaveLength(1);
    await Promise.all([p.close(), failing.close(), stuck.close()]);
  });

  it("turns the control plane's errors into IpcErrors, asking for a login when the session is gone (CLD-10)", async () => {
    const answers: Record<string, { status: number; body: unknown }> = {
      "/v1/list": { status: 401, body: { error: { code: "unauthorized", message: "sign in again" } } },
      "/v1/status": { status: 404, body: { error: { code: "not_found", message: "no environment x" } } },
      "/v1/down": { status: 429, body: { error: { code: "rate_limited", message: "slow down" } } },
      "/v1/sleep": { status: 502, body: "<html>" },
    };
    const p = await fakePlane((path) => answers[path]!);
    const c = new HttpControl({ url: p.url, session: () => "pxs_s1" });
    await expect(c.list()).rejects.toMatchObject({ code: "unauthorized", needsHuman: "run: pixie-env login" });
    await expect(c.status("x")).rejects.toMatchObject({ code: "not_found", message: "no environment x" });
    await expect(c.down("x")).rejects.toMatchObject({ code: "busy", message: "slow down" });
    await expect(c.sleep("x")).rejects.toMatchObject({ code: "internal" });
    await p.close();
    await expect(new HttpControl({ url: p.url, session: () => "s" }).list()).rejects.toMatchObject({ code: "internal", message: /unreachable/ });
  });

  it("checks in at once and every 10 minutes, and keeps going after a failure (HOLD-10)", async () => {
    vi.useFakeTimers();
    const at: number[] = [];
    let fail = true;
    const errors: unknown[] = [];
    const stop = startCheckIns({ checkIn: async (t) => { at.push(t); if (fail) { fail = false; throw new Error("offline"); } } }, () => Date.now(), (e) => errors.push(e));
    await vi.advanceTimersByTimeAsync(CHECK_IN_MS * 2 + 1);
    expect(at).toHaveLength(3);
    expect(at[1]! - at[0]!).toBe(CHECK_IN_MS);
    expect(errors).toHaveLength(1);
    stop();
    await vi.advanceTimersByTimeAsync(CHECK_IN_MS * 3);
    expect(at).toHaveLength(3);
    expect(CHECK_IN_MS).toBe(600_000);
  });
});
