/**
 * GH-681: a control plane that refuses this executor's claims because its account was disconnected (403, code
 * `revoked`) refuses every later one too. The executor then asks again only rarely, at most every ten minutes, and
 * says so once; any other failed claim (network, 5xx) is retried a second later, as before.
 */
import { createServer } from "node:http2";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I4Client } from "../src/agent/i4-client.js";
import { Executor, type ExecutorDeps } from "../src/agent/executor.js";
import type { JobSource } from "../src/protocol/jobs.js";

const MINUTE = 60_000;

/** A refused I4 call as I4Client throws it: the status and the body's error code beside the message. */
const refusal = (status: number, code: string | undefined, message: string) =>
  Object.assign(new Error(`I4 /v1/executor/claim answered ${status}: ${message}`), { status, ...(code ? { code } : {}) });

function executorWith(fail: (attempt: number) => Error) {
  const claims: number[] = [];
  const errors: unknown[] = [];
  const revoked: unknown[] = [];
  const source: JobSource = {
    claim: async () => {
      claims.push(Date.now());
      throw fail(claims.length);
    },
    report: async () => ({ cancel: false }),
  } as unknown as JobSource;
  const deps = {
    source, agentId: "ex-1a2b3c4d", runtimes: {}, clock: { now: () => Date.now() },
    onError: (err: unknown) => errors.push(err), onRevoked: (err: unknown) => revoked.push(err),
  } as unknown as ExecutorDeps;
  return { executor: new Executor(deps), claims, errors, revoked };
}

describe("GH-681: claims refused because the account was disconnected", () => {
  beforeEach(() => void vi.useFakeTimers({ now: 0 }));
  afterEach(() => void vi.useRealTimers());

  it("a 403 revoked claim is asked again at most every ten minutes, with one line saying the account was disconnected", async () => {
    const h = executorWith(() => refusal(403, "revoked", "this executor's account was disconnected"));
    h.executor.start();
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    // 1 s pace would be 3600 claims an hour; backing off 1, 2, 4, 8 minutes then every 10 gives at most a dozen.
    expect(h.claims.length).toBeLessThanOrEqual(12);
    expect(h.claims.length).toBeGreaterThanOrEqual(2);
    const gaps = h.claims.slice(1).map((t, i) => t - h.claims[i]!);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(10 * MINUTE);
    expect(h.revoked).toHaveLength(1);
    expect(h.errors).toHaveLength(0);
    const stopped = h.executor.stop();
    await vi.advanceTimersByTimeAsync(0);
    await stopped; // stop doesn't wait out the long interval
  });

  it("a 403 from an older control plane with no code but the disconnected message counts the same", async () => {
    const h = executorWith(() => refusal(403, undefined, "this executor's account was disconnected"));
    h.executor.start();
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(h.claims.length).toBeLessThanOrEqual(12);
    expect(h.revoked).toHaveLength(1);
    const stopped = h.executor.stop();
    await vi.advanceTimersByTimeAsync(0);
    await stopped;
  });

  it("a 401 saying the certificate is no executor's (its account was deleted) counts the same, by code or by message", async () => {
    for (const code of ["unknown_executor", "unauthorized"]) {
      const h = executorWith(() => refusal(401, code, "this certificate isn't any executor's"));
      h.executor.start();
      await vi.advanceTimersByTimeAsync(60 * MINUTE);
      expect(h.claims.length, code).toBeLessThanOrEqual(12);
      expect(h.revoked, code).toHaveLength(1);
      expect(h.errors, code).toHaveLength(0);
      const stopped = h.executor.stop();
      await vi.advanceTimersByTimeAsync(0);
      await stopped;
    }
  });

  it("disconnected, then deleted: 403 revoked then 401 unknown keeps backing off, with no line per attempt", async () => {
    const h = executorWith((n) => n === 1
      ? refusal(403, "revoked", "this executor's account was disconnected")
      : refusal(401, "unknown_executor", "this certificate isn't any executor's"));
    h.executor.start();
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(h.claims.length).toBeLessThanOrEqual(12);
    expect(h.errors).toHaveLength(0);
    expect(h.revoked.length).toBeLessThanOrEqual(2);
    const stopped = h.executor.stop();
    await vi.advanceTimersByTimeAsync(0);
    await stopped;
  });

  it("any other 401, as from a certificate of another CA, is still retried a second later", async () => {
    const h = executorWith(() => refusal(401, "unauthorized", "a certificate from this control plane's executor CA is required"));
    h.executor.start();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(h.claims.length).toBeGreaterThanOrEqual(55);
    expect(h.revoked).toHaveLength(0);
    const stopped = h.executor.stop();
    await vi.advanceTimersByTimeAsync(1_000);
    await stopped;
  });

  it("a 500 is still retried a second later, each one passed to onError", async () => {
    const h = executorWith(() => refusal(500, "internal", "internal error"));
    h.executor.start();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(h.claims.length).toBeGreaterThanOrEqual(55);
    expect(h.errors.length).toBe(h.claims.length);
    expect(h.revoked).toHaveLength(0);
    const stopped = h.executor.stop();
    await vi.advanceTimersByTimeAsync(1_000);
    await stopped;
  });
});

describe("GH-681: I4Client's refusals", () => {
  it("carry the status and the error code the control plane answered, and keep its message", async () => {
    const server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "revoked", message: "this executor's account was disconnected" } }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const i4 = new I4Client({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, cert: "", key: "" });
    try {
      const err = await i4.claim("ex-1a2b3c4d", { runtimes: [], maxParallel: 1 }, 0).then(() => null, (e: unknown) => e);
      expect(err).toMatchObject({ status: 403, code: "revoked", message: "I4 /v1/executor/claim answered 403: this executor's account was disconnected" });
    } finally {
      i4.close();
      await new Promise((r) => server.close(r));
    }
  });
});
