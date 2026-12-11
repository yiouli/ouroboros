/**
 * A relay session (design §13.2, §13.5): over a message wire the broker splices, envd and the executor run the Noise
 * IK handshake, envd sends its proofs, `{ grants }` signed by the control plane, as the first encrypted message, and the
 * executor answers whether it accepts them. The grants name the member (option E, #572). Every later message is a frame (mux.ts). Stream 0 carries renewed proofs. A
 * session with no streams for ten minutes closes.
 */
import type { JWK } from "jose";
import type { LiveVerb } from "../protocol/live.js";
import { grantAllows, verifyGrant, type GrantClaims } from "./grants.js";
import { Mux, parseJson, type RelayStream } from "./mux.js";
import { fingerprint, initiator, responder, type KeyPair, type Transport } from "./noise.js";

/** A message-preserving duplex, such as a websocket. */
export interface Wire {
  send(b: Uint8Array): void;
  onMessage(fn: (b: Uint8Array) => void): void;
  onClose(fn: () => void): void;
  close(): void;
}

export const IDLE_MS = 10 * 60_000;
const HANDSHAKE_MS = 30_000;

export interface Proofs { grants: string[] }

/** The executor refused the session; `reason` says which proof failed. */
export class RelayRefused extends Error {
  constructor(readonly reason: string) {
    super(`the executor refused the relay session: ${reason}`);
    this.name = "RelayRefused";
  }
}

const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));

/** The next message on a wire, or a rejection when it closes or the timeout passes. */
function messages(wire: Wire) {
  const queue: Uint8Array[] = [];
  let waiter: { resolve: (b: Uint8Array) => void; reject: (e: Error) => void } | null = null;
  let closed = false;
  let sink: ((b: Uint8Array) => void) | null = null;
  wire.onMessage((b) => {
    if (sink) return sink(b);
    if (waiter) { const w = waiter; waiter = null; w.resolve(b); } else queue.push(b);
  });
  wire.onClose(() => { closed = true; waiter?.reject(new Error("the relay connection closed")); waiter = null; });
  return {
    next(ms = HANDSHAKE_MS): Promise<Uint8Array> {
      if (queue.length) return Promise.resolve(queue.shift()!);
      if (closed) return Promise.reject(new Error("the relay connection closed"));
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => { waiter = null; reject(new Error("the relay handshake timed out")); wire.close(); }, ms);
        waiter = { resolve: (b) => { clearTimeout(t); resolve(b); }, reject: (e) => { clearTimeout(t); reject(e); } };
      });
    },
    /** Hands every later message, and those queued, to `fn`. */
    drain(fn: (b: Uint8Array) => void) {
      sink = fn;
      for (const b of queue.splice(0)) fn(b);
    },
  };
}

/** The streams over a transport, with the idle close. */
function streams(wire: Wire, t: Transport, o: { initiator: boolean; idleMs: number; onOpen?: (s: RelayStream) => void; onControl?: (p: Uint8Array) => void }) {
  let idle: ReturnType<typeof setTimeout> | null = null;
  const arm = (n: number) => {
    if (idle) clearTimeout(idle);
    idle = n === 0 ? setTimeout(() => wire.close(), o.idleMs) : null;
    idle?.unref?.();
  };
  const mux = new Mux({ initiator: o.initiator, send: (f) => wire.send(t.encrypt(f)), onOpen: o.onOpen, onControl: o.onControl, onCount: arm });
  arm(0);
  wire.onClose(() => { if (idle) clearTimeout(idle); mux.close(); });
  return mux;
}

export interface ClientSession {
  open(header: { verb: LiveVerb; grant: number; env?: string | null; args?: unknown }): RelayStream;
  /** Sends renewed proofs into the open session. */
  renew(p: Proofs): void;
  readonly closed: boolean;
  onClose(fn: () => void): void;
  close(): void;
}

/**
 * envd's side. `executorKey` is the executor's X25519 key as the control plane reported it; it must hash to one of
 * the fingerprints this machine pinned when the control plane first reported them, and the handshake proves the
 * executor holds it.
 */
export async function openSession(wire: Wire, o: { key: KeyPair; executorKey: Uint8Array; pinned: string[]; proofs: Proofs; idleMs?: number }): Promise<ClientSession> {
  const fp = fingerprint(o.executorKey);
  if (!o.pinned.includes(fp)) {
    wire.close();
    throw new RelayRefused(`the executor's key ${fp} isn't the one this machine pinned`);
  }
  const m = messages(wire);
  let closed = false;
  const closers: (() => void)[] = [];
  wire.onClose(() => { closed = true; for (const c of closers) c(); });
  const hs = initiator(o.key, o.executorKey);
  wire.send(hs.writeFirst());
  let t: Transport;
  try {
    t = hs.readSecond(await m.next());
  } catch (e) {
    wire.close();
    throw new RelayRefused(`the handshake failed: ${(e as Error).message}`);
  }
  wire.send(t.encrypt(enc(o.proofs)));
  const answer = parseJson(t.decrypt(await m.next())) as { accepted?: boolean; refused?: string };
  if (!answer.accepted) {
    wire.close();
    throw new RelayRefused(answer.refused ?? "no reason given");
  }
  const mux = streams(wire, t, { initiator: true, idleMs: o.idleMs ?? IDLE_MS });
  m.drain((b) => {
    try { mux.receive(t.decrypt(b)); } catch { wire.close(); }
  });
  return {
    open: (h) => mux.open(h),
    renew: (p) => mux.control(p),
    get closed() { return closed; },
    onClose: (fn) => void closers.push(fn),
    close: () => wire.close(),
  };
}

