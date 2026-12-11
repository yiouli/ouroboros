import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { decodeFrame, encodeFrame, FRAME, INITIAL_WINDOW, Mux, readAll, type RelayStream } from "../src/relay/mux.js";

/** Two muxes wired back to back, recording every frame each sends. */
function pair() {
  const sent: { from: "a" | "b"; type: number; streamId: number; length: number }[] = [];
  const opened: RelayStream[] = [];
  let a: Mux, b: Mux;
  const deliver = (to: () => Mux, from: "a" | "b") => (bytes: Uint8Array) => {
    const f = decodeFrame(bytes);
    sent.push({ from, type: f.type, streamId: f.streamId, length: f.payload.length });
    queueMicrotask(() => to().receive(bytes));
  };
  a = new Mux({ initiator: true, send: deliver(() => b, "a") });
  b = new Mux({ initiator: false, send: deliver(() => a, "b"), onOpen: (s) => opened.push(s) });
  return { a, b, sent, opened };
}

const read = (s: RelayStream) => readAll(s);

describe("relay streams (design §13.5 frames)", () => {
  it("RLY-6: a frame is streamId u32 | type u8 | length u32 | payload, big-endian", () => {
    const bytes = encodeFrame({ streamId: 0x01020304, type: FRAME.WINDOW, payload: Uint8Array.of(9, 9) });
    expect([...bytes]).toEqual([1, 2, 3, 4, 3, 0, 0, 0, 2, 9, 9]);
    expect(decodeFrame(bytes)).toMatchObject({ streamId: 0x01020304, type: 3 });
    expect(() => decodeFrame(Uint8Array.of(0, 0, 0, 1, 7, 0, 0, 0, 0))).toThrow(/unknown frame type/);
    expect(() => decodeFrame(Uint8Array.of(0, 0, 0, 1, 2, 0, 0, 0, 5, 1))).toThrow(/length/);
  });

  it("RLY-6: OPEN carries its header, DATA both ways, and CLOSE ends each direction", async () => {
    const { a, opened, sent } = pair();
    const s = a.open({ verb: "exec", grant: 0, env: "env_1", args: { x: 1 } });
    s.end("ping");
    await expect.poll(() => opened.length).toBe(1);
    const peer = opened[0]!;
    expect(peer.open).toEqual({ verb: "exec", grant: 0, env: "env_1", args: { x: 1 } });
    expect((await read(peer)).toString()).toBe("ping");
    peer.end("pong");
    expect((await read(s)).toString()).toBe("pong");
    expect(sent.filter((f) => f.type === FRAME.OPEN)).toHaveLength(1);
    expect(sent.filter((f) => f.type === FRAME.CLOSE).map((f) => f.from).sort()).toEqual(["a", "b"]);
  });

  it("RLY-6: a sender never has more than the 64 KiB initial window in flight until the receiver reads", async () => {
    const { a, opened, sent } = pair();
    const s = a.open({ verb: "source" });
    const big = randomBytes(INITIAL_WINDOW * 4);
    s.write(big);
    s.end();
    await expect.poll(() => opened.length).toBe(1);
    const peer = opened[0]!;
    peer.pause();
    await new Promise((r) => setTimeout(r, 50));
    const inFlight = () => sent.filter((f) => f.from === "a" && f.type === FRAME.DATA).reduce((n, f) => n + f.length, 0);
    const credited = () => sent.filter((f) => f.from === "b" && f.type === FRAME.WINDOW).length;
    // Paused, the receiver credits only what its buffer took before it filled: never the whole payload.
    expect(inFlight()).toBeLessThan(big.length);
    expect(inFlight()).toBeLessThanOrEqual(INITIAL_WINDOW * (credited() + 1));
    expect(sent.filter((f) => f.type === FRAME.DATA).every((f) => f.length <= 16 * 1024)).toBe(true);
    peer.resume();
    expect((await read(peer)).equals(big)).toBe(true);
  });

  it("RLY-6: the initial window is 64 KiB: with no WINDOW from the peer a sender stops at exactly 65536 bytes, and a WINDOW lets that much more go", async () => {
    expect(INITIAL_WINDOW).toBe(64 * 1024);
    const data: number[] = [];
    const a = new Mux({ initiator: true, send: (b) => { const f = decodeFrame(b); if (f.type === FRAME.DATA) data.push(f.payload.length); } });
    const s = a.open({ verb: "source" });
    s.write(randomBytes(200 * 1024));
    await new Promise((r) => setTimeout(r, 50));
    expect(data.reduce((n, x) => n + x, 0)).toBe(65_536);
    const credit = new Uint8Array(4);
    new DataView(credit.buffer).setUint32(0, 1000);
    a.receive(encodeFrame({ streamId: s.id, type: FRAME.WINDOW, payload: credit }));
    await new Promise((r) => setTimeout(r, 50));
    expect(data.reduce((n, x) => n + x, 0)).toBe(65_536 + 1000);
    a.close();
  });

  it("RLY-6: many streams share one session, each with its own flow control", async () => {
    const { a, opened } = pair();
    const payloads = Array.from({ length: 8 }, () => randomBytes(100_000));
    const streams = payloads.map((p, i) => {
      const s = a.open({ verb: "upstream", n: i });
      s.end(p);
      return s;
    });
    await expect.poll(() => opened.length).toBe(8);
    const got = await Promise.all(opened.map(read));
    for (const [i, p] of payloads.entries()) expect(got[(opened[i]!.open as { n: number }).n]!.equals(p)).toBe(true);
    expect(new Set(streams.map((s) => s.id)).size).toBe(8);
    expect(streams.every((s) => s.id % 2 === 1)).toBe(true);
  });

  it("RLY-6: a CLOSE with an error ends the peer's stream with that error, and a closed session ends every stream", async () => {
    const { a, b, opened } = pair();
    const s = a.open({ verb: "exec" });
    await expect.poll(() => opened.length).toBe(1);
    opened[0]!.destroy(new Error("forbidden: no grant names exec"));
    await expect(read(s)).rejects.toThrow(/forbidden: no grant names exec/);
    const t = a.open({ verb: "logs" });
    await expect.poll(() => b.size).toBe(1);
    b.close();
    a.close();
    await expect(read(t)).rejects.toThrow(/closed/);
    expect(() => a.open({})).toThrow(/closed/);
  });
});
