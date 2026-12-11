/**
 * Streams in a relay session (design §13.2, §13.5): every message after the proofs is a frame,
 * `streamId u32 | type u8 (1 OPEN, 2 DATA, 3 WINDOW, 4 CLOSE) | length u32 | payload`. Each stream has its own flow
 * control: a sender may have at most the window its peer granted in flight, 64 KiB at first, and WINDOW grants more
 * as the receiver consumes. CLOSE ends one direction (with an optional error, which ends both). Stream 0 carries
 * the session's own messages, such as renewed proofs.
 */
import { Duplex } from "node:stream";

export const FRAME = { OPEN: 1, DATA: 2, WINDOW: 3, CLOSE: 4 } as const;
export type FrameType = (typeof FRAME)[keyof typeof FRAME];
export const INITIAL_WINDOW = 64 * 1024;
/** The largest DATA payload; with the header and Noise's tag it stays well under a Noise message. */
export const MAX_CHUNK = 16 * 1024;
const HEADER = 9;

export interface Frame { streamId: number; type: FrameType; payload: Uint8Array }

export function encodeFrame(f: Frame): Uint8Array {
  const out = new Uint8Array(HEADER + f.payload.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, f.streamId);
  v.setUint8(4, f.type);
  v.setUint32(5, f.payload.length);
  out.set(f.payload, HEADER);
  return out;
}

export function decodeFrame(b: Uint8Array): Frame {
  if (b.length < HEADER) throw new Error("relay: a frame is shorter than its header");
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const type = v.getUint8(4);
  const length = v.getUint32(5);
  if (type < 1 || type > 4) throw new Error(`relay: unknown frame type ${type}`);
  if (length !== b.length - HEADER) throw new Error("relay: a frame's length doesn't match its payload");
  return { streamId: v.getUint32(0), type: type as FrameType, payload: b.subarray(HEADER) };
}

const json = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
export const parseJson = (b: Uint8Array): unknown => JSON.parse(new TextDecoder().decode(b));

/** One stream, as a Node duplex: what is written is sent within the peer's window; what arrives is read. */
export class RelayStream extends Duplex {
  private sendWindow = INITIAL_WINDOW;
  /** Bytes received and pushed but not yet credited back to the peer. */
  private owed = 0;
  private waiting: (() => void) | null = null;
  private remoteEnded = false;
  private localEnded = false;
  /** The error the peer's CLOSE carried, if any. */
  remoteError: string | null = null;

  constructor(readonly id: number, readonly open: unknown, private readonly mux: Mux) {
    super({ allowHalfOpen: true });
    // A stream's error reaches whoever reads or writes it; one nobody holds must not take the process down.
    this.on("error", () => {});
  }

  override _write(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
    void this.sendAll(new Uint8Array(chunk)).then(() => cb(), cb);
  }

  private async sendAll(b: Uint8Array): Promise<void> {
    let at = 0;
    while (at < b.length) {
      while (this.sendWindow <= 0) {
        if (this.destroyed) throw new Error("relay: the stream closed");
        await new Promise<void>((r) => (this.waiting = r));
      }
      const n = Math.min(MAX_CHUNK, this.sendWindow, b.length - at);
      this.sendWindow -= n;
      this.mux.send({ streamId: this.id, type: FRAME.DATA, payload: b.subarray(at, at + n) });
      at += n;
    }
  }

  override _final(cb: (err?: Error | null) => void): void {
    this.localEnded = true;
    this.mux.send({ streamId: this.id, type: FRAME.CLOSE, payload: new Uint8Array(0) });
    this.settle();
    cb();
  }

  override _read(): void {
    this.credit();
  }

  override _destroy(err: Error | null, cb: (err: Error | null) => void): void {
    if (!this.localEnded || !this.remoteEnded) {
      this.localEnded = this.remoteEnded = true;
      this.mux.send({ streamId: this.id, type: FRAME.CLOSE, payload: err ? json({ error: err.message }) : new Uint8Array(0) });
    }
    this.mux.forget(this.id);
    this.waiting?.();
    cb(err);
  }

  /** Grants the peer back what has been consumed. */
  private credit(): void {
    if (this.owed > 0 && !this.remoteEnded) {
      const p = new Uint8Array(4);
      new DataView(p.buffer).setUint32(0, this.owed);
      this.owed = 0;
      this.mux.send({ streamId: this.id, type: FRAME.WINDOW, payload: p });
    }
  }

