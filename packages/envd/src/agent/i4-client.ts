/**
 * I4 for the account executor (design §5.4, §13.5 Routes): one HTTP/2 connection with mutual TLS to the hosted control
 * plane, carrying claim (a long-poll), report, describe and the image records, every body naming this release's
 * protocol. Enrollment comes first, with the one-time token and a CSR for the executor's P-256 TLS key; what it
 * returns (the certificate, the CA chain, the grant key and the broker's URL) is kept next to the relay key, so a
 * restarted executor claims jobs and checks grants without enrolling again.
 */
import { webcrypto } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect, type ClientHttp2Session } from "node:http2";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";
import * as x509 from "@peculiar/x509";
import type { JWK } from "jose";
import type { BuildRecord, BuildRequest, ResolvedImage } from "../protocol/images.js";
import { I4_PROTOCOL, type AgentCaps, type ImageRecords, type Job, type JobReport, type JobSource } from "../protocol/jobs.js";
import type { EnvDescription, EnvDirectory } from "../protocol/live.js";
import { fingerprint, generateKeyPair, keyPairFrom, type KeyPair } from "../relay/noise.js";
import type { SecretFiles } from "../runtime/types.js";

x509.cryptoProvider.set(webcrypto as unknown as Crypto);

export interface Enrolled { relay: KeyPair; cert: string; key: string; caChain: string; grantKey: JWK; brokerUrl: string }

const ALG = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" } as const;

async function csrFor(executorId: string): Promise<{ csr: string; key: string }> {
  const keys = await webcrypto.subtle.generateKey(ALG, true, ["sign", "verify"]) as unknown as { privateKey: CryptoKey; publicKey: CryptoKey };
  const csr = await x509.Pkcs10CertificateRequestGenerator.create({ name: `CN=${executorId}`, keys, signingAlgorithm: ALG });
  const der = Buffer.from(await webcrypto.subtle.exportKey("pkcs8", keys.privateKey as webcrypto.CryptoKey));
  return { csr: csr.toString("pem"), key: `-----BEGIN PRIVATE KEY-----\n${der.toString("base64").match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n` };
}

function postJson(url: string, body: unknown, ca?: string): Promise<{ status: number; json: any }> {
  const data = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = httpsRequest(url, { method: "POST", ...(ca ? { ca } : {}), headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => { try { resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString() || "{}") }); } catch (e) { reject(e); } });
    });
    req.on("error", reject);
    req.end(data);
  });
}

/**
 * The executor's keys and certificate in `dir` (0600 files): the X25519 relay key made at first boot, then
 * enrollment's answer. Enrolls only when there is no certificate yet. `publish` records the relay key's fingerprint
 * where the stack's output reads it (SSM `/pixie-env/<id>/relay-key`).
 */
