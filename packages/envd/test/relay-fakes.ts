/** Fakes for the relay suites. */
import type { Wire } from "../src/relay/session.js";

/** Two ends of a spliced connection; `tap` sees every message either side sends, as the broker would. */
export function wirePair(tap: (b: Uint8Array) => void = () => {}): [Wire, Wire] {
  const make = () => ({ msg: [] as ((b: Uint8Array) => void)[], close: [] as (() => void)[], closed: false });
  const a = make(), b = make();
  const end = (me: typeof a, peer: typeof a): Wire => ({
    send: (m) => { if (me.closed) return; tap(m); const copy = Uint8Array.from(m); queueMicrotask(() => { for (const f of peer.msg) f(copy); }); },
    onMessage: (f) => void me.msg.push(f),
    onClose: (f) => void me.close.push(f),
    close: () => {
      for (const s of [me, peer]) {
        if (s.closed) continue;
        s.closed = true;
        queueMicrotask(() => { for (const f of s.close) f(); });
      }
    },
  });
  return [end(a, b), end(b, a)];
}
