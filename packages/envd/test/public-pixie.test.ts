/** pixie.ai addresses on a hosted executor (design §9.5, increment 32): the executor ends TLS, the listener does the rest. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Duplex } from "node:stream";
import { connect as tlsConnect } from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import { PublicExposer } from "../src/public/exposer.js";
import { pixieProvider } from "../src/public/providers/pixie.js";
import { renewDue } from "../src/public/acme.js";

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
});

function selfSigned(name: string) {
  const dir = mkdtempSync(join(tmpdir(), "pixie-px-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", `/CN=${name}`, "-addext", `subjectAltName=DNS:${name}`, "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-days", "1"], { stdio: "ignore" });
  return { key: readFileSync(join(dir, "k.pem"), "utf8"), cert: readFileSync(join(dir, "c.pem"), "utf8") };
}

/** A pair of connected byte streams, as the broker's splice gives the caller and the executor. */
function pipePair(): [Duplex, Duplex] {
  const ab = new PassThrough();
  const ba = new PassThrough();
  const a = Duplex.from({ readable: ba, writable: ab } as never) as Duplex;
  const b = Duplex.from({ readable: ab, writable: ba } as never) as Duplex;
  return [a, b];
}

describe("the pixie client on a hosted executor (design §9.5)", () => {
  it("ends TLS for a public connection with the connector's certificate and hands the request to the listener, Host kept", async () => {
    const pair = selfSigned("*.ex-1a2b3c4d.public.example.dev");
    const edge: Server = createServer((req, res) => res.end(JSON.stringify({ host: req.headers.host, proto: req.headers["x-forwarded-proto"] })));
    await new Promise<void>((r) => edge.listen(0, "127.0.0.1", () => r()));
    closers.push(() => new Promise<void>((r) => { edge.closeAllConnections(); edge.close(() => r()); }));
    const edgePort = (edge.address() as { port: number }).port;

    let serve: ((stream: Duplex, name: string) => void) | null = null;
    const provider = pixieProvider({ certificate: async () => pair, connections: (cb) => { serve = cb; } });
    const x = new PublicExposer({ port: 0, provider });
    await x.start();
    closers.push(() => x.stop());
    const host = "hooks-k3f9x2a7qd.ex-1a2b3c4d.public.example.dev";
    x.register("env_1", [{ route: "hooks", hostname: host }], async () => ({ host: "127.0.0.1", port: edgePort }));
    expect(x.state()).toEqual({ connected: true });

    // The caller's end of what the broker spliced: a TLS client to the public name.
    const [caller, executorSide] = pipePair();
    serve!(executorSide, host);
    const tls = tlsConnect({ socket: caller as never, servername: host, ca: pair.cert });
    const body = await new Promise<string>((resolve, reject) => {
      tls.on("secureConnect", () => tls.write(`GET /api/hello HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`));
      let out = "";
      tls.on("data", (d) => (out += d));
      tls.on("end", () => resolve(out));
      tls.on("error", reject);
    });
    expect(JSON.parse(body.split("\r\n\r\n")[1]!)).toEqual({ host, proto: "https" });
  });

  it("reports no certificate as the provider's error, and serves nothing", async () => {
    const provider = pixieProvider({ certificate: async () => null, connections: () => {} });
    const x = new PublicExposer({ port: 0, provider });
    await x.start();
    closers.push(() => x.stop());
    expect(x.state()).toEqual({ connected: false, error: "no certificate for this connector's public names yet; envd tries again in 15 minutes, and at its next start" });
  });
});

describe("renewing the connector's certificate (design §9.5)", () => {
  it("is due with no certificate, or with 30 days or fewer left", () => {
    const day = 86_400_000;
    expect(renewDue(null, 0)).toBe(true);
    expect(renewDue({ notAfter: 31 * day }, 0)).toBe(false);
    expect(renewDue({ notAfter: 30 * day }, 0)).toBe(true);
  });
});

void request;

