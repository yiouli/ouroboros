/**
 * The image API's builder (design §5.7): runs one image_build job to the build's end on a builder, the
 * operator's own Docker or the region's builder VM. Each build runs as a runner detached from envd, so
 * it finishes while envd is away; the next attempt of its job reads result.json first, then looks for
 * the runner, and starts nothing if either is there. What differs between the two builders is behind
 * BuilderHost: where files are, how the runner starts and stops, and where secrets wait for it.
 */
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { gzipSync } from "node:zlib";
import type { BuildEnded, BuilderStatus, BuildRecord, BuildRequest, ContextSource, ReadFile, RunnerResult } from "../../protocol/images.js";
import type { JobPayloads } from "../../protocol/jobs.js";
import type { HostTransport, StepContext } from "../../runtime/types.js";
import type { SecretResolver } from "../executor.js";
import { classify, TAG_EXISTS, type Classified } from "./classify.js";
import { ContextError, materialize, type ContextHost } from "./context.js";
import type { RunPlan } from "./runner.js";
import { BuildServices, expandServiceUrls, ServiceError, type ServiceLease } from "./service.js";

/** A presence check of a recorded build's output (I5 imageCheck). */
export interface ImageCheck { output: BuildRequest["output"]; manifestDigest: string; requestHash: string }

/** Secrets as the runner will find them: where buildx reads each one, and the deploy keys' agents. */
export interface StagedSecrets { secretsDir: string | null; secretArgs: string[]; ssh: RunPlan["ssh"]; vm?: { stageDir: string } }

/** Why a build may not push to a tag that already holds an image envd didn't record as built (BLD-16). */
export function conflictDetail(repo: string, tag: string, digest: string | null): string {
  return `conflict: tag ${repo}:${tag} already holds ${digest ?? "an image"}, which envd didn't record as built; `
    + `an admin who trusts it can adopt it with admin.imageAdopt, and the next build finds it present`;
}

/** What differs between the local builder and the builder VM. Paths are on the builder. */
export interface BuilderHost {
  /** git/, files/, builds/<id>/ (context, log, result.json). */
  readonly root: string;
  /** Commands on the builder: docker, git, sh. */
  readonly run: HostTransport["run"];
  /** How often to look for a runner's result. */
  readonly pollMs: number;
  readText(path: string): Promise<string | null>;
  /** Up to `max` bytes from `from`, and the file's size; null when there is no such file. */
  readBytes(path: string, from: number, max: number): Promise<{ data: Buffer; size: number } | null>;
  /** The last `max` bytes, and the file's size. */
  readTail(path: string, max: number): Promise<{ data: Buffer; size: number } | null>;
  writeText(path: string, content: string, mode?: number): Promise<void>;
  appendText(path: string, text: string): Promise<void>;
  removeTree(path: string): Promise<void>;
  makeDir(path: string): Promise<void>;
  /** How contexts reach the builder. */
  context(log: (m: string) => void): ContextHost;
  /** Puts the resolved secrets and keys where only this build's runner reads them. */
  stageSecrets(dir: string, buildId: string, secrets: { id: string; value: string }[], keys: { id: string; key: string }[]): Promise<StagedSecrets>;
  /** Removes staged secrets of a runner that never started. */
  unstageSecrets(staged: StagedSecrets): Promise<void>;
  /** buildx flags of this builder, such as the build's cgroup parent. */
  buildxArgs(buildId: string): string[];
  /** The output flags of a push: buildx pushes itself, or loads for the runner to push. */
  pushOutput(ref: string, repo: string): { args: string[]; push: { ref: string; repo: string } | null };
  startRunner(plan: RunPlan, buildId: string, memoryGb: number | undefined): Promise<void>;
  runnerAlive(dir: string, buildId: string): Promise<boolean>;
  /** SIGTERM to the runner, which interrupts buildx and ends as cancelled. */
  cancelRunner(dir: string, buildId: string): Promise<void>;
  /** Clears what a runner that died without its cleanup left behind: buildx, its ssh-agents, its secrets. */
  reapRunner(dir: string, buildId: string): Promise<void>;
  /** Called on every poll while a build runs; the builder VM hears from envd this way. */
  waiting(): Promise<void>;
  /** The manifest digest a pushed tag holds, or null. */
  pushedDigest(registry: string, repo: string, tag: string): Promise<string | null>;
}

