/**
 * Helpers the hosted acceptance checks share (design §15 inputs, §16): the large stack, its markers, the workspace
 * build and a websocket echo through envd's gateway.
 */
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";

export const PKG = fileURLToPath(new URL("../..", import.meta.url));
export const LARGE = join(PKG, "examples/large-stack");
export const MIN = 60_000;

/** The services of the large stack that are its own code, so each logs the start line markers ride on. */
export const OWN_SERVICES = ["web", "admin", "api", "realtime", "worker", "scheduler", "ingest", "migrate"];

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "acceptance", GIT_AUTHOR_EMAIL: "a@x", GIT_COMMITTER_NAME: "acceptance", GIT_COMMITTER_EMAIL: "a@x" } }).toString();
}

/**
 * The fresh UUID the harness plants in a source comment, a spec label, a secret value, the start line of
 * each of the stack's own services, and a database row (design §15 inputs, Markers).
 */
export interface Markers { marker: string; secretFile: string }

/** Plants the marker in the worktree: the source comment, the spec label and the start lines. */
export function plantMarkers(repo: string, state: string): Markers {
  const marker = randomUUID();
  const version = join(repo, "services/api/src/version.ts");
  writeFileSync(version, `${readFileSync(version, "utf8")}// acceptance marker ${marker}\n`);
  const specFile = join(repo, "compose.env.yaml");
  const spec = parse(readFileSync(specFile, "utf8")) as { services: Record<string, { environment?: Record<string, string>; labels?: Record<string, string> }> };
  for (const s of OWN_SERVICES) {
    const svc = (spec.services[s] ??= {});
    svc.environment = { ...svc.environment, START_NOTE: marker };
  }
  spec.services.api!.labels = { ...spec.services.api!.labels, "test.acceptance.marker": marker };
  writeFileSync(specFile, stringify(spec));
  const secretFile = join(state, "session-signing-key");
  writeFileSync(secretFile, marker, { mode: 0o600 });
  return { marker, secretFile };
}

/** Builds the workspace packages the binaries run from (dist). */
export function buildWorkspace(): void {
  execFileSync("pnpm", ["--filter", "@pixie/env-spec", "--filter", "@pixie/verify", "--filter", "@pixie/envd", "build"], { cwd: PKG, stdio: "ignore" });
}

/** One websocket text message through envd's gateway: connects to 127.0.0.1 with the route's Host header. */
export function wsEcho(url: string, message: string): Promise<string> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: Number(u.port || 80), path: u.pathname || "/", headers: {
      host: u.host, connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": randomBytes(16).toString("base64"),
    } });
    req.on("response", (res) => reject(new Error(`no upgrade: ${res.statusCode}`)));
    req.on("upgrade", (_res, socket) => {
      const payload = Buffer.from(message);
      const mask = randomBytes(4);
      const masked = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]!));
      if (payload.length >= 126) return reject(new Error("keep the message under 126 bytes"));
      socket.write(Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked]));
      let buf = Buffer.alloc(0);
      socket.on("data", (c: Buffer) => {
        buf = Buffer.concat([buf, c]);
        if (buf.length < 2) return;
        const len = buf[1]! & 0x7f;
        if (buf.length < 2 + len) return;
        socket.destroy();
        resolve(buf.subarray(2, 2 + len).toString());
      });
      socket.on("error", reject);
    });
    req.on("error", reject);
    req.setTimeout(30_000, () => req.destroy(new Error("websocket timed out")));
    req.end();
  });
}
