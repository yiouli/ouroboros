import { createHash } from "node:crypto";

/** `sha256(projectId, machineId, realpath(worktree), name ?? "")`, hex (design §8.1). Envs are unique on those four. */
export function envKey(projectId: string, machineId: string, worktreeRealpath: string, name?: string): string {
  return createHash("sha256").update(`${projectId}\0${machineId}\0${worktreeRealpath}\0${name ?? ""}`).digest("hex");
}

export const SLUG_BASE_MAX = 20;

/**
 * `slug(name ?? branch)` cut to 20 characters, plus `-` and 4 hex characters of the env key, e.g.
 * `feat-login-3f9a`. Fixed at creation. Valid as a DNS label and as a compose project name.
 */
export function envSlug(base: string, key: string): string {
  let s = base.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  s = s.slice(0, SLUG_BASE_MAX).replace(/-+$/g, "");
  if (s === "") s = "env";
  return `${s}-${key.slice(0, 4)}`;
}

export function isDnsLabel(s: string): boolean {
  return /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(s);
}

/** A full hostname must stay within 253 characters, each label within 63. */
export function isHostname(s: string): boolean {
  return s.length <= 253 && s.split(".").every(isDnsLabel);
}
