/**
 * AWS Secrets Manager on the account executor (design §13.5, §7.5): the executor's own keys under its prefix
 * `pixie-env/<executor id>/` (ACX-4), and `aws-sm:` secret references the operator profile names (ACX-5), read with
 * the executor's instance role. Values are never logged.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SecretFiles } from "../types.js";

/** The calls the executor makes; a fake in tests. */
export interface SecretsApi {
  /** The secret's string, or null when there's no such secret. */
  get(id: string): Promise<string | null>;
  /** Creates the secret, or puts a new value when it exists. */
  put(id: string, value: string, tags: Record<string, string>): Promise<void>;
  /** Deletes it at once, without a recovery window; a missing secret is fine. */
  remove(id: string): Promise<void>;
}

const notFound = (e: unknown) => (e as { name?: string }).name === "ResourceNotFoundException";
const markedForDeletion = (e: unknown) => /marked for deletion/i.test(String((e as Error).message));

export class SdkSecrets implements SecretsApi {
  private client: Promise<{ send(c: unknown): Promise<any> }> | null = null;
  private mod: Promise<typeof import("@aws-sdk/client-secrets-manager")> | null = null;

  constructor(private readonly o: { region: string; kmsKeyId?: string }) {}

  private async sdk() {
    this.mod ??= import("@aws-sdk/client-secrets-manager");
    const m = await this.mod;
    this.client ??= Promise.resolve(new m.SecretsManagerClient({ region: this.o.region }));
    return { m, c: await this.client };
  }

  async get(id: string): Promise<string | null> {
    const { m, c } = await this.sdk();
    try {
      const r = await c.send(new m.GetSecretValueCommand({ SecretId: id }));
      return typeof r.SecretString === "string" ? r.SecretString : r.SecretBinary ? Buffer.from(r.SecretBinary).toString("utf8") : null;
    } catch (e) {
      // A secret a forced delete hasn't finished with is gone all the same: `up` right after `down` reads none.
      if (notFound(e) || markedForDeletion(e)) return null;
      throw e;
    }
  }

  async put(id: string, value: string, tags: Record<string, string>): Promise<void> {
    const { m, c } = await this.sdk();
    // A forced delete finishes a few seconds after it is accepted: an env made again under the same id right after
    // its `down` finds its secret still "marked for deletion", which a short wait clears.
    for (let attempt = 0; ; attempt++) {
      try {
        try {
          await c.send(new m.PutSecretValueCommand({ SecretId: id, SecretString: value }));
        } catch (e) {
          if (!notFound(e)) throw e;
          await c.send(new m.CreateSecretCommand({
            Name: id, SecretString: value, ...(this.o.kmsKeyId ? { KmsKeyId: this.o.kmsKeyId } : {}),
            Tags: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })),
          }));
        }
        return;
      } catch (e) {
        if (attempt >= 10 || !markedForDeletion(e)) throw e;
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  }

  async remove(id: string): Promise<void> {
    const { m, c } = await this.sdk();
    try {
      await c.send(new m.DeleteSecretCommand({ SecretId: id, ForceDeleteWithoutRecovery: true }));
    } catch (e) {
      if (!notFound(e)) throw e;
    }
  }
}

/** Key files under the executor's prefix: one secret per directory, a JSON map of file name to content. */
export class SecretsManagerFiles implements SecretFiles {
  constructor(private readonly o: { api: SecretsApi; executorId: string }) {}

  private id(name: string): string {
    if (!/^[A-Za-z0-9][A-Za-z0-9_./-]*$/.test(name) || name.includes("..")) throw new Error(`not a secret name: ${name}`);
    return `pixie-env/${this.o.executorId}/${name}`;
  }

  async restore(name: string, dir: string): Promise<boolean> {
    const raw = await this.o.api.get(this.id(name));
    if (raw === null) return false;
    const files = JSON.parse(raw) as Record<string, string>;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const [f, content] of Object.entries(files)) {
      if (f.includes("/") || f.startsWith(".")) continue;
      if (!existsSync(join(dir, f))) writeFileSync(join(dir, f), content, { mode: 0o600 });
    }
    return true;
  }

  async save(name: string, dir: string, files: string[]): Promise<void> {
    const out: Record<string, string> = {};
    for (const f of files) out[f] = readFileSync(join(dir, f), "utf8");
    await this.o.api.put(this.id(name), JSON.stringify(out), { "pixie:managed": "true", "pixie:machine": this.o.executorId });
  }

  remove(name: string): Promise<void> {
    return this.o.api.remove(this.id(name));
  }
}
