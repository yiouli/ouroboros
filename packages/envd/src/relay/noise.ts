/**
 * The relay's end-to-end channel (design §13.2, §13.5): Noise_IK_25519_ChaChaPoly_BLAKE2s. envd is the initiator
 * and knows the executor's static key in advance (pinned at first use); the executor is the responder and
 * learns envd's machine relay key from the first message. The broker splices the bytes and can read none of them.
 */
import { createHash } from "node:crypto";
import { chacha20poly1305 } from "@noble/ciphers/chacha";
import { x25519 } from "@noble/curves/ed25519";
import { blake2s } from "@noble/hashes/blake2s";
import { hmac } from "@noble/hashes/hmac";

const PROTOCOL = new TextEncoder().encode("Noise_IK_25519_ChaChaPoly_BLAKE2s");
const DHLEN = 32;
const TAGLEN = 16;
/** Noise's largest message. */
export const MAX_MESSAGE = 65_535;

export interface KeyPair { publicKey: Uint8Array; privateKey: Uint8Array }

export function generateKeyPair(): KeyPair {
  const privateKey = x25519.utils.randomPrivateKey();
  return { privateKey, publicKey: x25519.getPublicKey(privateKey) };
}

export function keyPairFrom(privateKey: Uint8Array): KeyPair {
  return { privateKey, publicKey: x25519.getPublicKey(privateKey) };
}

/** `SHA256:<base64 of the SHA-256 of the 32-byte X25519 public key>`, unpadded as SSH prints it. */
export function fingerprint(publicKey: Uint8Array): string {
  return `SHA256:${createHash("sha256").update(publicKey).digest("base64").replace(/=+$/, "")}`;
}

const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};

const hkdf = (ck: Uint8Array, ikm: Uint8Array): [Uint8Array, Uint8Array] => {
  const temp = hmac(blake2s, ck, ikm);
  const a = hmac(blake2s, temp, Uint8Array.of(1));
  return [a, hmac(blake2s, temp, concat(a, Uint8Array.of(2)))];
};

/** One direction's key and nonce counter. */
class CipherState {
  private n = 0n;
  constructor(private readonly k: Uint8Array | null = null) {}
  get hasKey(): boolean { return this.k !== null; }
  private nonce(): Uint8Array {
    if (this.n >= 2n ** 64n - 1n) throw new Error("noise: nonce exhausted");
    const out = new Uint8Array(12);
    new DataView(out.buffer).setBigUint64(4, this.n++, true);
    return out;
  }
  encrypt(ad: Uint8Array, plain: Uint8Array): Uint8Array {
    return this.k ? chacha20poly1305(this.k, this.nonce(), ad).encrypt(plain) : plain;
  }
  decrypt(ad: Uint8Array, sealed: Uint8Array): Uint8Array {
    if (!this.k) return sealed;
    // The counter moves only on success, so a forged message can't desynchronise the channel.
    const n = this.n;
    try {
      return chacha20poly1305(this.k, this.nonce(), ad).decrypt(sealed);
    } catch {
      this.n = n;
      throw new Error("noise: a message failed authentication");
    }
  }
}

class SymmetricState {
  h: Uint8Array;
  ck: Uint8Array;
  cs = new CipherState();
  constructor() {
    this.h = PROTOCOL.length <= 32 ? concat(PROTOCOL, new Uint8Array(32 - PROTOCOL.length)) : blake2s(PROTOCOL);
    this.ck = this.h;
  }
  mixHash(data: Uint8Array): void { this.h = blake2s(concat(this.h, data)); }
  mixKey(ikm: Uint8Array): void {
    const [ck, k] = hkdf(this.ck, ikm);
    this.ck = ck;
    this.cs = new CipherState(k);
  }
  encryptAndHash(p: Uint8Array): Uint8Array {
    const c = this.cs.encrypt(this.h, p);
    this.mixHash(c);
    return c;
  }
  decryptAndHash(c: Uint8Array): Uint8Array {
    const p = this.cs.decrypt(this.h, c);
    this.mixHash(c);
    return p;
  }
  split(): [CipherState, CipherState] {
    const [a, b] = hkdf(this.ck, new Uint8Array(0));
    return [new CipherState(a), new CipherState(b)];
  }
}