export interface ImageBuilderDeps {
  /** envd's side: builds/<id>/record.json, request.json and services.json. */
  recordsDir: string;
  secrets: SecretResolver;
  /** The registry push outputs go to, e.g. localhost:5000 or an ECR registry. */
  registry?: string;
  services?: BuildServices;
}

const LOG_TAIL_LINES = 20;
const CLASSIFY_TAIL_BYTES = 64 * 1024;
const MAX_LOG_PAGE = 4 * 1024 * 1024;
export const BUILD_RETENTION_MS = 14 * 86_400_000;

export class ImageBuilder {
  readonly services: BuildServices;
  /** Leases of builds this process is waiting on, so a service is retired only once unused. */
  private readonly leases = new Map<string, ServiceLease[]>();
  /** The newest image a build asked for, by `project/name`: the one a service keeps when it retires older ones. */
  private readonly newest = new Map<string, string>();

  constructor(protected readonly deps: ImageBuilderDeps, protected host: BuilderHost) {
    this.services = deps.services ?? new BuildServices(host.run);
  }

  protected buildDir(id: string): string {
    return posix.join(this.host.root, "builds", id);
  }

  private recordDir(id: string): string {
    return join(this.deps.recordsDir, id);
  }

  /** Runs one image_build job to the build's end, reattaching to a runner that is already going. */
  async build(p: JobPayloads["image_build"], ctx: StepContext): Promise<BuildEnded> {
    const dir = this.buildDir(p.buildId);
    const rec = this.recordDir(p.buildId);
    await mkdir(rec, { recursive: true, mode: 0o700 });
    let result = await this.readResult(dir);
    if (result) ctx.log({ level: "info", msg: "the build finished while envd was away; reading its result" });
    else if (await this.host.runnerAlive(dir, p.buildId)) ctx.log({ level: "info", msg: "the build is still running; reattaching" });
    else {
      // A directory from an attempt whose runner never started, or died, holds nothing worth keeping
      // once what that runner left behind is cleared.
      await this.host.reapRunner(dir, p.buildId);
      await this.host.removeTree(dir);
      await this.host.makeDir(dir);
      await writeFile(join(rec, "request.json"), JSON.stringify(p.request), { mode: 0o600 });
      result = await this.start(p, dir, rec, ctx);
    }
    result ??= await this.waitResult(dir, p.buildId, ctx);
    return this.finish(p, dir, rec, result, ctx.signal.aborted);
  }

