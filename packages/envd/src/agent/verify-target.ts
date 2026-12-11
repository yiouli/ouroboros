/**
 * The verify step's VerifyTarget (design §5.11): everything a runner may need from an env, built on
 * the runtime (I6) and data providers (I8).
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { collect, resolveWork, type IsolatedResult, type IsolatedRun, type VerifyTarget } from "@pixie/verify";
import type { StepPayloads } from "./inputs.js";
import { parseCsv, psqlArgv } from "../protocol/sql.js";
import type { RuntimeHandle } from "../protocol/types.js";
import type { HostTransport, Runtime, StepContext } from "../runtime/types.js";
import type { ExecutorDeps } from "./executor.js";
import { hostPaths } from "./steps/common.js";

/**
 * The Playwright image. `{version}` becomes the worktree's installed @playwright/test version, so the
 * browsers in the image match the test runner that drives them.
 */
export const DEFAULT_PLAYWRIGHT_IMAGE = "mcr.microsoft.com/playwright:v{version}-noble";

/** The image for a worktree whose @playwright/test is `version` (null when it isn't installed). */
export function playwrightImage(template: string, version: string | null): string {
  if (!template.includes("{version}")) return template;
  if (!version) throw new Error("@playwright/test is not installed in the worktree: run npm install (or pnpm install) there first");
  return template.replaceAll("{version}", version);
}

/** fetch() for env URLs: connects to the gateway on 127.0.0.1 and sends the route's Host header. */
export function gatewayFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const u = new URL(url);
  const headers: Record<string, string> = { host: u.host };
  new Headers(init.headers).forEach((v, k) => (headers[k] = v));
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: Number(u.port || 80), path: `${u.pathname}${u.search}`, method: init.method ?? "GET", headers,
      ...(init.signal ? { signal: init.signal } : {}) }, async (res) => {
      const chunks: Buffer[] = [];
      for await (const c of res) chunks.push(c as Buffer);
      const h = new Headers();
      for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) h.set(k, Array.isArray(v) ? v.join(", ") : v);
      const status = res.statusCode ?? 502;
      resolve(new Response([101, 204, 205, 304].includes(status) ? null : Buffer.concat(chunks), { status, headers: h }));
    });
    req.on("error", reject);
    req.end(typeof init.body === "string" ? init.body : undefined);
  });
}

export interface TargetDeps {
  deps: ExecutorDeps;
  runtime: Runtime;
  handle: RuntimeHandle;
  ctx: StepContext;
  payload: StepPayloads["verify"];
  envId: string;
  generation: number;
  /** The job's organization, on an executor that serves several. */
  tenant?: string;
}

export function verifyTarget(x: TargetDeps): VerifyTarget {
  const { runtime: rt, handle: h, payload: p } = x;
  const c = p.compiled;
  const root = hostPaths(c).root;
  return {
    envId: x.envId,
    urls: c.urls,
    root,
    fingerprint: async () => p.fingerprint,
    sql: async (service, db, query) => {
      const r = await rt.exec(h, c, { service, argv: psqlArgv(db), stdin: `${query.trim().replace(/;+\s*$/, "")};\n`, timeoutMs: 60_000 });
      if (r.code !== 0) throw new Error(`psql in ${service} failed: ${r.stderr.trim().slice(-500)}`);
      return parseCsv(r.stdout).slice(1); // rows only: drop psql's header row
    },
    exec: async (service, argv) => {
      const r = await rt.exec(h, c, { service, argv, timeoutMs: 30 * 60_000 });
      return { code: r.code, stdout: r.stdout, stderr: r.stderr };
    },
    logs: async (since, until) => {
      const out: Record<string, string> = {};
      for await (const l of rt.logs(h, c, { since })) {
        if (l.at && l.at > until) continue;
        out[l.service] = (out[l.service] ?? "") + `${new Date(l.at || 0).toISOString()} ${l.line}\n`;
      }
      return out;
    },
    resetData: async () => {
      let last = { provider: "none", templateVersion: "", seededAt: x.ctx.now(), outputs: {} as Record<string, string> };
      for (const spec of Object.values(c.data)) {
        const provider = x.deps.data[spec.provider];
        if (provider) last = await provider.reset({ envId: x.envId, generation: x.generation, spec, compiled: c, runtime: rt, handle: h, step: x.ctx });
      }
      return last;
    },
    fetch: x.deps.fetch ? (url, init) => x.deps.fetch!(url, init, { tenant: x.tenant }) : gatewayFetch,
    runIsolated: (run, signal) => runInEnvNetwork(x, run, signal),
  };
}

/**
 * Runs a command in a one-off container on the env's host, in the edge's network namespace. Chromium
 * resolves every `*.localhost` name to loopback without asking DNS, so the env's URLs only work where
 * loopback is the edge. The worktree is mounted read-only; results come back through a scratch dir
 * written as the host user (design §11.1, ADR 0005).
 */