describe("the executor's link to the broker (design §9.5)", () => {
  it("dials the data websocket a public message names and hands its bytes to the pixie client, with the name", async () => {
    const { WebSocketServer } = await import("ws");
    const { ExecutorLink } = await import("../src/relay/ws.js");
    const wss = new WebSocketServer({ port: 0 });
    closers.push(() => new Promise<void>((r) => { for (const c of wss.clients) c.terminate(); wss.close(() => r()); }));
    const port = (wss.address() as { port: number }).port;
    const dataGot: Buffer[] = [];
    wss.on("connection", (ws, req) => {
      // As the broker does, the message comes later than the link's opening: when a caller connects.
      if (req.url === "/v1/executor") setTimeout(() => ws.send(JSON.stringify({ type: "public", sessionId: "0b5c1f3e-2a4d-4e6f-8a1b-9c0d1e2f3a4b", name: "hooks-k3f9x2a7qd.ex-1a2b3c4d.public.example.dev" })), 100);
      else if (req.url === "/v1/data/0b5c1f3e-2a4d-4e6f-8a1b-9c0d1e2f3a4b") {
        ws.on("message", (m: Buffer) => dataGot.push(m));
        ws.send(Buffer.from("hello from the caller"), { binary: true });
      }
    });
    const served: { name: string; first: string }[] = [];
    const link = new ExecutorLink({
      brokerUrl: `ws://127.0.0.1:${port}`, tls: { cert: "", key: "" }, serve: () => {},
      servePublic: (stream, name) => {
        stream.once("data", (d: Buffer) => { served.push({ name, first: d.toString() }); stream.write(Buffer.from("hello back")); });
      },
    });
    closers.push(() => link.stop());
    await link.start();
    for (let i = 0; i < 50 && !(served.length && dataGot.length); i++) await new Promise((r) => setTimeout(r, 50));
    expect(served).toEqual([{ name: "hooks-k3f9x2a7qd.ex-1a2b3c4d.public.example.dev", first: "hello from the caller" }]);
    expect(Buffer.concat(dataGot).toString()).toBe("hello back");
  });
});

describe("pixie.ai on a hosted executor, from the first public names to a served request (design §9.5)", () => {
  it("gets the certificate for the names' domain, writing the check through the control plane, then serves a connection", async () => {
    const { hostedPixie } = await import("../src/public/hosted.js");
    const { silentLogger } = await import("../src/log.js");
    const domain = "ex-1a2b3c4d.public.example.dev";
    const pair = selfSigned(`*.${domain}`);
    const asked: string[] = [];
    const challenges: (string | null)[] = [];
    const states: unknown[] = [];
    const px = hostedPixie({
      stateDir: mkdtempSync(join(tmpdir(), "pixie-hosted-")), log: silentLogger,
      challenge: async (v) => { challenges.push(v); },
      report: (s) => states.push(s),
      activity: () => {},
      acme: async (o) => { asked.push(o.name); await o.challenge("token-1"); await o.store.save(pair); await o.challenge(null); return true; },
    });
    closers.push(() => px.stop());
    const edge: Server = createServer((req, res) => res.end(JSON.stringify({ host: req.headers.host, proto: req.headers["x-forwarded-proto"] })));
    await new Promise<void>((r) => edge.listen(0, "127.0.0.1", () => r()));
    closers.push(() => new Promise<void>((r) => { edge.closeAllConnections(); edge.close(() => r()); }));
    const host = `hooks-k3f9x2a7qd.${domain}`;
    px.names.register("env_1", [{ route: "hooks", hostname: host }], async () => ({ host: "127.0.0.1", port: (edge.address() as { port: number }).port }));
    for (let i = 0; i < 50 && !states.some((s) => (s as { connected: boolean }).connected); i++) await new Promise((r) => setTimeout(r, 50));
    expect(asked).toEqual([`*.${domain}`]);
    expect(challenges).toEqual(["token-1", null]);
    expect(states.at(-1)).toEqual({ connected: true });

    const [caller, executorSide] = pipePair();
    px.serve(executorSide, host);
    const tls = tlsConnect({ socket: caller as never, servername: host, ca: pair.cert });
    const body = await new Promise<string>((resolve, reject) => {
      tls.on("secureConnect", () => tls.write(`GET / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`));
      let out = "";
      tls.on("data", (d) => (out += d));
      tls.on("end", () => resolve(out));
      tls.on("error", reject);
    });
    expect(JSON.parse(body.split("\r\n\r\n")[1]!)).toEqual({ host, proto: "https" });
  });
});

describe("a failed certificate attempt on a hosted executor (design §9.5)", () => {
  it("is tried again within minutes, not at the next 12-hour renewal", async () => {
    const { hostedPixie } = await import("../src/public/hosted.js");
    const { silentLogger } = await import("../src/log.js");
    let tries = 0;
    const px = hostedPixie({
      stateDir: mkdtempSync(join(tmpdir(), "pixie-hosted-")), log: silentLogger,
      challenge: async () => {}, report: () => {}, activity: () => {},
      acme: async () => { tries++; if (tries === 1) throw new Error("No TXT record found"); return true; },
      retryMs: 50,
    });
    closers.push(() => px.stop());
    px.names.register("env_1", [{ route: "hooks", hostname: "hooks-k3f9x2a7qd.ex-1a2b3c4d.public.example.dev" }], async () => ({ host: "127.0.0.1", port: 9 }));
    for (let i = 0; i < 100 && tries < 2; i++) await new Promise((r) => setTimeout(r, 20));
    expect(tries).toBe(2);
  });
});
