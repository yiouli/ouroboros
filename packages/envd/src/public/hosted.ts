/**
 * pixie.ai's public addresses on a hosted executor (design §9.5). The executor starts the public listener and the
 * pixie client when the first public names reach it in a job: their domain, `<executor id>.<pixie domain>`, names the
 * certificate it gets from Let's Encrypt, with the control plane writing the DNS check. It renews the certificate when
 * due, checking every 12 hours, and reports the client's state, public activity and wake requests to the control plane.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import type { Logger } from "../log.js";
import type { Upstream } from "../protocol/types.js";
import { ensureCertificate, type CertificateStore } from "./acme.js";
import { PublicExposer, type PublicName } from "./exposer.js";
import { pixieProvider } from "./providers/pixie.js";
import type { ProviderState } from "./providers/types.js";

export interface HostedPixieOptions {
  stateDir: string;
  log: Logger;
  challenge(value: string | null): Promise<void>;
  report(state: ProviderState): void;
  activity(envIds: string[], wake: string[]): void;
  /** Replaced in tests. */
  acme?: typeof ensureCertificate;
  renewEveryMs?: number;
  /** How soon a failed attempt is made again: Let's Encrypt allows 5 failed checks per name an hour. */
  retryMs?: number;
}

/** The certificate, kept 0600 in the executor's own state directory. */
export function fileCertificateStore(dir: string): CertificateStore {
  const file = join(dir, "certificate.json");
  return {
    async load() {
      try { return JSON.parse(readFileSync(file, "utf8")) as { key: string; cert: string }; } catch { return null; }
    },
    async save(pair) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(file, JSON.stringify(pair), { mode: 0o600 });
    },
  };
}

export function hostedPixie(o: HostedPixieOptions) {
  const store = fileCertificateStore(join(o.stateDir, "public"));
  let serveConn: ((stream: Duplex, name: string) => void) | null = null;
  const provider = pixieProvider({ certificate: () => store.load(), connections: (cb) => { serveConn = cb; } }) as ReturnType<typeof pixieProvider> & { reload(): Promise<void> };
  let exposer: PublicExposer | null = null;
  let timer: NodeJS.Timeout | null = null;
  let retry: NodeJS.Timeout | null = null;

  const renew = async (domain: string) => {
    try {
      const changed = await (o.acme ?? ensureCertificate)({ name: `*.${domain}`, store, challenge: o.challenge });
      if (changed) o.log.info("pixie.ai certificate renewed", { name: `*.${domain}` });
    } catch (err) {
      o.log.warn("getting the pixie.ai certificate failed", { err: String(err) });
      // Tried again in minutes, not at the next renewal: until then the public names have no certificate.
      if (retry) clearTimeout(retry);
      retry = setTimeout(() => { retry = null; void renew(domain); }, o.retryMs ?? 15 * 60_000);
      retry.unref?.();
    }
    await provider.reload();
  };

  const start = (hostname: string) => {
    if (exposer) return exposer;
    const domain = hostname.split(".").slice(1).join(".");
    exposer = new PublicExposer({ port: 0, provider });
    exposer.onActivity((envId) => o.activity([envId], []));
    exposer.onWakeRequest((envId) => o.activity([], [envId]));
    provider.onState(o.report);
    const x = exposer;
    void x.start().then(() => renew(domain)).catch((err) => o.log.warn("starting the public listener failed", { err: String(err) }));
    timer = setInterval(() => void renew(domain), o.renewEveryMs ?? 12 * 3_600_000);
    timer.unref?.();
    return x;
  };

  return {
    /** What the executor's steps drive: public names registered at sync, marked on sleep and wake, removed on destroy. */
    names: {
      register: (envId: string, names: PublicName[], upstream: () => Promise<Upstream>) => {
        if (names.length) start(names[0]!.hostname).register(envId, names, upstream);
      },
      unregister: (envId: string) => exposer?.unregister(envId),
      setSleeping: (envId: string, sleeping: boolean, wake: boolean) => exposer?.setSleeping(envId, sleeping, wake),
    },
    /** A public connection the broker's link brought: served once the listener runs, refused before. */
    serve(stream: Duplex, name: string) {
      if (serveConn && exposer) serveConn(stream, name);
      else stream.destroy();
    },
    async stop() {
      if (timer) clearInterval(timer);
      if (retry) clearTimeout(retry);
      await exposer?.stop();
    },
  };
}
