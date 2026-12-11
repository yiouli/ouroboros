import { createHash, randomBytes } from "node:crypto";
import { IMAGE_METHODS, type Method } from "./ipc.js";

/** What a token may do (design §5.2). */
export interface TokenScope {
  /** e.g. "user:alice", "relay:<sessionId>". */
  principal: string;
  /** Unset means any project. */
  project?: string;
  envs: "own" | "all" | string[];
  verbs: Method[] | "agent" | "admin";
  /**
   * Repository prefixes the image API may read and push, e.g. ["rbb/"], and the project secrets (by name, or
   * `build_ssh_key`) its builds may mount: a build that mounts a secret can print it, so none unless listed.
   */
  images?: { prefixes: string[]; secrets?: string[] };
}

export const AGENT_METHODS: readonly Method[] = [
  "env.up", "env.wait", "env.status", "env.logs", "env.exec", "env.sql", "env.rebuild",
  "env.resetData", "env.sleep", "env.down", "env.extend", "env.list", "verifier.run",
  "verifier.list", "verifier.evidence",
];

export function mintToken(): string {
  return `pxe_${randomBytes(24).toString("base64url")}`;
}

/** Tokens are stored only as this hash. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function allowsMethod(scope: TokenScope, method: Method): boolean {
  if (scope.verbs === "admin") return true;
  // The image API is for tokens scoped to repository prefixes; an agent's token never reaches it.
  if (IMAGE_METHODS.includes(method) && !scope.images?.prefixes.length) return false;
  if (scope.verbs === "agent") return AGENT_METHODS.includes(method);
  return scope.verbs.includes(method);
}

/** Whether a scope may use a repository (design §5.2): an admin any, anyone else only under its `images.prefixes`. */
export function allowsRepo(scope: TokenScope, repo: string): boolean {
  if (scope.verbs === "admin") return true;
  return (scope.images?.prefixes ?? []).some((p) => repo.startsWith(p));
}

/** Whether a scope's builds may mount a secret (design §14.5): an admin any, anyone else only what `images.secrets` lists. */
export function allowsBuildSecret(scope: TokenScope, name: string): boolean {
  return scope.verbs === "admin" || (scope.images?.secrets ?? []).includes(name);
}

/** Whether a scope may act on an env owned by `owner` in `project`. */
export function allowsEnv(scope: TokenScope, env: { id: string; principal: string; project: string }): boolean {
  if (scope.project && scope.project !== env.project) return false;
  if (scope.envs === "all" || scope.verbs === "admin") return true;
  if (scope.envs === "own") return env.principal === scope.principal;
  return scope.envs.includes(env.id);
}

/** The local API's tokens (design §8.6): kept on the developer's machine in both modes. */
export interface TokenStore {
  insertToken(hash: string, scope: TokenScope, now: number, expiresAt: number | null): string;
  tokenByHash(hash: string): { scope: TokenScope; expires_at: number | null; revoked_at: number | null } | undefined;
  revokeTokenByHash(hash: string, now: number): void;
  revokeTokens(principal: string, now: number): void;
}