  /** Materializes the contexts, opens the services and starts the runner. Returns a result only when it can't start. */
  private async start(p: JobPayloads["image_build"], dir: string, rec: string, ctx: StepContext): Promise<RunnerResult | null> {
    const req = p.request;
    const startedAt = Date.now();
    const fail = async (status: RunnerResult["status"], msg: string): Promise<RunnerResult> => {
      await this.host.appendText(posix.join(dir, "log"), `pixie: ${msg}\n`);
      return { status, exitCode: 1, builderVersion: "", startedAt, endedAt: Date.now(), detail: msg };
    };
    const contexts: Record<string, string> = {};
    let sent = 0;
    try {
      const host = this.host.context((msg: string) => ctx.log({ level: "info", msg }));
      contexts[""] = posix.join(dir, "context", "main");
      const all: [string, ContextSource][] = [["", req.context], ...Object.entries(req.namedContexts ?? {}).map(([n, c]) => [n, c] as [string, ContextSource])];
      for (const [name, c] of all) {
        if (name) contexts[name] = posix.join(dir, "context", `named-${name}`);
        const m = await materialize(c, contexts[name]!, host);
        sent += m.packBytes + m.inlineBytes;
      }
    } catch (e) {
      if (e instanceof ContextError) return fail("context", e.message);
      throw e;
    }
    await this.host.appendText(posix.join(dir, "log"), `pixie: context sent ${sent} bytes to the builder\n`);
    // Everything that can still refuse the build runs before a secret reaches disk or a lease is kept,
    // because only the runner removes the secrets.
    const secretValues: { id: string; value: string }[] = [];
    for (const s of req.secrets ?? []) secretValues.push({ id: s.id, value: await this.resolve(p.secrets[s.id], `secret ${s.ref}`) });
    const keyValues: { id: string; key: string }[] = [];
    for (const s of req.ssh ?? []) keyValues.push({ id: s.id, key: await this.resolve(p.sshKeys[s.id], `deploy key ${s.keyRef}`) });
    const out = this.outputArgs(req);
    const leases: ServiceLease[] = [];
    try {
      for (const s of req.services ?? []) {
        leases.push(await this.services.lease(req.project, s));
        this.newest.set(`${req.project}/${s.name}`, s.image);
      }
    } catch (e) {
      await this.releaseAll(leases);
      if (e instanceof ServiceError) return fail("service", e.message);
      throw e;
    }
    const buildArgs = Object.entries(expandServiceUrls(req.args ?? {}, leases)).flatMap(([k, v]) => ["--build-arg", `${k}=${v}`]);
    if (buildArgs.some((a) => /\{\{services\./.test(a))) {
      await this.releaseAll(leases);
      return fail("service", "an arg names a build-time service the request doesn't list");
    }
    await writeFile(join(rec, "services.json"), JSON.stringify(leases), { mode: 0o600 });
    this.leases.set(p.buildId, leases);
    let staged: StagedSecrets | null = null;
    try {
      staged = await this.host.stageSecrets(dir, p.buildId, secretValues, keyValues);
      await this.host.startRunner({
        dir, deadlineSeconds: req.deadlineSeconds, requires: req.requires ?? [], imageRef: out.imageRef, readFiles: req.readFiles ?? [],
        secretsDir: staged.secretsDir, ssh: staged.ssh,
        ...(staged.vm ? { vm: { stageDir: staged.vm.stageDir, push: out.push } } : {}),
        buildArgs: [
          "--progress=plain", "--provenance=false", "--sbom=false",
          ...this.host.buildxArgs(p.buildId),
          "--network", req.network === "none" ? "none" : "default",
          ...leases.flatMap((l) => ["--add-host", `${l.alias}:host-gateway`]),
          ...Object.entries(req.extraHosts ?? {}).flatMap(([h, ip]) => ["--add-host", `${h}:${ip}`]),
          ...Object.entries(contexts).filter(([n]) => n).flatMap(([n, d]) => ["--build-context", `${n}=${d}`]),
          "-f", posix.join(req.dockerfile.context ? contexts[req.dockerfile.context]! : contexts[""]!, req.dockerfile.path),
          ...(req.target ? ["--target", req.target] : []),
          ...buildArgs,
          ...(req.cache === "no-cache" ? ["--no-cache"] : []),
          "--label", `pixie.request-hash=${p.requestHash}`,
          ...staged.secretArgs, ...this.cacheArgs(p), ...out.args, contexts[""]!,
        ],
      }, p.buildId, req.memoryGb);
    } catch (e) {
      if (staged) await this.host.unstageSecrets(staged);
      this.leases.delete(p.buildId);
      await this.releaseAll(leases);
      throw e;
    }
    ctx.log({ level: "info", msg: `build started (deadline ${req.deadlineSeconds}s)` });
    return null;
  }

  private outputArgs(req: BuildRequest): { args: string[]; imageRef: string | null; push: { ref: string; repo: string } | null } {
    const o = req.output;
    if ("discard" in o) return { args: ["--output", "type=cacheonly"], imageRef: null, push: null };
    if ("load" in o) return { args: ["--load", "-t", o.load.ref], imageRef: o.load.ref, push: null };
    if (!this.deps.registry) throw new ServiceError("push needs registries.ecr.registry in the operator config");
    const repo = `${this.deps.registry}/${o.push.repo}`;
    const ref = `${repo}:${o.push.tag}`;
    return { ...this.host.pushOutput(ref, repo), imageRef: ref };
  }

  private async resolve(ref: string | undefined, what: string): Promise<string> {
    const v = ref ? await this.deps.secrets(ref) : null;
    if (v === null) throw new ServiceError(`${what} has no value in the operator profile`);
    return v;
  }

  private async readResult(dir: string): Promise<RunnerResult | null> {
    const raw = await this.host.readText(posix.join(dir, "result.json"));
    try {
      return raw ? (JSON.parse(raw) as RunnerResult) : null;
    } catch {
      return null;
    }
  }

  /** Polls for result.json. A cancel sends SIGTERM to the runner and keeps waiting for it to end. */
  private async waitResult(dir: string, buildId: string, ctx: StepContext): Promise<RunnerResult> {
    let cancelled = false;
    for (;;) {
      const r = await this.readResult(dir);
      if (r) return r;
      if (ctx.signal.aborted && !cancelled) {
        cancelled = true;
        ctx.log({ level: "info", msg: "cancelling the build" });
        await this.host.cancelRunner(dir, buildId);
      }
      if (!(await this.host.runnerAlive(dir, buildId))) {
        // The runner died without a result: the host lost it.
        await new Promise((r2) => setTimeout(r2, 500));
        const late = await this.readResult(dir);
        if (late) return late;
        return { status: "ok", exitCode: -1, builderVersion: "", startedAt: Date.now(), endedAt: Date.now() };
      }
      await this.host.waiting();
      await new Promise((r2) => setTimeout(r2, this.host.pollMs));
    }
  }

  private async finish(p: JobPayloads["image_build"], dir: string, rec: string, r: RunnerResult, cancelRequested: boolean): Promise<BuildEnded> {
    // A runner that died without its cleanup leaves buildx running and its secrets on disk.
    await this.host.reapRunner(dir, p.buildId);
    const leases = this.leases.get(p.buildId) ?? (JSON.parse(await readFile(join(rec, "services.json"), "utf8").catch(() => "[]")) as ServiceLease[]);
    this.leases.delete(p.buildId);
    const reports = await this.releaseAll(leases);
    for (const l of leases) {
      const use = p.request.services?.find((s) => s.name === l.name);
      if (use) await this.services.retire(p.request.project, l.name, this.newest.get(`${p.request.project}/${l.name}`) ?? use.image, this.leasedContainers());
    }
    const { tail, bytes } = await this.logTail(posix.join(dir, "log"));
    let c: Classified = r.exitCode === -1 && r.status === "ok"
      ? { outcome: "infrastructure", reason: "host_lost", detail: "the runner ended without a result" }
      : classify({ status: r.status, exitCode: r.exitCode, ...(r.oomKill !== undefined ? { oomKill: r.oomKill } : {}), ...(r.detail ? { detail: r.detail } : {}), cancelRequested, logTail: tail });
    if (c.reason === "push_failed" && "push" in p.request.output) c = await this.conflict(c, p.request.output.push, tail);
    const gb = (bytes: number) => Math.round((bytes / 1024 ** 3) * 10) / 10;
    const out: BuildEnded = { ...c, startedAt: r.startedAt, endedAt: r.endedAt,
      ...(r.memPeak !== undefined && r.diskUsed !== undefined ? { peak: { memoryGb: gb(r.memPeak), diskGb: gb(r.diskUsed), oom: (r.oomKill ?? 0) > 0 } } : {}) };
    if (c.outcome === "built") {
      const o = p.request.output;
      if ("load" in o) {
        const id = await this.cmd(["docker", "image", "inspect", "-f", "{{.Id}}", o.load.ref]);
        out.ref = o.load.ref;
        out.manifestDigest = id;
        out.configDigest = r.configDigest ?? id;
      } else if ("push" in o) {
        out.ref = `${this.deps.registry}/${o.push.repo}@${r.manifestDigest}`;
        if (r.manifestDigest) out.manifestDigest = r.manifestDigest;
        if (r.configDigest) out.configDigest = r.configDigest;
      }
      if (p.request.readFiles?.length) out.files = await this.readBack(dir, p.request.readFiles);
    }
    const content: Partial<BuildRecord> = {
      logTail: tail.slice(-LOG_TAIL_LINES), logBytes: bytes, builderVersion: r.builderVersion,
      ...(c.exitCode !== undefined ? { exitCode: c.exitCode } : {}), ...(c.failedStep ? { failedStep: c.failedStep } : {}),
      ...(c.detail ? { detail: c.detail } : {}), ...(out.files ? { files: out.files } : {}),
      ...(leases.length ? { services: Object.fromEntries(leases.map((l, i) => [l.name, reports[i]!])) } : {}),
    };
    await writeFile(join(rec, "record.json"), JSON.stringify(content), { mode: 0o600 });
    await this.keepLog(dir, rec);
    // The context is deleted when the build ends; the log stays for 14 days.
    await this.host.removeTree(posix.join(dir, "context"));
    return out;
  }

  /** A copy of a finished build's log beside its record, for a builder that isn't the local one. */
  /** buildx's cache import and export flags for this build; none unless a builder keeps its cache elsewhere. */
  protected cacheArgs(_p: JobPayloads["image_build"]): string[] {
    return [];
  }

  protected async keepLog(_dir: string, _rec: string): Promise<void> {}

  /**
   * A push refused because the tag already holds an image (design §5.7 The registry): envd never
   * trusts that image on its own, so the build fails naming the tag and the digest that holds it.
   */
  private async conflict(c: Classified, push: { repo: string; tag: string }, tail: string[]): Promise<Classified> {
    if (!tail.some((l) => TAG_EXISTS.test(l))) return c;
    const digest = await this.host.pushedDigest(this.deps.registry!, push.repo, push.tag).catch(() => null);
    return { ...c, detail: conflictDetail(push.repo, push.tag, digest) };
  }

  /** Each build-time service on the builder, with how many running builds use it. */
  protected async serviceStatus(): Promise<BuilderStatus["services"]> {
    const leases = [...this.leases.values()].flat();
    return (await this.services.list()).map(({ container, ...s }) => ({ ...s, activeBuilds: leases.filter((l) => l.container === container).length }));
  }

  private leasedContainers(): Set<string> {
    return new Set([...this.leases.values()].flat().map((l) => l.container));
  }

  private async releaseAll(leases: ServiceLease[]): Promise<{ report: string | null }[]> {
    return Promise.all(leases.map((l) => this.services.release(l)));
  }

  protected async cmd(argv: string[]): Promise<string> {
    const r = await this.host.run(argv);
    if (r.code !== 0) throw new Error(`${argv.slice(0, 3).join(" ")} failed: ${r.stderr.trim()}`);
    return r.stdout.trim();
  }

  /** The files the runner read back, by request path; null when the image has no such file. */
  private async readBack(dir: string, files: ReadFile[]): Promise<Record<string, string | null>> {
    const out: Record<string, string | null> = {};
    for (const [i, f] of files.entries()) out[f.path] = await this.host.readText(posix.join(dir, "files", String(i)));
    return out;
  }

  /** The last lines of a log, read from its last 64 KB, and its size. */
  protected async logTail(path: string): Promise<{ tail: string[]; bytes: number }> {
    const t = await this.host.readTail(path, CLASSIFY_TAIL_BYTES);
    if (!t) return { tail: [], bytes: 0 };
    const lines = t.data.toString("utf8").split("\n");
    if (t.data.length < t.size) lines.shift();
    while (lines.length && lines[lines.length - 1] === "") lines.pop();
    return { tail: lines.slice(-200), bytes: t.size };
  }

  // ---- I5: the image API's live calls --------------------------------------------

  /** A build's content fields (I5 buildContent): what the control plane's record omits. */
  async content(buildId: string): Promise<Partial<BuildRecord>> {
    const raw = await readFile(join(this.recordDir(buildId), "record.json"), "utf8").catch(() => null);
    if (raw) return JSON.parse(raw) as Partial<BuildRecord>;
    const { tail, bytes } = await this.logTail(posix.join(this.buildDir(buildId), "log"));
    return { logTail: tail.slice(-LOG_TAIL_LINES), logBytes: bytes };
  }

  /** Pages a build's log (I5 buildLog). `done` once the runner has written its result. */
  async log(buildId: string, req: { fromByte?: number; maxBytes?: number; gzip?: boolean }): Promise<{ data: string; nextByte: number; done: boolean }> {
    const dir = this.buildDir(buildId);
    const from = Math.max(0, req.fromByte ?? 0);
    const max = Math.min(Math.max(1, req.maxBytes ?? 256 * 1024), MAX_LOG_PAGE);
    const page = await this.logPage(buildId, from, max);
    const buf = page ?? Buffer.alloc(0);
    const done = (await this.readResult(dir)) !== null && !(await this.host.runnerAlive(dir, buildId));
    return { data: req.gzip ? gzipSync(buf).toString("base64") : buf.toString("utf8"), nextByte: from + buf.length, done };
  }

  protected async logPage(buildId: string, from: number, max: number): Promise<Buffer | null> {
    return (await this.host.readBytes(posix.join(this.buildDir(buildId), "log"), from, max))?.data ?? null;
  }

  /** Whether each recorded output still exists at its digest (I5 imageCheck), and files read back from it. */
  async check(images: ImageCheck[], readFiles?: ReadFile[]): Promise<{ present: boolean; files?: Record<string, string | null> }[]> {
    const out: { present: boolean; files?: Record<string, string | null> }[] = [];
    for (const i of images) {
      let ref: string | null = null;
      if ("load" in i.output) {
        const r = await this.host.run(["docker", "image", "inspect", "-f", '{{.Id}} {{index .Config.Labels "pixie.request-hash"}}', i.output.load.ref]);
        const [id, label] = r.stdout.trim().split(" ");
        if (r.code === 0 && id === i.manifestDigest && label === i.requestHash) ref = i.output.load.ref;
      } else if ("push" in i.output && this.deps.registry) {
        const digest = await this.host.pushedDigest(this.deps.registry, i.output.push.repo, i.output.push.tag);
        if (digest === i.manifestDigest) ref = `${this.deps.registry}/${i.output.push.repo}@${digest}`;
      }
      out.push({ present: ref !== null, ...(ref && readFiles?.length ? { files: await this.readFilesOf(ref, readFiles) } : {}) });
    }
    return out;
  }

  /** Reads files from an image with docker create and docker cp, never running it. */
  protected async readFilesOf(ref: string, files: ReadFile[]): Promise<Record<string, string | null>> {
    const out: Record<string, string | null> = {};
    const c = await this.host.run(["docker", "create", ref, "/pixie-none"]);
    if (c.code !== 0) return Object.fromEntries(files.map((f) => [f.path, null]));
    const ctr = c.stdout.trim().split("\n").pop()!;
    try {
      for (const f of files) {
        // docker cp fails when the image has no such file: exit 3 reads as null.
        const script = `t=$(mktemp); if docker cp -L "$1" - > "$t" 2>/dev/null; then tar -xOf "$t" | head -c ${f.maxBytes ?? 1024 * 1024}; rm -f "$t"; else rm -f "$t"; exit 3; fi`;
        const r = await this.host.run(["sh", "-c", script, "sh", `${ctr}:${f.path}`]);
        out[f.path] = r.code === 0 ? r.stdout : null;
      }
    } finally {
      await this.host.run(["docker", "rm", "-f", ctr]);
    }
    return out;
  }

  /** Removes envd's records of builds older than 14 days, and the builder's directories of them when `builderToo`. */
  protected async pruneRecords(now: number, retentionMs: number, skip: (id: string) => Promise<boolean>): Promise<string[]> {
    const removed: string[] = [];
    const ids = await readdir(this.deps.recordsDir).catch(() => [] as string[]);
    for (const id of ids) {
      const st = await stat(join(this.deps.recordsDir, id)).catch(() => null);
      if (!st || now - st.mtimeMs < retentionMs || (await skip(id))) continue;
      await rm(join(this.deps.recordsDir, id), { recursive: true, force: true });
      removed.push(id);
    }
    return removed;
  }
}