/** What a stream the executor accepted acts under. */
/** Who a session acts for: the member its grants name, a CI job when the control plane's id for it starts `ci:`. */
export interface Actor { sub: string; exp: number; kind: "member" | "ci" }

export interface StreamContext { verb: LiveVerb; env: string | null; project: string; args: unknown; grant: GrantClaims; actor: Actor; machine: string }

export interface EndpointDeps {
  key: KeyPair;
  /** The control plane's grant key, from enrollment. */
  grantKey: JWK;
  now: () => number;
  /**
   * The project an environment belongs to, from the executor's index or I4's directory; null for one it can't find.
   * An executor that serves several organizations looks only among the grant's organization's environments.
   */
  projectOf(env: string, grant: GrantClaims): Promise<string | null>;
  /** This executor's id: with it, a stream whose grant names another executor is refused (`GrantClaims.ex`). */
  executorId?: string;
  /** Serves one stream the proofs allow. */
  handle(stream: RelayStream, ctx: StreamContext): void;
  idleMs?: number;
  /** Told about each refusal, for the executor's log. Never the tokens. */
  onRefused?: (reason: string) => void;
}

/**
 * The checks of design §13.2: each grant, signed by the control plane, naming one member and the handshake's key.
 * The member is the grants' own (#572): an executor runs releases Pixie signs, so a separate token from the identity
 * provider guarded against little, and one that couldn't be renewed ended every session within the hour.
 */
async function check(d: EndpointDeps, p: Proofs, machine: string): Promise<{ actor: Actor; grants: GrantClaims[] }> {
  if (!p || !Array.isArray(p.grants) || !p.grants.length) throw new Error("the session carries no grant");
  const grants: GrantClaims[] = [];
  let actor: Actor | null = null;
  for (const g of p.grants) {
    const c = await verifyGrant(String(g), d.grantKey, d.now());
    actor ??= { sub: c.sub, exp: c.exp, kind: c.sub.startsWith("ci:") ? "ci" : "member" };
    if (c.sub !== actor.sub) throw new Error("the session's grants name more than one member");
    if (c.rk !== machine) throw new Error("a grant is for another machine's relay key");
    if (!c.org) throw new Error("a grant names no organization, which this executor needs to tell whose environment it is");
    grants.push(c);
  }
  return { actor: actor!, grants };
}

/** The executor's side of one session the broker announced. */
export async function acceptSession(wire: Wire, d: EndpointDeps): Promise<void> {
  const m = messages(wire);
  const refuse = (reason: string, t?: Transport) => {
    d.onRefused?.(reason);
    if (t) wire.send(t.encrypt(enc({ refused: reason })));
    wire.close();
  };
  const hs = responder(d.key);
  try {
    hs.readFirst(await m.next());
  } catch {
    return refuse("the handshake failed");
  }
  const machine = fingerprint(hs.remoteStatic!);
  const { message, transport: t } = hs.writeSecond();
  wire.send(message);
  let state: { actor: Actor; grants: GrantClaims[] };
  try {
    state = await check(d, parseJson(t.decrypt(await m.next())) as Proofs, machine);
  } catch (e) {
    return refuse((e as Error).message, t);
  }
  wire.send(t.encrypt(enc({ accepted: true })));
  let renewing = Promise.resolve();
  const mux = streams(wire, t, {
    initiator: false, idleMs: d.idleMs ?? IDLE_MS,
    // Renewed proofs replace the old ones only when they pass the same checks; failing ones end the session.
    onControl: (payload) => {
      renewing = renewing.then(async () => {
        try { state = await check(d, parseJson(payload) as Proofs, machine); } catch (e) { refuse((e as Error).message); }
      });
    },
    onOpen: (s) => void renewing.then(() => serve(s)).catch((e: Error) => s.destroy(e)),
  });
  const serve = async (s: RelayStream) => {
    const h = (s.open ?? {}) as { verb?: LiveVerb; grant?: number; env?: string | null; args?: { project?: string } };
    const g = state.grants[Number(h.grant)];
    if (!g || !h.verb) throw new Error("forbidden: the stream names no grant of this session");
    if (g.exp * 1000 <= d.now()) throw new Error("forbidden: the stream's grant has expired; renew it");
    // Before anything is looked up: a machine sent here for a project that moved must hear where the fault is, and
    // `not_found` for its environment would tell it nothing.
    if (g.ex && d.executorId && g.ex !== d.executorId) throw new Error("forbidden: this grant is for another executor");
    const env = h.env ?? null;
    const project = env ? await d.projectOf(env, g) : String(h.args?.project ?? "");
    if (project === null) throw new Error(`not_found: no environment ${env}`);
    const why = grantAllows(g, h.verb, project, env, d.now());
    if (why) throw new Error(`forbidden: ${why}`);
    d.handle(s, { verb: h.verb, env, project, args: h.args, grant: g, actor: state.actor, machine });
  };
  m.drain((b) => {
    try { mux.receive(t.decrypt(b)); } catch { wire.close(); }
  });
}
