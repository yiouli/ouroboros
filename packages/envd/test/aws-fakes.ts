/** In-memory stand-ins for the stack's bucket, Secrets Manager and log group (increment 21). */
import { createHash } from "node:crypto";
import type { ObjectStore } from "../src/profile/s3.js";
import type { LogSink } from "../src/relay/audit.js";
import type { SecretsApi } from "../src/runtime/ec2/secrets-manager.js";

export class FakeBucket implements ObjectStore {
  readonly objects = new Map<string, Buffer>();
  readonly expiries = new Map<string, number>();
  readonly puts: string[] = [];

  async list(prefix: string) {
    return [...this.objects].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, b]) => ({ key, etag: `"${createHash("md5").update(b).digest("hex")}"` }));
  }
  async get(key: string) { return this.objects.get(key) ?? null; }
  async put(key: string, body: Buffer | string) { this.puts.push(key); this.objects.set(key, Buffer.from(body)); }
  async remove(keys: string[]) { for (const k of keys) this.objects.delete(k); }
  async expire(prefix: string, days: number) { this.expiries.set(prefix, days); }
}

export class FakeSecrets implements SecretsApi {
  readonly values = new Map<string, string>();
  readonly tags = new Map<string, Record<string, string>>();
  readonly calls: string[] = [];
  async get(id: string) { this.calls.push(`get ${id}`); return this.values.get(id) ?? null; }
  async put(id: string, value: string, tags: Record<string, string>) { this.calls.push(`put ${id}`); this.values.set(id, value); this.tags.set(id, tags); }
  async remove(id: string) { this.calls.push(`remove ${id}`); this.values.delete(id); }
}

export class FakeLogs implements LogSink {
  readonly events: { timestamp: number; message: string }[] = [];
  async put(events: { timestamp: number; message: string }[]) { this.events.push(...events); }
}

/**
 * Secrets Manager at the AWS SDK's seam: the client SdkSecrets sends its commands to. Answers Get, Put, Create and
 * Delete as the service does, a missing secret with ResourceNotFoundException, and one still being deleted (a forced
 * delete takes seconds to finish) with InvalidRequestException for its next `deleting` calls.
 */
export class FakeSecretsManagerClient {
  readonly values = new Map<string, string>();
  /** Secrets a forced delete hasn't finished with, and how many more calls about each are refused. */
  readonly deleting = new Map<string, number>();
  readonly sent: { name: string; input: Record<string, unknown> }[] = [];
  async send(c: { constructor: { name: string }; input: Record<string, any> }): Promise<unknown> {
    const name = c.constructor.name, input = c.input;
    this.sent.push({ name, input });
    const missing = () => Object.assign(new Error(`Secrets Manager can't find the specified secret ${input.SecretId ?? input.Name}`), { name: "ResourceNotFoundException" });
    const id = String(input.SecretId ?? input.Name);
    const left = this.deleting.get(id) ?? 0;
    if (left > 0) {
      this.deleting.set(id, left - 1);
      throw Object.assign(new Error("You can't perform this operation on the secret because it was marked for deletion."), { name: "InvalidRequestException" });
    }
    switch (name) {
      case "GetSecretValueCommand": if (!this.values.has(input.SecretId)) throw missing(); return { SecretString: this.values.get(input.SecretId) };
      case "PutSecretValueCommand": if (!this.values.has(input.SecretId)) throw missing(); this.values.set(input.SecretId, input.SecretString); return {};
      case "CreateSecretCommand": this.values.set(input.Name, input.SecretString); return {};
      case "DeleteSecretCommand": this.values.delete(input.SecretId); return {};
      default: throw new Error(`unexpected ${name}`);
    }
  }
}

/** SdkSecrets, the executor's own Secrets Manager calls, on a stand-in SDK client. */
export async function sdkSecretsOn(client: FakeSecretsManagerClient) {
  const { SdkSecrets } = await import("../src/runtime/ec2/secrets-manager.js");
  const s = new SdkSecrets({ region: "us-east-2" });
  (s as unknown as { client: Promise<unknown> }).client = Promise.resolve(client);
  return s;
}