  private settle(): void {
    if (this.localEnded && this.remoteEnded) this.mux.forget(this.id);
  }

  /** @internal */
  receive(f: Frame): void {
    if (f.type === FRAME.DATA) {
      if (this.remoteEnded) return;
      this.owed += f.payload.length;
      // A peer that sends past its window is broken; the stream ends rather than buffer without limit.
      if (this.owed > INITIAL_WINDOW + this.readableHighWaterMark) return void this.destroy(new Error("relay: the peer overran its window"));
      if (this.push(Buffer.from(f.payload))) this.credit();
    } else if (f.type === FRAME.WINDOW) {
      this.sendWindow += new DataView(f.payload.buffer, f.payload.byteOffset, 4).getUint32(0);
      const w = this.waiting;
      this.waiting = null;
      w?.();
    } else if (f.type === FRAME.CLOSE) {
      this.remoteEnded = true;
      if (f.payload.length) {
        this.remoteError = String((parseJson(f.payload) as { error?: unknown }).error ?? "the peer closed the stream");
        this.localEnded = true;
        this.destroy(new Error(this.remoteError));
        return;
      }
      this.push(null);
      this.settle();
    }
  }
}

/**
 * The streams of one session. `send` hands a frame to the encrypted channel; `onOpen` is told about each stream the
 * peer opens. Streams this side opens get odd ids on the initiator and even ids on the responder.
 */
export class Mux {
  private readonly streams = new Map<number, RelayStream>();
  private next: number;
  private closed = false;

  constructor(private readonly d: {
    send: (frame: Uint8Array) => void;
    initiator: boolean;
    onOpen?: (s: RelayStream) => void;
    /** Stream 0's messages. */
    onControl?: (payload: Uint8Array) => void;
    /** Told whenever the count of open streams changes. */
    onCount?: (n: number) => void;
  }) {
    this.next = d.initiator ? 1 : 2;
  }

  get size(): number { return this.streams.size; }

  open(header: unknown): RelayStream {
    if (this.closed) throw new Error("relay: the session is closed");
    const id = this.next;
    this.next += 2;
    const s = new RelayStream(id, header, this);
    this.streams.set(id, s);
    this.d.onCount?.(this.streams.size);
    this.send({ streamId: id, type: FRAME.OPEN, payload: json(header) });
    return s;
  }

  control(payload: unknown): void {
    this.send({ streamId: 0, type: FRAME.DATA, payload: json(payload) });
  }

  /** @internal */
  send(f: Frame): void {
    if (!this.closed) this.d.send(encodeFrame(f));
  }

  /** @internal */
  forget(id: number): void {
    if (this.streams.delete(id)) this.d.onCount?.(this.streams.size);
  }

  receive(bytes: Uint8Array): void {
    const f = decodeFrame(bytes);
    if (f.streamId === 0) return void this.d.onControl?.(f.payload);
    if (f.type === FRAME.OPEN) {
      if (this.streams.has(f.streamId) || (f.streamId % 2 === 1) !== !this.d.initiator) throw new Error(`relay: stream ${f.streamId} can't be opened by the peer`);
      const s = new RelayStream(f.streamId, parseJson(f.payload), this);
      this.streams.set(f.streamId, s);
      this.d.onCount?.(this.streams.size);
      this.d.onOpen?.(s);
      return;
    }
    // Frames for a stream already gone are late, not an error.
    this.streams.get(f.streamId)?.receive(f);
  }

  /** Ends every stream with an error, as when the session ends. */
  close(reason = "the relay session closed"): void {
    for (const s of [...this.streams.values()]) s.destroy(new Error(reason));
    this.closed = true;
  }
}

/** Everything a stream's peer sends until its CLOSE, without ending this side (a for-await would). */
export function readAll(s: RelayStream, max = 256 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let n = 0;
    s.on("data", (c: Buffer) => {
      n += c.length;
      if (n > max) s.destroy(new Error("relay: the reply is too large"));
      else chunks.push(c);
    });
    s.once("end", () => resolve(Buffer.concat(chunks)));
    s.once("close", () => reject(new Error(s.remoteError ?? "relay: the stream closed before it ended")));
  });
}
