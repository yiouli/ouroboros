/** The daemon's Unix socket server for I2: hello with a token, then concurrent requests. */
import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import type { Api } from "./local/api.js";
import { IpcError, onMessages, send, type ClientMessage, type Method } from "./protocol/ipc.js";
import type { TokenScope } from "./protocol/tokens.js";
import type { Logger } from "./log.js";

export async function listen(api: Api, socketPath: string, log: Logger): Promise<Server> {
  if (existsSync(socketPath)) {
    const alive = await new Promise<boolean>((resolve) => {
      const s = createConnection({ path: socketPath });
      s.once("connect", () => {
        s.destroy();
        resolve(true);
      });
      s.once("error", () => resolve(false));
    });
    if (alive) throw new Error(`another envd is already listening on ${socketPath}`);
    unlinkSync(socketPath);
  }
  const server = createServer((socket) => serve(api, socket, log));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
  chmodSync(socketPath, 0o600);
  return server;
}

function serve(api: Api, socket: Socket, log: Logger): void {
  let scope: TokenScope | null = null;
  socket.on("error", () => {});
  onMessages<ClientMessage>(socket, (msg) => {
    if (!scope) {
      if (msg.type !== "hello") return fail(socket, 0, new IpcError("unauthorized", "send hello first"), true);
      try {
        scope = api.authenticate(msg.token);
        send(socket, { type: "hello_ok", principal: scope.principal });
      } catch (err) {
        fail(socket, 0, err, true);
      }
      return;
    }
    if (msg.type !== "req") return;
    const s = scope;
    api.handle(s, msg.method as Method, msg.params as never, (phase, message) => send(socket, { type: "progress", id: msg.id, phase, message }))
      .then((result) => send(socket, { type: "res", id: msg.id, ok: true, result }))
      .catch((err) => {
        if (!(err instanceof IpcError)) log.error("request failed", { method: msg.method, err });
        fail(socket, msg.id, err, false);
      });
  }, () => fail(socket, 0, new IpcError("invalid", "bad message"), false));
}

function fail(socket: Socket, id: number, err: unknown, close: boolean): void {
  const e = err instanceof IpcError ? err : new IpcError("internal", err instanceof Error ? err.message : String(err));
  send(socket, { type: "res", id, ok: false, error: { code: e.code, message: e.message, ...(e.needsHuman ? { needsHuman: e.needsHuman } : {}) } });
  if (close) socket.end();
}