export async function enrolled(o: {
  dir: string; executorId: string; i4Url: string; token?: string; accountId: string; region: string; caps: AgentCaps; ca?: string;
  publish?: (fingerprint: string) => Promise<void>;
  /** Secrets Manager under pixie-env/<executor id>/ (ACX-4): `relay-key`, and `enrollment` with the rest. */
  keep?: SecretFiles;
}): Promise<Enrolled> {
  mkdirSync(o.dir, { recursive: true, mode: 0o700 });
  const f = (n: string) => join(o.dir, n);
  const put = (n: string, v: string) => writeFileSync(f(n), v, { mode: 0o600 });
  // A replacement instance finds its predecessor's keys and certificate there, and never enrolls again.
  // restore leaves files already here, and says whether Secrets Manager holds the secret at all.
  const kept = { relay: !!o.keep && await o.keep.restore("relay-key", o.dir), enrollment: !!o.keep && await o.keep.restore("enrollment", o.dir) };
  if (!existsSync(f("relay.key"))) put("relay.key", Buffer.from(generateKeyPair().privateKey).toString("base64"));
  // Saved on every start until a restore finds it, so a save that failed once is made good by the next start.
  if (o.keep && !kept.relay) await o.keep.save("relay-key", o.dir, ["relay.key"]);
  const relay = keyPairFrom(Buffer.from(readFileSync(f("relay.key"), "utf8"), "base64"));
  await o.publish?.(fingerprint(relay.publicKey));
  if (!existsSync(f("tls.crt"))) {
    if (!o.token) throw new Error("this executor hasn't enrolled: pass --enroll-token");
    const { csr, key } = await csrFor(o.executorId);
    const r = await postJson(new URL("/v1/executor/enroll", o.i4Url).toString(), {
      protocol: I4_PROTOCOL, token: o.token, executorId: o.executorId, csr, relayKey: Buffer.from(relay.publicKey).toString("base64"),
      accountId: o.accountId, region: o.region, caps: o.caps,
    }, o.ca);
    if (r.status !== 200) throw new Error(`enrollment failed: ${r.json?.error?.message ?? r.status}`);
    put("tls.key", key);
    put("ca.crt", String(r.json.caChain));
    put("grant.jwk", JSON.stringify(r.json.grantKey));
    put("broker.url", String(r.json.brokerUrl));
    put("tls.crt", String(r.json.certificate));
  }
  if (o.keep && !kept.enrollment) await o.keep.save("enrollment", o.dir, ["tls.key", "ca.crt", "grant.jwk", "broker.url", "tls.crt"]);
  return {
    relay, cert: readFileSync(f("tls.crt"), "utf8"), key: readFileSync(f("tls.key"), "utf8"), caChain: readFileSync(f("ca.crt"), "utf8"),
    grantKey: JSON.parse(readFileSync(f("grant.jwk"), "utf8")) as JWK, brokerUrl: readFileSync(f("broker.url"), "utf8").trim(),
  };
}

/** A call the control plane refused: its HTTP status and the `error.code` of its body, when it sent one. */
export class I4Refusal extends Error {
  constructor(path: string, readonly status: number, readonly code: string | undefined, message: string) {
    super(`I4 ${path} answered ${status}: ${message}`);
  }
}

/** I4's executor side over HTTP/2 with the executor's certificate: JobSource, EnvDirectory and ImageRecords. */
export class I4Client implements JobSource, EnvDirectory, ImageRecords {
  private session: ClientHttp2Session | null = null;
  /**
   * The organization each job, environment and build is for, as the jobs this executor claimed named it. An executor
   * that serves several organizations names it again on every call it makes for them; one that serves a single
   * organization never learns any, and sends none.
   */
  private readonly tenants = new Map<string, string>();

  constructor(private readonly d: {
    url: string; cert: string; key: string; ca?: string; protocol?: number;
    /** The control plane's protocol, when it's newer than this executor's, or when it refuses this one (ACX-7). */
    onNewerProtocol?: (serverProtocol: number) => void;
  }) {}

  private conn(): ClientHttp2Session {
    if (!this.session || this.session.closed || this.session.destroyed) {
      const s = connect(this.d.url, { cert: this.d.cert, key: this.d.key, ...(this.d.ca ? { ca: this.d.ca } : {}) });
      s.on("error", () => {});
      s.on("close", () => { if (this.session === s) this.session = null; });
      this.session = s;
    }
    return this.session;
  }

