/**
 * GH-3: a `secret.*` call answers or fails within SECRET_CALL_MS, and the failure names what envd was waiting on: the
 * control plane, or the broker that answers 503 until the project's executor links to it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Api } from "../src/local/api.js";
import { SECRET_CALL_MS } from "../src/protocol/ipc.js";
import type { Logger } from "../src/log.js";
import { RelayClient } from "../src/relay/client.js";
import { generateKeyPair } from "../src/relay/noise.js";
import { harness } from "./fakes.js";

const admin = { principal: "user:alice", envs: "all", verbs: "admin" } as const;

afterEach(() => vi.useRealTimers());

function api(o: { controlHangs?: boolean; secrets: NonNullable<ConstructorParameters<typeof Api>[0]["secrets"]> }) {
  const h = harness({});
  const control = Object.create(h.control) as typeof h.control;
  // A control plane that accepts and never answers: neither where the project runs nor the audit write after the call.
  if (o.controlHangs) Object.assign(control, { resolve: () => new Promise(() => {}), audit: () => new Promise(() => {}) });
  const warned: unknown[][] = [];
  const log = { warn: (...a: unknown[]) => warned.push(a) } as unknown as Logger;
  return { api: new Api({ control, tokens: h.store, rpc: h.executor, clock: h.clock, local: h.local, secrets: o.secrets, log }), warned };
}

/** Settles `p` into a record, so a test can see whether it is still pending after advancing the clock. */
function settled(p: Promise<unknown>) {
  const s: { done: boolean; err?: Error; value?: unknown } = { done: false };
  p.then((value) => Object.assign(s, { done: true, value }), (err) => Object.assign(s, { done: true, err }));
  return s;
}

describe("a secret call's time limit", () => {
  it("fails after the limit, naming the broker wait, while the broker answers 503 the whole time", async () => {
    vi.useFakeTimers();
    const relay = new RelayClient({
      key: generateKeyPair(), pinned: () => [], now: () => Date.now(),
      control: {
        resolve: async () => ({ project: "shop", executor: { id: "ex-1", relayKey: Buffer.alloc(32).toString("base64"), brokerUrl: "wss://broker" } }),
        grant: async (t, verbs) => ({ token: "g", principal: "user:alice", project: t.project, verbs, expiresAt: Date.now() + 600_000 }),
      },
      dial: async () => { throw new Error("the broker answered 503: the executor isn't linked"); },
    });
    const { api: a, warned } = api({ secrets: {
      set: (p, n, v, step) => relay.secretSet(p, n, v, step), list: (p, step) => relay.secretList(p, step), remove: (p, n, step) => relay.secretRemove(p, n, step),
    } });
    const call = settled(a.handle(admin, "secret.list", { project: "shop" }));
    await vi.advanceTimersByTimeAsync(SECRET_CALL_MS - 1_000);
    expect(call.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(call.err?.message).toMatch(/^the hosted service didn't answer within 45 s: envd was waiting for the broker to link the project's executor/);
    expect((call.err as { code?: string }).code).toBe("busy");
    expect(warned).toEqual([["a secret call timed out", { method: "secret.list", project: "shop", waiting: expect.stringMatching(/^waiting for the broker/) }]]);
  });

  it("names the control plane, and still answers in time, when the control plane never answers anything", async () => {
    vi.useFakeTimers();
    const { api: a } = api({ controlHangs: true, secrets: { set: async () => ({ name: "X" }), list: async () => ({ names: [] }), remove: async () => ({ removed: false }) } });
    const call = settled(a.handle(admin, "secret.list", { project: "shop" }));
    await vi.advanceTimersByTimeAsync(SECRET_CALL_MS);
    expect(call.err?.message).toMatch(/envd was asking the control plane where shop runs/);
  });

  it("tells a late `secret set` to list the secrets before setting it again", async () => {
    vi.useFakeTimers();
    const { api: a } = api({ secrets: { set: () => new Promise(() => {}), list: async () => ({ names: [] }), remove: async () => ({ removed: false }) } });
    const call = settled(a.handle(admin, "secret.set", { project: "shop", name: "API_KEY", value: Buffer.from("v").toString("base64") }));
    await vi.advanceTimersByTimeAsync(SECRET_CALL_MS);
    expect(call.err?.message).toMatch(/API_KEY may still be set: run pixie-env secret list before setting it again\./);
  });

  it("answers as before when the hosted service does", async () => {
    const { api: a, warned } = api({ secrets: { set: async () => ({ name: "X" }), list: async () => ({ names: ["API_KEY"] }), remove: async () => ({ removed: false }) } });
    expect(await a.handle(admin, "secret.list", { project: "shop" })).toEqual({ project: "shop", names: ["API_KEY"] });
    expect(warned).toEqual([]);
  });
});