/** A finished handshake: authenticated encryption each way. */
export interface Transport {
  encrypt(plain: Uint8Array): Uint8Array;
  decrypt(sealed: Uint8Array): Uint8Array;
}

const transport = (send: CipherState, recv: CipherState): Transport => ({
  encrypt: (p) => {
    if (p.length + TAGLEN > MAX_MESSAGE) throw new Error("noise: message too large");
    return send.encrypt(new Uint8Array(0), p);
  },
  decrypt: (c) => recv.decrypt(new Uint8Array(0), c),
});

const dh = (priv: Uint8Array, pub: Uint8Array) => x25519.getSharedSecret(priv, pub);

/**
 * envd's side: `-> e, es, s, ss` then `<- e, ee, se`, against the executor key it pinned. `ephemeral` is fixed only
 * by the known-answer tests; a session always makes a fresh one.
 */
export function initiator(s: KeyPair, rs: Uint8Array, prologue = new Uint8Array(0), ephemeral?: KeyPair) {
  const ss = new SymmetricState();
  ss.mixHash(prologue);
  ss.mixHash(rs);
  const e = ephemeral ?? generateKeyPair();
  return {
    writeFirst(payload = new Uint8Array(0)): Uint8Array {
      ss.mixHash(e.publicKey);
      ss.mixKey(dh(e.privateKey, rs));
      const enc = ss.encryptAndHash(s.publicKey);
      ss.mixKey(dh(s.privateKey, rs));
      return concat(e.publicKey, enc, ss.encryptAndHash(payload));
    },
    /** The transport keys, the responder's payload, and the handshake hash both sides end with. */
    readSecond(m: Uint8Array): Transport & { payload: Uint8Array; handshakeHash: Uint8Array } {
      if (m.length < DHLEN + TAGLEN) throw new Error("noise: the second handshake message is short");
      const re = m.subarray(0, DHLEN);
      ss.mixHash(re);
      ss.mixKey(dh(e.privateKey, re));
      ss.mixKey(dh(s.privateKey, re));
      const payload = ss.decryptAndHash(m.subarray(DHLEN));
      const [a, b] = ss.split();
      return { ...transport(a, b), payload, handshakeHash: ss.h };
    },
  };
}

/** The executor's side, with its relay key. `remoteStatic` is the machine's relay key once the first message is read. */
export function responder(s: KeyPair, prologue = new Uint8Array(0), ephemeral?: KeyPair) {
  const ss = new SymmetricState();
  ss.mixHash(prologue);
  ss.mixHash(s.publicKey);
  let re: Uint8Array | null = null;
  const state = {
    remoteStatic: null as Uint8Array | null,
    payload: new Uint8Array(0) as Uint8Array,
    readFirst(m: Uint8Array): Uint8Array {
      if (m.length < DHLEN + DHLEN + TAGLEN + TAGLEN) throw new Error("noise: the first handshake message is short");
      re = m.subarray(0, DHLEN);
      ss.mixHash(re);
      ss.mixKey(dh(s.privateKey, re));
      const rs = ss.decryptAndHash(m.subarray(DHLEN, DHLEN + DHLEN + TAGLEN));
      ss.mixKey(dh(s.privateKey, rs));
      state.payload = ss.decryptAndHash(m.subarray(DHLEN + DHLEN + TAGLEN));
      state.remoteStatic = rs;
      return state.payload;
    },
    writeSecond(payload = new Uint8Array(0)): { message: Uint8Array; transport: Transport; handshakeHash: Uint8Array } {
      if (!re || !state.remoteStatic) throw new Error("noise: read the first message first");
      const e = ephemeral ?? generateKeyPair();
      ss.mixHash(e.publicKey);
      ss.mixKey(dh(e.privateKey, re));
      ss.mixKey(dh(e.privateKey, state.remoteStatic));
      const message = concat(e.publicKey, ss.encryptAndHash(payload));
      const [a, b] = ss.split();
      return { message, transport: transport(b, a), handshakeHash: ss.h };
    },
  };
  return state;
}
