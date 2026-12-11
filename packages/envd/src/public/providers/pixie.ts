/**
 * The pixie.ai client (design §9.5). Pixie's ingress passes each public connection, still encrypted, over the link the
 * connector keeps open to the broker. This client ends TLS with the connector's own certificate, for
 * `*.<connector id>.<pixie domain>`, and hands the plain request to the public listener on this machine, so Pixie never
 * reads it.
 */
import { connect } from "node:net";
import type { Duplex } from "node:stream";
import { createSecureContext, TLSSocket, type SecureContext } from "node:tls";
import type { ProviderState, PublicProvider } from "./types.js";

export interface PixieOptions {
  /** The connector's certificate and key, or null while it has none. */
  certificate(): Promise<{ key: string; cert: string } | null>;
  /** Registers the handler for each public connection the broker's link brings: its bytes, and the name it asked for. */
  connections(serve: (stream: Duplex, name: string) => void): void;
}

export function pixieProvider(o: PixieOptions): PublicProvider {
  const listeners: ((s: ProviderState) => void)[] = [];
  let state: ProviderState = { connected: false };
  let context: SecureContext | null = null;
  let port = 0;
  const set = (s: ProviderState) => {
    state = s;
    for (const cb of listeners) cb({ ...s });
  };
  o.connections((stream, _name) => {
    if (!context || !port) return void stream.destroy();
    const tls = new TLSSocket(stream as never, { isServer: true, secureContext: context });
    tls.on("error", () => tls.destroy());
    const local = connect(port, "127.0.0.1");
    local.on("error", () => tls.destroy());
    tls.pipe(local).pipe(tls);
    tls.on("close", () => local.destroy());
    local.on("close", () => tls.destroy());
  });
  return {
    name: "pixie",
    async start(listenerPort) {
      port = listenerPort;
      await this.reload();
    },
    async stop() {
      port = 0;
      context = null;
      set({ connected: false });
    },
    state: () => ({ ...state }),
    onState(cb) {
      listeners.push(cb);
    },
    /** Loads the connector's certificate again, after a renewal. */
    async reload() {
      const pair = await o.certificate();
      if (!pair) {
        context = null;
        return set({ connected: false, error: "no certificate for this connector's public names yet; envd tries again in 15 minutes, and at its next start" });
      }
      context = createSecureContext(pair);
      set({ connected: true });
    },
  } as PublicProvider & { reload(): Promise<void> };
}
