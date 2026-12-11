// The websocket service: echoes every text message back, and counts them in Redis.
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { connect } from "node:net";
import type { Duplex } from "node:stream";
import { started } from "../../packages/shared/src/log.ts";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** INCR rt:messages over RESP; a lost count never fails the echo. */
function count(): void {
  const s = connect(6379, process.env.REDIS_HOST ?? "localhost");
  s.on("error", () => {});
  s.end("*2\r\n$4\r\nINCR\r\n$11\r\nrt:messages\r\n");
}

function frame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  const head = len < 126 ? Buffer.from([0x80 | opcode, len])
    : len < 65536 ? Buffer.from([0x80 | opcode, 126, len >> 8, len & 255])
    : Buffer.concat([Buffer.from([0x80 | opcode, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(len)); return b; })()]);
  return Buffer.concat([head, payload]);
}

/** Reads client frames (always masked), echoes text and binary, answers ping and close. */
function serve(socket: Duplex): void {
  let buf = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const opcode = buf[0]! & 0x0f;
      let len = buf[1]! & 0x7f;
      let off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      const masked = (buf[1]! & 0x80) !== 0;
      if (buf.length < off + (masked ? 4 : 0) + len) return;
      const mask = masked ? buf.subarray(off, off + 4) : undefined;
      off += masked ? 4 : 0;
      const payload = Buffer.from(buf.subarray(off, off + len));
      if (mask) for (let i = 0; i < payload.length; i++) payload[i]! ^= mask[i % 4]!;
      buf = buf.subarray(off + len);
      if (opcode === 0x1 || opcode === 0x2) { socket.write(frame(opcode, payload)); count(); }
      else if (opcode === 0x9) socket.write(frame(0xa, payload));
      else if (opcode === 0x8) { socket.end(frame(0x8, payload)); return; }
    }
  });
  socket.on("error", () => socket.destroy());
}

const server = createServer((req, res) => {
  if (req.url === "/healthz") return res.end("ok");
  res.writeHead(426, { upgrade: "websocket" }).end("websocket only");
});
server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  if (typeof key !== "string") return socket.destroy();
  const accept = createHash("sha1").update(key + GUID).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  serve(socket);
});
server.listen(8000, () => started("realtime"));
