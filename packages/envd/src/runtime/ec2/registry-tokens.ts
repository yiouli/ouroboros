/**
 * Registry tokens for hosts whose own role reaches no registry (docs/hosted-envd-service, the shared cluster). On an
 * executor that serves several organizations, a VM that pulled with its instance role could pull every organization's
 * images. So the executor assumes the stack's registry role with a session policy that reaches one organization's
 * repositories, asks ECR for a token as that session, and writes it to the host's Docker. The token can do only what
 * the session can. Only `sdkRegistryApis` touches AWS.
 */
import { ECRClient, GetAuthorizationTokenCommand } from "@aws-sdk/client-ecr";
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { ecrRegistry } from "../../protocol/images.js";
import { HOST_USER } from "./bootstrap.js";

export interface SessionCredentials { accessKeyId: string; secretAccessKey: string; sessionToken: string; expiresAt: number }

export interface RegistryTokenApis {
  assumeRole(req: { RoleArn: string; RoleSessionName: string; Policy: string; DurationSeconds: number }): Promise<SessionCredentials>;
  /** ECR's authorization token for these credentials: base64 of `AWS:<password>`, and when it ends. */
  authorizationToken(creds: SessionCredentials): Promise<{ token: string; expiresAt: number }>;
}

export interface RegistryLogin { registry: string; username: string; password: string }

const PULL = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"];
const PUSH = ["ecr:InitiateLayerUpload", "ecr:UploadLayerPart", "ecr:CompleteLayerUpload", "ecr:PutImage"];
/** A session lasts an hour, the shortest a role allows by default, and so does the token asked for with it. */
const SESSION_SECONDS = 3600;
/** A kept token is handed out until this long before it ends, so a pull that starts with it finishes with it. */
const RENEW_BEFORE_MS = 10 * 60_000;

export interface RegistryTokensDeps {
  apis: RegistryTokenApis;
  /** The stack's registry role, `pixie-env-registry-<executor id>`. */
  roleArn: string;
  /** `<account>.dkr.ecr.<region>.amazonaws.com`. */
  registry: string;
  /** The executor's repository prefix, `pixie/<executor id>/`: an organization's repositories are under `<prefix><organization>/`. */
  prefix: string;
  now?: () => number;
}

export class RegistryTokens {
  private readonly kept = new Map<string, { login: RegistryLogin; expiresAt: number }>();

  constructor(private readonly d: RegistryTokensDeps) {}

  /** A login that reaches one organization's repositories: to pull, for an environment's VM, or to pull and push, for its builder. */
  async for(tenant: string, use: "pull" | "push"): Promise<RegistryLogin> {
    // The id goes into an IAM resource pattern, so it must be an id and nothing a pattern could read more into.
    if (!/^[A-Za-z0-9_-]+$/.test(tenant)) throw new Error(`not an organization id: ${JSON.stringify(tenant)}`);
    const now = (this.d.now ?? Date.now)();
    const key = `${tenant}:${use}`;
    const have = this.kept.get(key);
    if (have && have.expiresAt - RENEW_BEFORE_MS > now) return have.login;
    const r = ecrRegistry(this.d.registry);
    if (!r) throw new Error(`not an ECR registry: ${this.d.registry}`);
    const policy = { Version: "2012-10-17", Statement: [
      { Effect: "Allow", Action: "ecr:GetAuthorizationToken", Resource: "*" },
      { Effect: "Allow", Action: use === "push" ? [...PULL, ...PUSH] : PULL, Resource: `arn:aws:ecr:${r.region}:${r.account}:repository/${this.d.prefix}${tenant}/*` },
    ] };
    const creds = await this.d.apis.assumeRole({ RoleArn: this.d.roleArn, RoleSessionName: `${use}-${tenant}`.slice(0, 64), Policy: JSON.stringify(policy), DurationSeconds: SESSION_SECONDS });
    const { token, expiresAt } = await this.d.apis.authorizationToken(creds);
    const [username, ...rest] = Buffer.from(token, "base64").toString("utf8").split(":");
    const login = { registry: this.d.registry, username: username ?? "AWS", password: rest.join(":") };
    this.kept.set(key, { login, expiresAt: Math.min(expiresAt, creds.expiresAt) });
    return login;
  }
}

/** The Docker config that logs the host's user in to one registry with this login, and to nothing else. */
export function dockerAuthFile(login: RegistryLogin): { path: string; content: string } {
  return {
    path: `/home/${HOST_USER}/.docker/config.json`,
    content: JSON.stringify({ auths: { [login.registry]: { auth: Buffer.from(`${login.username}:${login.password}`).toString("base64") } } }),
  };
}

/** The AWS calls, made with the executor's own role for the assume and with the session's credentials for the token. */
export function sdkRegistryApis(region: string): RegistryTokenApis {
  const sts = new STSClient({ region });
  return {
    assumeRole: async (req) => {
      const c = (await sts.send(new AssumeRoleCommand(req))).Credentials;
      if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken) throw new Error("AssumeRole returned no credentials");
      return { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken, expiresAt: c.Expiration?.getTime() ?? Date.now() + req.DurationSeconds * 1000 };
    },
    authorizationToken: async (creds) => {
      const ecr = new ECRClient({ region, credentials: { accessKeyId: creds.accessKeyId, secretAccessKey: creds.secretAccessKey, sessionToken: creds.sessionToken } });
      const d = (await ecr.send(new GetAuthorizationTokenCommand({}))).authorizationData?.[0];
      if (!d?.authorizationToken) throw new Error("ECR returned no authorization token");
      return { token: d.authorizationToken, expiresAt: d.expiresAt?.getTime() ?? creds.expiresAt };
    },
  };
}