async function runInEnvNetwork(x: TargetDeps, run: IsolatedRun, signal: AbortSignal): Promise<IsolatedResult> {
  const { runtime: rt, handle: h, payload: p } = x;
  const t = await rt.transport(h);
  const c = p.compiled;
  const root = hostPaths(c).root;
  const pwPackage = posix.join(root, "node_modules/@playwright/test/package.json");
  let pkg = await t.run(["cat", pwPackage]);
  // On a VM the env's source has no node_modules: sync leaves gitignored files out, and shipping them
  // over SSM is far too slow. Install the worktree's dependencies there once, from its lockfile.
  if (pkg.code !== 0 && x.runtime.kind === "ec2") {
    await installDependencies(x, t, root);
    pkg = await t.run(["cat", pwPackage]);
  }
  const version = pkg.code === 0 ? installedVersion(pkg.stdout) : null;
  const image = playwrightImage(x.deps.playwrightImage ?? DEFAULT_PLAYWRIGHT_IMAGE, version);
  const work = posix.join(hostPaths(c).compiledDir, "verify", `${p.runId}-${Math.random().toString(36).slice(2, 8)}`);
  for (const [name, content] of Object.entries(run.files ?? {})) await t.writeFile(posix.join(work, name), content, 0o644);
  await t.run(["mkdir", "-p", posix.join(work, "artifacts")]);
  const edge = await t.run(["docker", "ps", "-q", "--filter", `label=com.docker.compose.project=${p.slug}`, "--filter", "label=com.docker.compose.service=pixie-edge"]);
  const edgeId = edge.stdout.trim().split(/\s+/).filter(Boolean)[0];
  if (!edgeId) throw new Error(`env ${p.slug} has no running edge to attach to`);
  const user = (await t.run(["id", "-u"])).stdout.trim() + ":" + (await t.run(["id", "-g"])).stdout.trim();
  const r = resolveWork(run, "/pixie");
  const argv = ["docker", "run", "--rm", "--network", `container:${edgeId}`, "--ipc=host", "--init", "--user", user, "-e", "HOME=/tmp",
    "-v", `${root}:/work:ro`, "-v", `${work}:/pixie`, "-w", "/work",
    ...Object.entries(r.env).flatMap(([k, v]) => ["-e", `${k}=${v}`]), image, ...r.argv];
  const out = await t.run(argv, { timeoutMs: run.timeoutMs });
  if (signal.aborted) throw signal.reason;
  const tar = await t.run(["sh", "-c", `cd ${posix.join(work, "artifacts")} && tar -cf - . | base64 | tr -d '\\n'`], { timeoutMs: 10 * 60_000 });
  await t.removeDir(work);
  if (tar.code !== 0) throw new Error(`collecting the artifacts failed (exit ${tar.code}): ${tar.stderr.trim().slice(-300)}`);
  return { code: out.code, stdout: out.stdout, stderr: out.stderr, artifacts: await untar(Buffer.from(tar.stdout.trim(), "base64")) };
}

/** Node for installing an env's dependencies on its host, pinned by digest (the multi-arch index). */
export const NODE_IMAGE = "node:22-bookworm-slim@sha256:de170b39439eb0e5a3444ad7d60b015614a381e10fecae2e30ec9e735122f38d";

/** The install command for a worktree's lockfile: npm ci, pnpm's frozen install, or npm install without one. */
export function installCommand(files: string[]): string | null {
  if (!files.includes("package.json")) return null;
  if (files.includes("pnpm-lock.yaml")) return "corepack pnpm install --frozen-lockfile --ignore-scripts";
  if (files.includes("package-lock.json")) return "npm ci --ignore-scripts --no-audit --no-fund";
  return "npm install --ignore-scripts --no-audit --no-fund --no-package-lock";
}

/**
 * Installs the env's dependencies into <root>/node_modules on its host, in a container as the host user
 * and with install scripts off, like the test code it serves (ADR 0005). Sync's checkout leaves
 * node_modules alone, so later runs reuse it.
 */
async function installDependencies(x: TargetDeps, t: HostTransport, root: string): Promise<void> {
  const ls = await t.run(["sh", "-c", `cd ${shq(root)} && ls -1 package.json package-lock.json pnpm-lock.yaml 2>/dev/null; true`]);
  const cmd = installCommand(ls.stdout.split("\n").map((l) => l.trim()).filter(Boolean));
  if (!cmd) return;
  x.ctx.log({ level: "info", msg: `installing the worktree's dependencies on the host: ${cmd}` });
  const user = (await t.run(["id", "-u"])).stdout.trim() + ":" + (await t.run(["id", "-g"])).stdout.trim();
  const r = await t.run(["docker", "run", "--rm", "--user", user, "-e", "HOME=/tmp", "-v", `${root}:/w`, "-w", "/w", NODE_IMAGE, "sh", "-c", cmd], { timeoutMs: 15 * 60_000 });
  if (r.code !== 0) throw new Error(`installing the worktree's dependencies failed (exit ${r.code}): ${r.stderr.trim().slice(-500)}`);
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

function installedVersion(packageJson: string): string | null {
  try {
    return (JSON.parse(packageJson) as { version?: string }).version ?? null;
  } catch {
    return null;
  }
}

async function untar(buf: Buffer): Promise<Record<string, Buffer>> {
  if (!buf.length) return {};
  const dir = await mkdtemp(join(tmpdir(), "pixie-art-"));
  try {
    await writeFile(join(dir, "a.tar"), buf);
    await mkdir(join(dir, "x"));
    const { LocalTransport } = await import("../runtime/local/local-host.js");
    const r = await new LocalTransport().run(["tar", "-xf", join(dir, "a.tar"), "-C", join(dir, "x")]);
    if (r.code !== 0) throw new Error(`unpacking artifacts failed: ${r.stderr}`);
    return await collect(join(dir, "x")); // await: the finally below removes dir
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
