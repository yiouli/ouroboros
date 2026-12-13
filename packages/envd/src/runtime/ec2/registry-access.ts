/**
 * Registry access for builders and environment VMs (docs/hosted-envd-service/s3-registry.md, GH-1160). Images live in
 * the stack's registry bucket, each organization's under its own folder, and each VM runs a registry on its loopback
 * that stores there. No VM's own role reaches the bucket: the executor assumes the stack's registry role with a session
 * policy narrowed to one organization's folder, read-only for a pull, and hands that session's credentials to the
 * VM's registry. The VM reaches S3 through the VPC's gateway endpoint, so moving images costs nothing per GB. Only
 * `sdkRegistryApis` touches AWS.
 */
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { HOST_USER } from "./bootstrap.js";
import { REGISTRY_HOST } from "../../protocol/images.js";

export { REGISTRY_HOST };

export interface SessionCredentials { accessKeyId: string; secretAccessKey: string; sessionToken: string; expiresAt: number }

export interface RegistryAccessApis {
  assumeRole(req: { RoleArn: string; RoleSessionName: string; Policy: string; DurationSeconds: number }): Promise<SessionCredentials>;
}

/** One organization's folder in the registry bucket, and a session that may pull from it, or pull and push. */
export interface RegistryGrant { bucket: string; region: string; folder: string; creds: SessionCredentials }

/** Distribution 3, the registry each VM runs, pinned by digest; ECR Public serves Docker's official image. */
export const REGISTRY_IMAGE = "public.ecr.aws/docker/library/registry:3@sha256:66d78699d82f4e3d727920a71d4eea2fca96629a9179a92e3e5374c93283fdf5";
/** The folder the registry reads its credentials from, mounted read-only into its container. */
const REGISTRY_DIR = `/home/${HOST_USER}/.pixie-registry`;
/** The registry's credentials, which the executor writes before the registry starts and again while a build runs. */
export const REGISTRY_CREDS = `${REGISTRY_DIR}/creds.json`;
const CONTAINER = "pixie-registry";

const READ = ["s3:GetObject"];
const WRITE = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"];
/** A session lasts an hour, the longest a role assumed by another role's session may. */
const SESSION_SECONDS = 3600;
/**
 * Kept credentials are handed out while they have this long left. A build outlasts a session, so the executor writes
 * its builder's registry fresh credentials every REFRESH_MS: each write leaves the registry credentials it can use
 * until the next.
 */
const RENEW_BEFORE_MS = 40 * 60_000;
export const REFRESH_MS = 20 * 60_000;
/** The registry asks for its credentials again this long before they end, by which time the executor wrote new ones. */
const REREAD_BEFORE_MS = 10 * 60_000;

export interface RegistryAccessDeps {
  apis: RegistryAccessApis;
  /** The stack's registry role, `pixie-env-registry-<executor id>`. */
  roleArn: string;
  /** The stack's registry bucket. */
  bucket: string;
  region: string;
  now?: () => number;
}

export class RegistryAccess {
  private readonly kept = new Map<string, RegistryGrant>();

  constructor(private readonly d: RegistryAccessDeps) {}

  /** Credentials that reach one organization's folder: to pull, for an environment's VM, or to pull and push, for its builder. */
  async for(tenant: string, use: "pull" | "push"): Promise<RegistryGrant> {
    // The id goes into an IAM resource pattern, so it must be an id and nothing a pattern could read more into.
    if (!/^[A-Za-z0-9_-]+$/.test(tenant)) throw new Error(`not an organization id: ${JSON.stringify(tenant)}`);
    const now = (this.d.now ?? Date.now)();
    const key = `${tenant}:${use}`;
    const have = this.kept.get(key);
    if (have && have.creds.expiresAt - RENEW_BEFORE_MS > now) return have;
    const bucket = `arn:aws:s3:::${this.d.bucket}`;
    const policy = { Version: "2012-10-17", Statement: [
      { Effect: "Allow", Action: use === "push" ? WRITE : READ, Resource: `${bucket}/${tenant}/*` },
      { Effect: "Allow", Action: ["s3:ListBucket"], Resource: bucket, Condition: { StringLike: { "s3:prefix": [`${tenant}/*`, `${tenant}/`] } } },
      // The registry finishes each push by finding its upload among the bucket's in-progress ones. S3 sends no s3:prefix
      // with that call, so it can't be held to the folder: a builder sees other organizations' upload names, never their data.
      ...(use === "push" ? [{ Effect: "Allow", Action: ["s3:ListBucketMultipartUploads"], Resource: bucket }] : []),
    ] };
    const creds = await this.d.apis.assumeRole({ RoleArn: this.d.roleArn, RoleSessionName: `${use}-${tenant}`.slice(0, 64), Policy: JSON.stringify(policy), DurationSeconds: SESSION_SECONDS });
    const grant = { bucket: this.d.bucket, region: this.d.region, folder: tenant, creds };
    this.kept.set(key, grant);
    return grant;
  }
}

