import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fingerprint, generateKeyPair, initiator, keyPairFrom, responder } from "../src/relay/noise.js";

describe("Noise_IK_25519_ChaChaPoly_BLAKE2s (design §13.2, §13.5)", () => {
  it("RLY-5: an IK handshake gives both sides matching transport keys, and the responder learns the initiator's static key", () => {
    const client = generateKeyPair();
    const exec = generateKeyPair();
    const i = initiator(client, exec.publicKey);
    const r = responder(exec);
    const m1 = i.writeFirst();
    // The initiator's static key travels encrypted: its bytes never appear in the first message.
    expect(Buffer.from(m1).includes(Buffer.from(client.publicKey))).toBe(false);
    r.readFirst(m1);
    expect(Buffer.from(r.remoteStatic!)).toEqual(Buffer.from(client.publicKey));
    const ri = r.writeSecond();
    const ii = i.readSecond(ri.message);
    const secret = new TextEncoder().encode("hello executor");
    const sealed = ii.encrypt(secret);
    expect(Buffer.from(sealed).includes(Buffer.from(secret))).toBe(false);
    expect(new TextDecoder().decode(ri.transport.decrypt(sealed))).toBe("hello executor");
    expect(new TextDecoder().decode(ii.decrypt(ri.transport.encrypt(new TextEncoder().encode("hi"))))).toBe("hi");
  });

  it("RLY-5: an initiator that expects another responder key fails the handshake, so the broker can't stand in for the executor", () => {
    const client = generateKeyPair();
    const exec = generateKeyPair();
    const broker = generateKeyPair();
    const i = initiator(client, exec.publicKey);
    // The broker answers with its own key: it can't read the first message.
    expect(() => responder(broker).readFirst(i.writeFirst())).toThrow();
    // Nor can it forge a second message the initiator accepts.
    const i2 = initiator(client, exec.publicKey);
    const fake = initiator(generateKeyPair(), broker.publicKey);
    const r = responder(broker);
    i2.writeFirst();
    r.readFirst(fake.writeFirst());
    expect(() => i2.readSecond(r.writeSecond().message)).toThrow();
  });

  it("RLY-5: a tampered or replayed transport message is refused", () => {
    const client = generateKeyPair();
    const exec = generateKeyPair();
    const i = initiator(client, exec.publicKey);
    const r = responder(exec);
    r.readFirst(i.writeFirst());
    const { message, transport: rt } = r.writeSecond();
    const it = i.readSecond(message);
    const a = it.encrypt(new Uint8Array([1, 2, 3]));
    const tampered = Uint8Array.from(a);
    tampered[0]! ^= 1;
    expect(() => rt.decrypt(tampered)).toThrow();
    rt.decrypt(a);
    expect(() => rt.decrypt(a)).toThrow();
  });

  it("fingerprints a relay key as SHA256:<base64 of the SHA-256 of the 32-byte key> (design §13.5)", () => {
    const key = new Uint8Array(32).fill(7);
    const fp = fingerprint(key);
    expect(fp).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    expect(fp).toBe(fingerprint(Uint8Array.from(key)));
    expect(fingerprint(new Uint8Array(32).fill(8))).not.toBe(fp);
  });
});

describe("Noise_IK_25519_ChaChaPoly_BLAKE2s against the published vectors (RLY-5)", () => {
  // cacophony's vector for the suite, vendored with its source in the fixture.
  const { vector: v } = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures/noise/ik-25519-chachapoly-blake2s.json"), "utf8")) as {
    vector: Record<string, string> & { messages: { payload: string; ciphertext: string }[] };
  };
  const hex = (s: string) => Uint8Array.from(Buffer.from(s, "hex"));
  const out = (b: Uint8Array) => Buffer.from(b).toString("hex");

  it("RLY-5: with the vector's keys, both handshake messages, the handshake hash and every transport ciphertext match byte for byte", () => {
    expect(v.protocol_name).toBe("Noise_IK_25519_ChaChaPoly_BLAKE2s");
    const i = initiator(keyPairFrom(hex(v.init_static!)), hex(v.init_remote_static!), hex(v.init_prologue!), keyPairFrom(hex(v.init_ephemeral!)));
    const r = responder(keyPairFrom(hex(v.resp_static!)), hex(v.resp_prologue!), keyPairFrom(hex(v.resp_ephemeral!)));
    const [m0, m1, ...rest] = v.messages;
    const first = i.writeFirst(hex(m0!.payload));
    expect(out(first)).toBe(m0!.ciphertext);
    expect(out(r.readFirst(first))).toBe(m0!.payload);
    expect(out(r.remoteStatic!)).toBe(out(keyPairFrom(hex(v.init_static!)).publicKey));
    const second = r.writeSecond(hex(m1!.payload));
    expect(out(second.message)).toBe(m1!.ciphertext);
    const it = i.readSecond(second.message);
    expect(out(it.payload)).toBe(m1!.payload);
    expect(out(it.handshakeHash)).toBe(v.handshake_hash);
    expect(out(second.handshakeHash)).toBe(v.handshake_hash);
    // Transport messages alternate, initiator first, each side's nonce counting up from 0.
    for (const [n, m] of rest.entries()) {
      const [send, recv] = n % 2 === 0 ? [it, second.transport] : [second.transport, it];
      const c = send.encrypt(hex(m.payload));
      expect(out(c), `transport message ${n}`).toBe(m.ciphertext);
      expect(out(recv.decrypt(c))).toBe(m.payload);
    }
    expect(rest).toHaveLength(4);
  });
});
