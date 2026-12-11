/**
 * Resolves secret refs (design §7.5): `env:`, `file:` and `keychain:` wherever they're used, and `aws-sm:` on the
 * account executor only, from Secrets Manager with its instance role (ACX-5). Values never leave the executor except
 * into the env.
 */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import type { SecretResolver } from "./executor.js";

export function secretResolver(opts: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; awsSm?: (name: string) => Promise<string | null> } = {}): SecretResolver {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  return async (ref) => {
    const i = ref.indexOf(":");
    const kind = i < 0 ? "" : ref.slice(0, i);
    const arg = ref.slice(i + 1);
    if (kind === "env") return env[arg] ?? null;
    if (kind === "file") return readFile(arg.replace(/^~(?=\/)/, homedir()), "utf8").then((v) => v.replace(/\r?\n$/, ""), () => null);
    if (kind === "keychain") {
      const argv = platform === "darwin" ? ["security", "find-generic-password", "-s", arg, "-w"] : ["secret-tool", "lookup", "service", arg];
      return new Promise((resolve) => {
        execFile(argv[0]!, argv.slice(1), (err, stdout) => resolve(err ? null : String(stdout).replace(/\r?\n$/, "")));
      });
    }
    if (kind === "aws-sm") {
      if (!opts.awsSm) throw new Error(`secret ref "${ref}": aws-sm: references resolve on the account executor only; here use env:VAR, file:path or keychain:name`);
      if (!arg) throw new Error("secret ref \"aws-sm:\" names no secret");
      return opts.awsSm(arg);
    }
    throw new Error(`unknown secret ref "${ref}": use env:VAR, file:path, keychain:name or, on the account executor, aws-sm:name`);
  };
}
