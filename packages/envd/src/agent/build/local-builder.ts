/**
 * The `local` builder kind (design §5.7 The local builder): the image API on the operator's own
 * Docker. Each build's runner runs under `setsid` in a session of its own, so it finishes while envd is
 * away, and its secrets sit in a 0700 temporary directory removed when the runner exits. Builds share
 * the operator's kernel, a lower isolation tier like local Docker environments.
 */
import { appendFile, mkdir, mkdtemp, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BuilderStatus } from "../../protocol/images.js";
import type { HostTransport } from "../../runtime/types.js";
import type { SecretResolver } from "../executor.js";
import type { ContextHost } from "./context.js";
import { BUILD_RETENTION_MS, ImageBuilder, type BuilderHost, type StagedSecrets } from "./image-builder.js";
import { cancelRunner, reapRunner, runnerPid, startRunner, type RunPlan } from "./runner.js";
import { BuildServices } from "./service.js";

export { BUILD_RETENTION_MS, type ImageCheck } from "./image-builder.js";

export interface LocalBuilderDeps {
  /** The builder's own state: git/, files/, builds/<id>/ (context, log, result.json). */
  root: string;
  /** envd's side: builds/<id>/record.json and request.json. */
  recordsDir: string;
  run: HostTransport["run"];
  secrets: SecretResolver;
  /** The registry push outputs go to, e.g. localhost:5000 or an ECR registry. */
  registry?: string;
  services?: BuildServices;
  /** How often to look for the runner's result. */
  pollMs?: number;
  /** A cgroup the builds' RUN steps go under, e.g. a memory-capped slice (PIXIE_ENV_BUILD_CGROUP_PARENT). */
  cgroupParent?: string;
}

/** The operator's own Docker and filesystem. */
class LocalBuilderHost implements BuilderHost {
  readonly root: string;
  readonly run: HostTransport["run"];
  readonly pollMs: number;

  constructor(private readonly deps: LocalBuilderDeps) {
    this.root = deps.root;
    this.run = deps.run;
    this.pollMs = deps.pollMs ?? 500;
  }

  readText(path: string): Promise<string | null> {
    return readFile(path, "utf8").catch(() => null);
  }

  async readBytes(path: string, from: number, max: number): Promise<{ data: Buffer; size: number } | null> {
    const fh = await open(path, "r").catch(() => null);
    if (!fh) return null;
    try {
      const { size } = await fh.stat();
      const b = Buffer.alloc(max);
      const { bytesRead } = await fh.read(b, 0, max, from);
      return { data: b.subarray(0, bytesRead), size };
    } finally {
      await fh.close();
    }
  }

  async readTail(path: string, max: number): Promise<{ data: Buffer; size: number } | null> {
    const fh = await open(path, "r").catch(() => null);
    if (!fh) return null;
    try {
      const { size } = await fh.stat();
      const len = Math.min(size, max);
      const b = Buffer.alloc(len);
      await fh.read(b, 0, len, size - len);
      return { data: b, size };
    } finally {
      await fh.close();
    }
  }

  async writeText(path: string, content: string, mode = 0o600): Promise<void> {
    await writeFile(path, content, { mode });
  }

  async appendText(path: string, text: string): Promise<void> {
    await appendFile(path, text);
  }

  async removeTree(path: string): Promise<void> {
    await rm(path, { recursive: true, force: true });
  }

  async makeDir(path: string): Promise<void> {
    await mkdir(path, { recursive: true });
  }

  /** Git and the context's files are on this machine, whatever runs Docker. */
  context(log: (m: string) => void): ContextHost {
    return { root: this.root, log };
  }

  async stageSecrets(_dir: string, _id: string, secrets: { id: string; value: string }[], keys: { id: string; key: string }[]): Promise<StagedSecrets> {
    if (!secrets.length && !keys.length) return { secretsDir: null, secretArgs: [], ssh: [] };
    const secretsDir = await mkdtemp(join(tmpdir(), "pixie-build-secrets-"));
    const secretArgs: string[] = [];
    const ssh: RunPlan["ssh"] = [];
    for (const s of secrets) {
      await writeFile(join(secretsDir, `secret-${s.id}`), s.value, { mode: 0o600 });
      secretArgs.push("--secret", `id=${s.id},src=${join(secretsDir, `secret-${s.id}`)}`);
    }
    for (const s of keys) {
      await writeFile(join(secretsDir, `key-${s.id}`), s.key.endsWith("\n") ? s.key : `${s.key}\n`, { mode: 0o600 });
      ssh.push({ id: s.id, keyFile: join(secretsDir, `key-${s.id}`) });
      secretArgs.push("--ssh", `${s.id}=${join(secretsDir, `ssh-${s.id}.sock`)}`);
    }
    return { secretsDir, secretArgs, ssh };
  }

  async unstageSecrets(staged: StagedSecrets): Promise<void> {
    if (staged.secretsDir) await rm(staged.secretsDir, { recursive: true, force: true });
  }

  buildxArgs(): string[] {
    return this.deps.cgroupParent ? ["--cgroup-parent", this.deps.cgroupParent] : [];
  }

  pushOutput(ref: string): { args: string[]; push: null } {
    return { args: ["--push", "-t", ref], push: null };
  }

  async startRunner(plan: RunPlan): Promise<void> {
    await startRunner(plan);
  }

  async runnerAlive(dir: string): Promise<boolean> {
    return runnerPid(dir) !== null;
  }

  async cancelRunner(dir: string): Promise<void> {
    cancelRunner(dir);
  }

  reapRunner(dir: string): Promise<void> {
    return reapRunner(dir);
  }

  async waiting(): Promise<void> {}

  async pushedDigest(registry: string, repo: string, tag: string): Promise<string | null> {
    const r = await this.run(["docker", "buildx", "imagetools", "inspect", `${registry}/${repo}:${tag}`, "--format", "{{json .Manifest}}"]);
    if (r.code !== 0) return null;
    try {
      return (JSON.parse(r.stdout) as { digest?: string }).digest ?? null;
    } catch {
      return null;
    }
  }
}

export class LocalImageBuilder extends ImageBuilder {
  constructor(private readonly local: LocalBuilderDeps) {
    super({ recordsDir: local.recordsDir, secrets: local.secrets, ...(local.registry ? { registry: local.registry } : {}), ...(local.services ? { services: local.services } : {}) },
      new LocalBuilderHost(local));
  }

  async status(counts: { running: number; queued: number }): Promise<BuilderStatus> {
    const services = await this.serviceStatus();
    return { state: "running", ...counts, services };
  }

  /** Removes builds' directories and records older than 14 days (design §4.4). */
  async prune(now: number, retentionMs = BUILD_RETENTION_MS): Promise<string[]> {
    const builds = join(this.local.root, "builds");
    const removed = await this.pruneRecords(now, retentionMs, async (id) => runnerPid(join(builds, id)) !== null);
    for (const id of await readdir(builds).catch(() => [] as string[])) {
      const st = await stat(join(builds, id)).catch(() => null);
      if (!st || now - st.mtimeMs < retentionMs || runnerPid(join(builds, id))) continue;
      await rm(join(builds, id), { recursive: true, force: true });
      if (!removed.includes(id)) removed.push(id);
    }
    return removed;
  }
}