/**
 * The registry's credentials file, in the form AWS's credential_process reads. The registry's S3 client asks for it
 * again when the stated expiry passes, which is REREAD_BEFORE_MS before the session ends.
 */
export function registryCreds(g: RegistryGrant): { path: string; content: string } {
  const c = g.creds;
  const expiration = new Date(c.expiresAt - REREAD_BEFORE_MS).toISOString();
  return { path: REGISTRY_CREDS, content: JSON.stringify({ Version: 1, AccessKeyId: c.accessKeyId, SecretAccessKey: c.secretAccessKey, SessionToken: c.sessionToken, Expiration: expiration }) };
}

/**
 * Starts the registry storing in the grant's folder and serving on loopback only, with its credentials file already
 * written, and waits up to 10 s for it to answer.
 */
export function startRegistry(g: Pick<RegistryGrant, "bucket" | "region" | "folder">): string {
  const env = {
    AWS_CONFIG_FILE: "/creds/config", AWS_SDK_LOAD_CONFIG: "1",
    REGISTRY_HTTP_ADDR: REGISTRY_HOST, REGISTRY_STORAGE: "s3", REGISTRY_STORAGE_S3_BUCKET: g.bucket, REGISTRY_STORAGE_S3_REGION: g.region,
    REGISTRY_STORAGE_S3_ROOTDIRECTORY: `/${g.folder}`, REGISTRY_STORAGE_REDIRECT_DISABLE: "true",
  };
  return `printf '[default]\\ncredential_process = cat /creds/creds.json\\n' > ${REGISTRY_DIR}/config && docker rm -f ${CONTAINER} >/dev/null 2>&1; `
    + `docker run -d --name ${CONTAINER} --network host -v ${REGISTRY_DIR}:/creds:ro ${Object.entries(env).map(([k, v]) => `-e ${k}=${v}`).join(" ")} ${REGISTRY_IMAGE} >/dev/null && `
    + `for i in $(seq 1 50); do curl -sf http://${REGISTRY_HOST}/v2/ >/dev/null && break; sleep 0.2; done && curl -sf http://${REGISTRY_HOST}/v2/ >/dev/null`;
}

/** Replaces the credentials file whole, from its new content on stdin, so the registry never reads half of one. */
export const REPLACE_CREDS = `umask 077 && mkdir -p ${REGISTRY_DIR} && cat > ${REGISTRY_CREDS}.new && mv ${REGISTRY_CREDS}.new ${REGISTRY_CREDS}`;

/** Stops the registry and removes its credentials. */
export const STOP_REGISTRY = `docker rm -f ${CONTAINER} >/dev/null 2>&1; rm -f ${REGISTRY_CREDS}`;

/** The AWS call, made with the executor's own role. */
export function sdkRegistryApis(region: string): RegistryAccessApis {
  const sts = new STSClient({ region });
  return {
    assumeRole: async (req) => {
      const c = (await sts.send(new AssumeRoleCommand(req))).Credentials;
      if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken) throw new Error("AssumeRole returned no credentials");
      return { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken, expiresAt: c.Expiration?.getTime() ?? Date.now() + req.DurationSeconds * 1000 };
    },
  };
}
