// AWS Signature Version 4 query signing for an S3 object URL, enough for presigned PUT and GET.
import { createHash, createHmac } from "node:crypto";

export interface PresignInput {
  method: "GET" | "PUT";
  /** The object's URL, path-style: <endpoint>/<bucket>/<key>. */
  url: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  expiresSeconds: number;
  now: Date;
}

const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();

export function presign(p: PresignInput): string {
  const url = new URL(p.url);
  const path = url.pathname.split("/").map((seg) => enc(decodeURIComponent(seg))).join("/");
  const amzDate = p.now.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const day = amzDate.slice(0, 8);
  const scope = `${day}/${p.region}/s3/aws4_request`;
  const query: Record<string, string> = {
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${p.accessKeyId}/${scope}`,
    "X-Amz-Date": amzDate,
    "X-Amz-Expires": String(p.expiresSeconds),
    "X-Amz-SignedHeaders": "host",
  };
  const canonicalQuery = Object.keys(query).sort().map((k) => `${enc(k)}=${enc(query[k]!)}`).join("&");
  const canonical = [p.method, path, canonicalQuery, `host:${url.host}\n`, "host", "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, createHash("sha256").update(canonical).digest("hex")].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${p.secretAccessKey}`, day), p.region), "s3"), "aws4_request");
  return `${url.origin}${path}?${canonicalQuery}&X-Amz-Signature=${hmac(key, toSign).toString("hex")}`;
}