  async post<T>(path: string, body: Record<string, unknown>): Promise<T> {
    const data = JSON.stringify({ ...body, protocol: this.d.protocol ?? I4_PROTOCOL });
    const { status, text } = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = this.conn().request({ ":method": "POST", ":path": path, "content-type": "application/json" });
      let status = 0;
      const chunks: Buffer[] = [];
      req.on("response", (h) => (status = Number(h[":status"])));
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => resolve({ status, text: Buffer.concat(chunks).toString() }));
      req.on("error", reject);
      req.end(data);
    });
    const json = text ? JSON.parse(text) : {};
    const own = this.d.protocol ?? I4_PROTOCOL;
    if (typeof json?.protocol === "number" && json.protocol > own) this.d.onNewerProtocol?.(json.protocol);
    if (status === 426) this.d.onNewerProtocol?.(own + 1);
    if (status !== 200) {
      const code = typeof json?.error?.code === "string" ? json.error.code : undefined;
      throw new I4Refusal(path, status, code, json?.error?.message ?? text);
    }
    return json as T;
  }

  /** `{ tenant }` for a call about this job, environment or build, when a claimed job named its organization. */
  private for(id: string | undefined): { tenant?: string } {
    const tenant = id === undefined ? undefined : this.tenants.get(id);
    return tenant ? { tenant } : {};
  }

  /**
   * An environment's organization, learned outside a job: from a relay stream, once the control plane has confirmed
   * the environment is that organization's. A job's own word is never replaced.
   */
  learn(envId: string, tenant: string): void {
    if (!this.tenants.has(envId)) this.tenants.set(envId, tenant);
  }

  async claim(_agentId: string, caps: AgentCaps, waitMs: number): Promise<Job | null> {
    const job = (await this.post<{ job: Job | null }>("/v1/executor/claim", { caps, waitMs })).job;
    if (job?.tenant) {
      this.tenants.set(job.id, job.tenant);
      if (job.envId) this.tenants.set(job.envId, job.tenant);
      const buildId = (job.payload as { buildId?: unknown }).buildId;
      if (typeof buildId === "string") this.tenants.set(buildId, job.tenant);
    }
    return job;
  }
  async report(r: JobReport): Promise<{ cancel: boolean }> {
    const body = { report: r, ...this.for(r.jobId) };
    // A job's organization is needed until its last report; the environment's and the build's stay.
    if (r.status !== "progress") this.tenants.delete(r.jobId);
    return this.post("/v1/executor/report", body);
  }
  async describe(envIds: string[], tenant?: string): Promise<EnvDescription[]> {
    return (await this.post<{ envs: EnvDescription[] }>("/v1/executor/describe", { envIds, ...(tenant ? { tenant } : this.for(envIds[0])) })).envs;
  }
  async resolve(envId: string, images: { repo: string; tag: string }[]): Promise<ResolvedImage[]> {
    return (await this.post<{ images: ResolvedImage[] }>("/v1/executor/images/resolve", { envId, images, ...this.for(envId) })).images;
  }
  /** Hosted, `request` is content-free and names the whole request's hash (design §13.1). */
  async request(envId: string, generation: number, request: BuildRequest & { requestHash?: string }): Promise<BuildRecord> {
    const build = (await this.post<{ build: BuildRecord }>("/v1/executor/images/request", { envId, generation, request, ...this.for(envId) })).build;
    const tenant = this.tenants.get(envId);
    if (tenant && build?.buildId) this.tenants.set(build.buildId, tenant);
    return build;
  }
  /**
   * A project as the control plane and an image build job know it: this executor keys a tenant's project by
   * organization and name, and the call about the env names the organization on its own.
   */
  bareProject(envId: string, project: string): string {
    const tenant = this.tenants.get(envId);
    return tenant && project.startsWith(`${tenant}.`) ? project.slice(tenant.length + 1) : project;
  }
  async wait(buildId: string, timeoutSeconds: number): Promise<BuildRecord> {
    return (await this.post<{ build: BuildRecord }>("/v1/executor/images/wait", { buildId, timeoutSeconds, ...this.for(buildId) })).build;
  }
  async release(envId: string, buildId?: string): Promise<void> { await this.post("/v1/executor/images/release", { envId, ...(buildId ? { buildId } : {}), ...this.for(envId) }); }

  /** Writes or clears the ACME check under this executor's own name, for its pixie.ai certificate (design §9.5). */
  async publicChallenge(value: string | null): Promise<void> { await this.post("/v1/executor/public/challenge", { value }); }
  /** Reports the pixie.ai client's state, which status shows beside each public route. */
  async publicState(state: { connected: boolean; error?: string }): Promise<void> { await this.post("/v1/executor/public/state", state); }
  /** Public requests as activity for the idle timer, and the sleeping envs a request asked to wake. */
  async activity(envIds: string[], wake: string[], tenant?: string): Promise<void> {
    await this.post("/v1/executor/activity", { envIds, wake, ...(tenant ? { tenant } : this.for(envIds[0] ?? wake[0] ?? "")) });
  }

  close(): void { this.session?.close(); }
}
