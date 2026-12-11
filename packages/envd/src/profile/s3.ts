/**
 * The hosted operator profile (design §4.4, §7.4, ACX-3): `s3://<bucket>/profile/` in the bucket the account's stack
 * created, copied to `/var/lib/pixie-executor/profile/` and copied again whenever an object under the prefix changes.
 * The executor reloads from the copy; a profile that doesn't parse leaves the last good one in force. The same
 * bucket holds the executor's verifier results and build requests, encrypted with the stack's KMS key.
 */
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";

/** The bucket calls envd makes; a fake in tests. */
export interface ObjectStore {
  /** Every object under the prefix, with its ETag, which changes with its content, and when it was last written. */
  list(prefix: string): Promise<{ key: string; etag: string; modified?: number }[]>;
  /** An object's bytes, or null when it doesn't exist. */
  get(key: string): Promise<Buffer | null>;
  /** Writes an object, encrypted with the stack's KMS key when one is named. */
  put(key: string, body: Buffer | string): Promise<void>;
  remove(keys: string[]): Promise<void>;
  /** A lifecycle rule expiring objects under `prefix` this many days after they're written (ACX-16). */
  expire?(prefix: string, days: number): Promise<void>;
}

export const PROFILE_PREFIX = "profile/";

export interface S3ProfileOptions {
  store: ObjectStore;
  /** The local copy, /var/lib/pixie-executor/profile. */
  dir: string;
  prefix?: string;
  /** How often the prefix is listed for changes; 30 s by default. */
  pollMs?: number;
  /** After a sync that changed something. */
  onChange?: () => void | Promise<void>;
  onError?: (err: unknown) => void;
}

/** The copy of the bucket's profile prefix, kept current. */
export class S3Profile {
  private seen = "";
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly o: S3ProfileOptions) {}

  private get prefix(): string { return this.o.prefix ?? PROFILE_PREFIX; }

  /** Copies what changed since the last sync and removes what's gone; true when anything changed. */
  async sync(): Promise<boolean> {
    const objects = (await this.o.store.list(this.prefix)).filter((x) => !x.key.endsWith("/"));
    const signature = objects.map((x) => `${x.key} ${x.etag}`).sort().join("\n");
    if (signature === this.seen) return false;
    mkdirSync(this.o.dir, { recursive: true, mode: 0o700 });
    const keep = new Set<string>();
    for (const x of objects) {
      const rel = x.key.slice(this.prefix.length);
      const path = join(this.o.dir, rel);
      // An object key can't place a file outside the copy.
      if (!rel || rel.split("/").some((p) => p === ".." || p === "") || !path.startsWith(this.o.dir + sep)) continue;
      const body = await this.o.store.get(x.key);
      if (body === null) continue;
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, body, { mode: 0o600 });
      keep.add(path);
    }
    for (const f of walk(this.o.dir)) if (!keep.has(f)) rmSync(f, { force: true });
    this.seen = signature;
    return true;
  }

  /** The first sync, then one every pollMs. */
  async start(): Promise<void> {
    await this.sync();
    const tick = () => {
      this.timer = setTimeout(() => {
        void this.sync().then(async (changed) => { if (changed) await this.o.onChange?.(); }, (err) => this.o.onError?.(err)).finally(() => {
          if (this.timer) tick();
        });
      }, this.o.pollMs ?? 30_000);
      this.timer.unref?.();
    };
    tick();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

function walk(dir: string): string[] {
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  return names.flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

/** The stack's bucket through the AWS SDK, with the executor's instance role (or an admin's profile, for the CLI). */
export class SdkS3 implements ObjectStore {
  private mod: Promise<typeof import("@aws-sdk/client-s3")> | null = null;
  private client: unknown = null;

  constructor(private readonly o: { bucket: string; region: string; kmsKeyId?: string; profile?: string }) {}

  private async sdk() {
    this.mod ??= import("@aws-sdk/client-s3");
    const m = await this.mod;
    this.client ??= new m.S3Client({ region: this.o.region, ...(this.o.profile ? { profile: this.o.profile } : {}) });
    return { m, c: this.client as { send(c: unknown): Promise<any> } };
  }

  async list(prefix: string): Promise<{ key: string; etag: string; modified?: number }[]> {
    const { m, c } = await this.sdk();
    const out: { key: string; etag: string; modified?: number }[] = [];
    let token: string | undefined;
    do {
      const r = await c.send(new m.ListObjectsV2Command({ Bucket: this.o.bucket, Prefix: prefix, ...(token ? { ContinuationToken: token } : {}) }));
      for (const x of r.Contents ?? []) if (x.Key) out.push({ key: x.Key, etag: String(x.ETag ?? ""), ...(x.LastModified ? { modified: x.LastModified.getTime() } : {}) });
      token = r.IsTruncated ? r.NextContinuationToken : undefined;
    } while (token);
    return out;
  }

  async get(key: string): Promise<Buffer | null> {
    const { m, c } = await this.sdk();
    try {
      const r = await c.send(new m.GetObjectCommand({ Bucket: this.o.bucket, Key: key }));
      return Buffer.from(await r.Body.transformToByteArray());
    } catch (e) {
      if ((e as { name?: string }).name === "NoSuchKey") return null;
      throw e;
    }
  }

  async put(key: string, body: Buffer | string): Promise<void> {
    const { m, c } = await this.sdk();
    await c.send(new m.PutObjectCommand({
      Bucket: this.o.bucket, Key: key, Body: body,
      ...(this.o.kmsKeyId ? { ServerSideEncryption: "aws:kms", SSEKMSKeyId: this.o.kmsKeyId } : {}),
    }));
  }

  async remove(keys: string[]): Promise<void> {
    const { m, c } = await this.sdk();
    for (let i = 0; i < keys.length; i += 1000) {
      await c.send(new m.DeleteObjectsCommand({ Bucket: this.o.bucket, Delete: { Objects: keys.slice(i, i + 1000).map((Key) => ({ Key })), Quiet: true } }));
    }
  }

  async expire(prefix: string, days: number): Promise<void> {
    const { m, c } = await this.sdk();
    await c.send(new m.PutBucketLifecycleConfigurationCommand({
      Bucket: this.o.bucket,
      LifecycleConfiguration: { Rules: [{ ID: `expire-${prefix.replace(/\W+/g, "-")}`, Status: "Enabled", Filter: { Prefix: prefix }, Expiration: { Days: days } }] },
    }));
  }
}
