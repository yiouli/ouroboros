// Many two-way streams over one: the tunnel between a case's box and the broker on this machine, whose only path is a
// program's standard input and output. Each frame is a line of JSON: { id, open: <kind> }, { id, data: <base64> },
// { id, end: true } (this side has written all it will) or { id, gone: true } (the stream is destroyed).
import { Duplex } from "node:stream";

/** open(kind) starts a stream; onOpen(kind, stream) receives one the other side started. Ids are odd on one side and even on the other. */
export function mux(input, output, { odd, onOpen, onClose }) {
  const streams = new Map();
  let next = odd ? 1 : 2, buf = "", closed = false;
  const send = (frame, cb) => { if (closed) return cb?.(new Error("the tunnel is closed")); output.write(JSON.stringify(frame) + "\n", cb && (() => cb())); };
  const make = (id) => {
    const s = new Duplex({
      read() {},
      write(chunk, _enc, cb) { send({ id, data: chunk.toString("base64") }, cb); },
      final(cb) { send({ id, end: true }, cb); },
      destroy(err, cb) { if (streams.delete(id)) send({ id, gone: true }, () => {}); cb(err); },
    });
    s.on("error", () => {});
    streams.set(id, s);
    return s;
  };
  input.setEncoding("utf8");
  input.on("data", (d) => {
    buf += d;
    for (let i; (i = buf.indexOf("\n")) >= 0;) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let f; try { f = JSON.parse(line); } catch { continue; }
      if (f.open) { onOpen(f.open, make(f.id)); continue; }
      const s = streams.get(f.id);
      if (!s) continue;
      if (f.data) s.push(Buffer.from(f.data, "base64"));
      if (f.end) s.push(null);
      if (f.gone) { streams.delete(f.id); s.destroy(); }
    }
  });
  const close = () => { if (closed) return; closed = true; const all = [...streams.values()]; streams.clear(); for (const s of all) s.destroy(); onClose?.(); };
  input.on("close", close); input.on("end", close); input.on("error", close); output.on("error", close);
  return { open(kind) { const id = next; next += 2; const s = make(id); send({ id, open: kind }); return s; }, close };
}
