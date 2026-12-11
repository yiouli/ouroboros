/**
 * The hosted acceptance session (design §15 increment 22, §16 checks 7 to 13): the large stack through the hosted
 * mode, on a staging deployment of the hosted envd service, for an Enterprise test account whose own AWS account is a
 * second sandbox account, with the same tools and URLs as self-hosted.
 *
 * Inputs: PIXIE_ENV_E2E_BYOC=1, PIXIE_ENV_E2E_BYOC_ACCOUNT (the customer account's AWS profile, never Pixie's),
 * PIXIE_ENV_E2E_STAGING_ACCOUNT (default pixie-login), PIXIE_ENV_E2E_REGION (default us-east-2), the Supabase test
 * project (PIXIE_ENV_E2E_SUPABASE_URL, _CLIENT_ID, _SERVICE_KEY, _PUBLISHABLE_KEY) and PIXIE_ENV_E2E_SITE_URL, and
 * PIXIE_ENV_E2E_RELEASE_SANDBOX=1 for a release signed with a key made for the run and kept in the customer account.
 *
 * Checks 7 to 13 share one session: one staging deployment, one test account, one account stack and one environment
 * of the large stack, in that order (the hosted vitest config runs them in one process tree, one file at a time). Its
 * state is a JSON file in the run's work directory, written as each piece is made; the global setup's teardown reads
 * it and removes everything the session made, in both accounts and the test project, whatever happened to the checks.
 * Check 7 connects the account and brings the environment up; a check run on its own does the same first.
 *
 * This module never imports vitest: the global setup's teardown runs it in vitest's main process.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse, stringify } from "yaml";
import { EnvdClient } from "../../src/protocol/ipc.js";
import { plantMarkers, git, LARGE, PKG, MIN, buildWorkspace } from "./harness.js";

export const HOSTED = process.env.PIXIE_ENV_E2E_BYOC === "1" && !!process.env.PIXIE_ENV_E2E_BYOC_ACCOUNT;
export const SANDBOX = process.env.PIXIE_ENV_E2E_BYOC_ACCOUNT ?? "";
export const STAGING = process.env.PIXIE_ENV_E2E_STAGING_ACCOUNT ?? "pixie-login";
export const REGION = process.env.PIXIE_ENV_E2E_REGION ?? "us-east-2";
const REPO = join(PKG, "../..");
// Pixie's staging deployment is the hosted service's, in the pixie-swe checkout that holds this repository at ouroboros/.
const STAGING_SH = join(REPO, "../packages/env-cloud/deploy/staging.sh");
export const ENVD = join(PKG, "dist/bin/envd.js");
export const CLI = join(PKG, "dist/bin/pixie-env.js");
export const PIN = pathToFileURL(fileURLToPath(new URL("./pin-hosts.mjs", import.meta.url))).href;
/** The session outlasts several hours of checks (check 11 alone waits 90 minutes): the staging host's own hold. */
const STAGING_HOLD_HOURS = process.env.PIXIE_STAGING_HOLD_HOURS ?? "7";
/** How long after its creation a test stack deletes itself (TestSelfDeleteMinutes), should the run's machine die. */
export const SELF_DELETE_MINUTES = 180;

/**
 * The self-delete role a test stack keeps at its deletion (it deletes on that role's credentials), found by its path
 * and the stack name it is tagged with, and removed. Nothing else is under /pixie-self-delete/.
 */
export function removeSelfDeleteRole(profile: string, stack: string): string[] {
  const removed: string[] = [];
  for (const r of awsJson(profile, "iam", "list-roles", "--path-prefix", "/pixie-self-delete/").Roles as { RoleName: string }[]) {
    const tags = awsJson(profile, "iam", "list-role-tags", "--role-name", r.RoleName).Tags as { Key: string; Value: string }[];
    if (!tags.some((t) => t.Key === "pixie:stack" && t.Value === stack)) continue;
    for (const p of awsJson(profile, "iam", "list-role-policies", "--role-name", r.RoleName).PolicyNames as string[]) aws(profile, "iam", "delete-role-policy", "--role-name", r.RoleName, "--policy-name", p);
    aws(profile, "iam", "delete-role", "--role-name", r.RoleName);
    removed.push(r.RoleName);
  }
  return removed;
}

/** The repository remote the large project is registered under; the worktree's origin. */
export const ORIGIN = "git@github.com:pixie-e2e/large-stack.git";
/** The project as the hosted service names it: after the remote's repository, since the worktree's commands find it by
 *  its remote (the spec's `project: large` is only the local name). */
export const PROJECT = "large-stack";

/** The Supabase test project the staging deployment's accounts sign in at (design §15 inputs). */
export const SUPABASE = {
  url: (process.env.PIXIE_ENV_E2E_SUPABASE_URL ?? "").replace(/\/+$/, ""),
  serviceKey: process.env.PIXIE_ENV_E2E_SUPABASE_SERVICE_KEY ?? "",
  publishableKey: process.env.PIXIE_ENV_E2E_SUPABASE_PUBLISHABLE_KEY ?? "",
};

/** Everything the session made or learned, persisted as it goes. */
export interface Session {
  runId: string; work: string; home: string;
  stagingUp?: boolean; controlUrl?: string; ip?: string; pins?: string;
  /** The test user, made in the Supabase test project for this run, and the plan its account is on. */
  user?: { id: string; email: string; password: string }; plan?: string;
  account?: string; releaseBucket?: string; identity?: string; releaseUrl?: string; version?: string;
  stack?: string; stackCreated?: boolean; stackDeleted?: boolean; executorId?: string; fingerprint?: string; bucket?: string; asg?: string;
  stackParameters?: { ParameterKey: string; ParameterValue: string }[]; templateUrl?: string;
  marker?: string; secretSet?: boolean;
  logins?: { code: number; err: string }[];
  clientPid?: number; wt?: string;
  envId?: string; slug?: string; up?: { code: number; out: string; err: string; seconds: number; startedAt: number };
  /** Tool results check 8 compares with the self-hosted keys. */
  results?: Record<string, unknown>;
  [k: string]: unknown;
}

export const workDir = (): string => {
  const w = process.env.PIXIE_ACC_HOSTED_WORK;
  if (!w) throw new Error("PIXIE_ACC_HOSTED_WORK is unset: run the hosted checks through test:acceptance -- --check 7-13");
  return w;
};
const sessionFile = (work: string) => join(work, "session.json");

export function loadSession(work = workDir()): Session {
  if (existsSync(sessionFile(work))) return JSON.parse(readFileSync(sessionFile(work), "utf8")) as Session;
  const runId = `e2e-acc-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}`;
  return { runId, work, home: join(work, "home") };
}

/** Writes the session at once, 0600: a crash between two steps still leaves what to tear down. */
export function saveSession(s: Session): void {
  const tmp = `${sessionFile(s.work)}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
  renameSync(tmp, sessionFile(s.work));
}

export function update(s: Session, patch: Partial<Session>): Session {
  Object.assign(s, patch);
  saveSession(s);
  return s;
}

export const log = (msg: string): void => console.log(`[hosted ${new Date().toISOString().slice(11, 19)}] ${msg}`);
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** AWS calls that only read, which are safe to ask again. */
const READS = /\b(describe|get|list|head|simulate|filter|test-dns)-|^sts /;

/** A command's stdout. A read (and an idempotent write) killed by a signal, as this machine's programs are now and then, is asked again. */
export function sh(cmd: string, args: string[], env: Record<string, string> = {}, o: { quiet?: boolean; input?: string } = {}): string {
  const go = () => spawnSync(cmd, args, { encoding: "utf8", env: { ...process.env, ...env }, maxBuffer: 512 * 1024 * 1024, ...(o.input ? { input: o.input } : {}) });
  let r = go();
  for (let i = 0; i < 3 && r.signal; i++) {
    r = go();
    if (cmd === "aws" && !READS.test(args.slice(0, 2).join(" ")) && r.status !== 0 && /AlreadyExists|BucketAlreadyOwnedByYou/.test(r.stderr ?? "")) return "";
  }
  if (r.status !== 0) {
    const why = r.error ? `spawn error ${(r.error as NodeJS.ErrnoException).code ?? r.error.message}` : r.signal ? `signal ${r.signal}` : `exit ${r.status}`;
    throw new Error(`${cmd} ${o.quiet ? "" : args.slice(0, 3).join(" ")} failed (${why}): ${(r.stderr || r.stdout || "").trim().split("\n").slice(-6).join(" | ")}`);
  }
  return r.stdout.trim();
}
export const aws = (profile: string, ...a: string[]) => sh("aws", [...a, "--profile", profile, "--region", REGION, "--output", "json"]);
export const awsJson = (profile: string, ...a: string[]): any => { const o = aws(profile, ...a); return o ? JSON.parse(o) : {}; };
export const staging = (s: Session, ...a: string[]) => sh("bash", [STAGING_SH, ...a], {
  PIXIE_ENV_E2E_RUN_ID: s.runId, PIXIE_ENV_E2E_BYOC_ACCOUNT: SANDBOX, PIXIE_ENV_E2E_STAGING_ACCOUNT: STAGING, PIXIE_ENV_E2E_REGION: REGION, PIXIE_STAGING_HOLD_HOURS: STAGING_HOLD_HOURS,
});

/**
 * A shell script on a customer-account instance through SSM, its stdout. An instance its Auto Scaling group just put in
 * service may not have registered with SSM yet (InvalidInstanceId, live run 1's check 12): the send is tried again for
 * up to `o.registerS` seconds.
 */
export async function onInstance(id: string, script: string, timeoutS = 600, o: { registerS?: number; retryMs?: number; pollMs?: number } = {}): Promise<string> {
  const send = () => awsJson(SANDBOX, "ssm", "send-command", "--instance-ids", id, "--document-name", "AWS-RunShellScript", "--timeout-seconds", String(timeoutS),
    "--parameters", JSON.stringify({ commands: [script], executionTimeout: [String(timeoutS)] })).Command.CommandId as string;
  let cmd: string | undefined;
  for (const until = Date.now() + (o.registerS ?? 300) * 1000; !cmd;) {
    try { cmd = send(); } catch (e) {
      if (!/InvalidInstanceId/.test(String(e)) || Date.now() > until) throw e;
      await sleep(o.retryMs ?? 10_000);
    }
  }
  for (let i = 0; i < timeoutS / 5 + 60; i++) {
    await sleep(o.pollMs ?? 5000);
    const r = spawnSync("aws", ["ssm", "get-command-invocation", "--command-id", cmd, "--instance-id", id, "--profile", SANDBOX, "--region", REGION, "--output", "json"], { encoding: "utf8" });
    if (r.status !== 0) continue;
    const inv = JSON.parse(r.stdout) as { Status: string; StandardOutputContent: string; StandardErrorContent: string };
    if (inv.Status === "Success") return inv.StandardOutputContent.trim();
    if (["Failed", "Cancelled", "TimedOut"].includes(inv.Status)) throw new Error(`on ${id}: ${inv.Status}: ${inv.StandardErrorContent.trim().split("\n").slice(-8).join(" | ")}`);
  }
  throw new Error(`on ${id}: no result`);
}

// ---- what the checks read from the customer account ----

export const stackOutputs = (s: Session): Record<string, string> => Object.fromEntries(
  (awsJson(SANDBOX, "cloudformation", "describe-stacks", "--stack-name", s.stack!).Stacks[0].Outputs as { OutputKey: string; OutputValue: string }[]).map((o) => [o.OutputKey, o.OutputValue]));
export const stackResource = (s: Session, logical: string): string =>
  awsJson(SANDBOX, "cloudformation", "describe-stack-resource", "--stack-name", s.stack!, "--logical-resource-id", logical).StackResourceDetail.PhysicalResourceId as string;
/** The executor group's instances in service. */
export const executorInstances = (s: Session): string[] => (awsJson(SANDBOX, "autoscaling", "describe-auto-scaling-groups", "--auto-scaling-group-names", s.asg!).AutoScalingGroups[0]?.Instances ?? [])
  .filter((i: { LifecycleState: string }) => i.LifecycleState === "InService").map((i: { InstanceId: string }) => i.InstanceId) as string[];
/** Instances carrying the tag, in the given states. */
export function taggedInstances(tag: string, value: string, states = "pending,running,shutting-down,stopping,stopped"): { InstanceId: string; State: { Name: string }; Tags?: { Key: string; Value: string }[]; InstanceType: string; NetworkInterfaces: unknown[] }[] {
  return (awsJson(SANDBOX, "ec2", "describe-instances", "--filters", `Name=tag:${tag},Values=${value}`, `Name=instance-state-name,Values=${states}`).Reservations as { Instances: never[] }[])
    .flatMap((r) => r.Instances);
}
export const tagOf = (i: { Tags?: { Key: string; Value: string }[] }, k: string) => i.Tags?.find((t) => t.Key === k)?.Value;

// ---- the developer's and admin's machine: this one, with the real pixie-env and envd ----

export function clientEnv(s: Session): NodeJS.ProcessEnv {
  return {
    ...process.env, PIXIE_ENV_HOME: s.home, PIXIE_ENV_KEYCHAIN: "file",
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${PIN}`.trim(), PIXIE_E2E_PIN_HOSTS: s.pins ?? "",
  };
}

/** pixie-env, run to completion in `cwd`. A call that never reached the far side (this machine's network) is made again. */
export async function cli(s: Session, cwd: string, ...args: string[]): Promise<{ code: number; out: string; err: string }> {
  return cliIn(s, cwd, undefined, ...args);
}

/** pixie-env with `input` on its stdin, as `secret set` reads a value. */
export async function cliIn(s: Session, cwd: string, input: string | undefined, ...args: string[]): Promise<{ code: number; out: string; err: string }> {
  for (let attempt = 1; ; attempt++) {
    const r = await new Promise<{ code: number; out: string; err: string }>((resolve) => {
      const p = spawn(process.execPath, [CLI, ...args], { cwd, env: clientEnv(s) });
      p.stdin.end(input ?? "");
      let out = "", err = "";
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (err += d));
      p.on("close", (code, signal) => resolve({ code: code ?? 1, out, err: signal ? `${err}\n[pixie-env ${args[0]} killed by ${signal}]` : err }));
    });
    if (r.code === 0 || attempt === 4 || !/ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT|unreachable|fetch failed/.test(r.err)) return r;
    log(`pixie-env ${args.slice(0, 2).join(" ")} didn't reach the far side (${r.err.split("\n")[0]}); again`);
    await sleep(5_000 * attempt);
  }
}

const socketOf = (s: Session) => join(s.home, "envd.sock");
let client: EnvdClient | undefined;

/** envd's socket API with the CLI's own token, for results the CLI only prints. */
export async function api(s: Session): Promise<EnvdClient> {
  client ??= await EnvdClient.connect(socketOf(s), readFileSync(join(s.home, "cli.token"), "utf8").trim(), "cli");
  return client;
}
export function closeApi(): void { client?.close(); client = undefined; }

/** The developer's envd in the client role, detached so it outlives the check that starts it; the teardown stops it. */
export async function startClient(s: Session): Promise<void> {
  const out = openSync(join(s.home, "envd.stderr"), "a");
  const p = spawn(process.execPath, [ENVD], { env: clientEnv(s), stdio: ["ignore", out, out], detached: true });
  p.unref();
  update(s, { clientPid: p.pid! });
  const deadline = Date.now() + 2 * MIN;
  for (;;) {
    if (existsSync(join(s.home, "cli.token")) && (await cli(s, s.home, "list")).code === 0) return;
    if (Date.now() > deadline) throw new Error(`the client role didn't start in 120 s: ${readFileSync(join(s.home, "envd.stderr"), "utf8").slice(-2000)}`);
    await sleep(1_000);
  }
}

export function stopClient(s: Session): void {
  closeApi();
  if (s.clientPid) { try { process.kill(s.clientPid, "SIGTERM"); } catch { /* gone */ } }
}

/** "source push" lines in the client's log that pushed objects. */
export function sourcePushes(s: Session): { objects: number; bytes: number }[] {
  const f = join(s.home, "envd.log");
  if (!existsSync(f)) return [];
  return readFileSync(f, "utf8").split("\n").filter((l) => l.includes('"source push"') && l.includes('"pushed":true')).map((l) => JSON.parse(l) as { objects: number; bytes: number });
}

// ---- the account's checks, pure so the harness's own spec can break them ----

/** Stack parameters that are, or carry, an AWS access key. */
export function accessKeyFindings(params: { ParameterKey: string; ParameterValue?: string }[]): string[] {
  const out: string[] = [];
  for (const p of params) {
    if (/access.?key|secret.?(access.?)?key|session.?token|credential/i.test(p.ParameterKey)) out.push(`${p.ParameterKey}: names a credential`);
    if (/\b(AKIA|ASIA)[A-Z0-9]{16}\b/.test(p.ParameterValue ?? "")) out.push(`${p.ParameterKey}: holds an access key id`);
    if (/aws_secret_access_key|(?<![A-Za-z0-9/+])[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=])/.test(p.ParameterValue ?? "") && !/^(key|kms|sigstore):/.test(p.ParameterValue ?? "")) out.push(`${p.ParameterKey}: holds what looks like a secret access key`);
  }
  return out;
}

/**
 * What in a role's trust policy names anything but an AWS service principal, or an account other than the customer's
 * (check 7, reworded 2026-10-31 with the owner's approval). One exception: the StackSet execution role may trust the
 * stack's own StackSet administration role, whose ARN the caller passes as `mayTrust`, and nothing else.
 */
export function trustFindings(role: string, doc: { Statement: { Principal?: unknown; NotPrincipal?: unknown; Effect?: string }[] }, account: string, mayTrust: string[] = []): string[] {
  const out: string[] = [];
  for (const st of doc.Statement ?? []) {
    if (st.NotPrincipal) out.push(`${role}: NotPrincipal`);
    const p = st.Principal;
    if (p === "*" || typeof p !== "object" || p === null) { out.push(`${role}: principal ${JSON.stringify(p)}`); continue; }
    for (const [kind, v] of Object.entries(p)) {
      if (kind === "AWS" && mayTrust.length && [v].flat().every((x) => typeof x === "string" && mayTrust.includes(x))) continue;
      if (kind !== "Service") { out.push(`${role}: ${kind} principal ${JSON.stringify(v)}`); continue; }
      for (const svc of [v].flat()) if (typeof svc !== "string" || !/^[a-z0-9.-]+\.amazonaws\.com$/.test(svc)) out.push(`${role}: service ${JSON.stringify(svc)}`);
    }
  }
  for (const acct of JSON.stringify(doc).match(/\b\d{12}\b/g) ?? []) if (acct !== account) out.push(`${role}: names account ${acct}`);
  return out;
}

/** Ingress rules on the groups, by group id. */
export const ingressFindings = (groups: { GroupId: string; IpPermissions: unknown[] }[]): string[] =>
  groups.filter((g) => g.IpPermissions.length > 0).map((g) => `${g.GroupId}: ${g.IpPermissions.length} ingress rule(s) ${JSON.stringify(g.IpPermissions).slice(0, 200)}`);

/** Interfaces with a public address. */
export const publicIpFindings = (enis: { NetworkInterfaceId: string; Association?: { PublicIp?: string }; PrivateIpAddresses?: { Association?: { PublicIp?: string } }[] }[]): string[] =>
  enis.filter((e) => e.Association?.PublicIp || e.PrivateIpAddresses?.some((a) => a.Association?.PublicIp)).map((e) => `${e.NetworkInterfaceId}: ${e.Association?.PublicIp ?? "a public address"}`);

/** Lines of `text` holding the marker; 0 when the hosted service never saw it. */
export const markerCount = (text: string | Buffer, marker: string): number =>
  typeof text === "string" ? text.split("\n").filter((l) => l.includes(marker)).length : (text.includes(Buffer.from(marker)) ? 1 : 0);

// ---- the test account: its user in the Supabase test project, its sign-in, and the control plane's account calls ----

/** A Supabase Auth call: the admin API with the service key, or a user's with the publishable key and their token. */
/** Network errors that mean a request never reached the far side, so making it again is safe. */
const NET_ERROR = /ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|EPIPE|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT/;

/**
 * `call`, made again after a network error (the request never reached the far side), up to `attempts` times in all; an
 * answer from the far side, an HTTP error included, is never repeated.
 */
export async function retryNetwork<T>(call: () => Promise<T>, o: { attempts?: number; delayMs?: number } = {}): Promise<T> {
  const attempts = o.attempts ?? 4;
  for (let attempt = 1; ; attempt++) {
    try {
      return await call();
    } catch (e) {
      const err = e as Error & { cause?: { code?: string; message?: string } };
      const network = err.message === "fetch failed" && NET_ERROR.test(`${err.cause?.code ?? ""} ${err.cause?.message ?? ""}`);
      if (!network || attempt >= attempts) throw e;
      log(`a request didn't reach the far side (${err.cause?.code ?? err.cause?.message}); again`);
      await sleep((o.delayMs ?? 5_000) * attempt);
    }
  }
}

async function supabase(method: string, path: string, o: { admin?: boolean; token?: string; body?: unknown } = {}): Promise<any> {
  const key = o.admin ? SUPABASE.serviceKey : SUPABASE.publishableKey;
  const r = await retryNetwork(() => fetch(`${SUPABASE.url}${path}`, { method, redirect: "manual",
    headers: { apikey: key, authorization: `Bearer ${o.token ?? key}`, ...(o.body ? { "content-type": "application/json" } : {}) },
    ...(o.body ? { body: JSON.stringify(o.body) } : {}) }));
  const text = await r.text();
  if (!r.ok) throw new Error(`Supabase ${method} ${path} answered ${r.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

/** The run's test user, with a password made for it, confirmed so it signs in at once. */
export async function createTestUser(s: Session): Promise<NonNullable<Session["user"]>> {
  const email = `${s.runId}@e2e.pixie.test`;
  const password = randomUUID();
  const u = await supabase("POST", "/admin/users", { admin: true, body: { email, password, email_confirm: true } }) as { id: string };
  return { id: u.id, email, password };
}

/** The test user's access token, signed in with its password: what the website holds for a signed-in user. */
export async function userToken(s: Session): Promise<string> {
  const t = await supabase("POST", "/token?grant_type=password", { body: { email: s.user!.email, password: s.user!.password } }) as { access_token: string };
  return t.access_token;
}

/** The authorization a sign-in's consent page is asked about: its `authorization_id`. */
export const authorizationIdOf = (consentUrl: string): string => {
  const id = new URL(consentUrl, "https://site.invalid").searchParams.get("authorization_id");
  if (!id) throw new Error(`the sign-in sent the browser to ${consentUrl}, which names no authorization`);
  return id;
};

/** The code an approved authorization's redirect to the site's code page carries. */
export const codeOf = (redirectUrl: string): string => {
  const code = new URL(redirectUrl).searchParams.get("code");
  if (!code) throw new Error(`the approved sign-in redirected to ${redirectUrl}, with no code`);
  return code;
};

/**
 * What a person does with the link `pixie-env login --no-browser` prints: opens it, is sent to the website's consent
 * page, and approves, as the page's `auth.oauth.approveAuthorization` does for the signed-in user; returns the code the
 * approval's redirect to `<site>/cli/code` carries, which they paste.
 */
export async function approveSignIn(s: Session, authorizeUrl: string): Promise<string> {
  const r = await retryNetwork(() => fetch(authorizeUrl, { redirect: "manual" }));
  const consent = r.headers.get("location");
  if (!consent) throw new Error(`the sign-in link answered ${r.status} with no redirect to the consent page`);
  const id = authorizationIdOf(consent);
  // The consent page reads the authorization first (`getAuthorizationDetails`); Supabase ties it to the signed-in user
  // on that read, and answers 404 to a consent for one nobody has read.
  const token = await userToken(s);
  const details = await supabase("GET", `/oauth/authorizations/${encodeURIComponent(id)}`, { token }) as { redirect_url?: string };
  // A user who already consented to this client (an earlier sign-in of the same run) is sent straight on: the read
  // answers with the redirect and its code, and nothing is pending to approve.
  if (details.redirect_url) return codeOf(details.redirect_url);
  const approved = await supabase("POST", `/oauth/authorizations/${encodeURIComponent(id)}/consent`, { token, body: { action: "approve" } }) as { redirect_url?: string };
  if (!approved.redirect_url) throw new Error(`approving the sign-in answered ${JSON.stringify(approved).slice(0, 300)}`);
  return codeOf(approved.redirect_url);
}

/** `pixie-env login --no-browser`, its printed link approved as the test user and the code pasted on its stdin. */
export async function loginWithCode(s: Session): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, "login", "--no-browser"], { cwd: s.home, env: clientEnv(s) });
    let out = "", err = "", asked = false;
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => {
      err += d;
      const link = /paste the code it shows here:\s+(https?:\/\/\S+)/.exec(err)?.[1];
      if (!link || asked) return;
      asked = true;
      approveSignIn(s, link).then((code) => p.stdin.end(`${code}\n`), (e: Error) => { err += `\n[approving the sign-in failed: ${e.message}]`; p.kill("SIGTERM"); });
    });
    p.on("close", (code) => resolve({ code: code ?? 1, out, err }));
  });
}

/** A call to the staging control plane's account routes with the test user's access token, as the website makes it. */
export async function accountCall(s: Session, method: "GET" | "POST", path: string, body?: unknown): Promise<any> {
  const host = new URL(s.controlUrl!).hostname;
  const out = sh("curl", ["-sS", "--resolve", `${host}:443:${s.ip}`, "-X", method, "-H", `authorization: Bearer ${await userToken(s)}`,
    ...(body === undefined ? [] : ["-H", "content-type: application/json", "--data", JSON.stringify(body)]), "-w", "\n%{http_code}", `${s.controlUrl}${path}`], {}, { quiet: true });
  const status = Number(out.slice(out.lastIndexOf("\n") + 1));
  const json = JSON.parse(out.slice(0, out.lastIndexOf("\n")) || "{}");
  if (status !== 200) throw new Error(`${method} ${path} answered ${status}: ${JSON.stringify(json).slice(0, 500)}`);
  return json;
}

// ---- RLY-12: what the relay adds to a request, against a direct SSH forward (check 8) ----

export const median = (xs: number[]): number => {
  if (!xs.length) throw new Error("no samples");
  const v = [...xs].sort((a, b) => a - b);
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m]! : (v[m - 1]! + v[m]!) / 2;
};

/** What makes the relay's median more than `boundMs` slower than the direct path's; none when it is within. */
export function relayLatencyFindings(relayMs: number[], directMs: number[], boundMs = 30): string[] {
  const out: string[] = [];
  for (const [name, xs] of [["relay", relayMs], ["direct", directMs]] as const) if (xs.length !== 200) out.push(`${name}: ${xs.length} samples, not 200`);
  if (relayMs.length && directMs.length && median(relayMs) - median(directMs) > boundMs) {
    out.push(`the relay's median ${median(relayMs).toFixed(1)} ms is ${(median(relayMs) - median(directMs)).toFixed(1)} ms above the direct ${median(directMs).toFixed(1)} ms (bound ${boundMs} ms)`);
  }
  return out;
}

/** The edge's published port on the VM, from a `docker ps --format '{{.Names}} {{.Ports}}'` line of pixie-edge. */
export const edgePortOf = (ps: string): number => {
  const m = /pixie-edge\S*\s+.*?127\.0\.0\.1:(\d+)->7480\/tcp/.exec(ps);
  if (!m) throw new Error(`no pixie-edge port in: ${ps.slice(0, 300)}`);
  return Number(m[1]);
};

/**
 * The large stack as a git worktree with the markers planted, 30 minutes idle (check 11), a runner claim of 8 vCPUs
 * and 32 GB, which a hosted service runs on the plan's largest type, and the project's remote.
 */
export function hostedWorktree(s: Session): { wt: string; marker: string } {
  const wt = join(s.work, "large-stack");
  rmSync(wt, { recursive: true, force: true });
  cpSync(LARGE, wt, { recursive: true });
  const { marker } = plantMarkers(wt, s.work);
  const specFile = join(wt, "compose.env.yaml");
  const spec = parse(readFileSync(specFile, "utf8")) as { "x-env": { lifecycle: Record<string, string>; runtime?: Record<string, unknown> } };
  spec["x-env"].lifecycle.idle_ttl = "30m";
  spec["x-env"].runtime = { ...spec["x-env"].runtime, resources: { cpus: 8, memory_gb: 32 } };
  writeFileSync(specFile, stringify(spec));
  git(wt, "init", "-q", "-b", "main");
  git(wt, "remote", "add", "origin", ORIGIN);
  git(wt, "add", "-A");
  git(wt, "commit", "-qm", "large-stack");
  return { wt: realpathSync(wt), marker };
}

// ---- connecting the account and bringing the environment up: check 7's steps ----

/** Staging, the release, the account stack, the profile, the project and the developer's machine, each once per session. */
export async function connect(s: Session): Promise<Session> {
  // Once a step failed, the checks after check 7 fail at once rather than build on half a session.
  if (s.failed) throw new Error(`the hosted session failed to connect: ${String(s.failed)}`);
  try {
    return await connectSteps(s);
  } catch (e) {
    update(s, { failed: (e as Error).message.slice(0, 2000) });
    throw e;
  }
}

async function connectSteps(s: Session): Promise<Session> {
  if (!SANDBOX || SANDBOX === STAGING) throw new Error("PIXIE_ENV_E2E_BYOC_ACCOUNT must name the customer account's profile, never Pixie's own");
  mkdirSync(s.home, { recursive: true, mode: 0o700 });
  if (!s.account) update(s, { account: awsJson(SANDBOX, "sts", "get-caller-identity").Account });
  // The binaries this session's pixie-env and envd run from, built from this tree once.
  if (!s.built || !existsSync(CLI)) { buildWorkspace(); update(s, { built: true }); }

  if (!SUPABASE.url || !SUPABASE.serviceKey || !SUPABASE.publishableKey) {
    throw new Error("the hosted session needs the Supabase test project: PIXIE_ENV_E2E_SUPABASE_URL, _CLIENT_ID, _SERVICE_KEY and _PUBLISHABLE_KEY, and PIXIE_ENV_E2E_SITE_URL");
  }

  // 1. The control plane from HEAD, serving the test project's accounts on the plans file.
  if (!s.controlUrl) {
    const head = sh("git", ["-C", REPO, "rev-parse", "HEAD"]);
    update(s, { stagingUp: true });
    log(`staging up ${head.slice(0, 8)} as ${s.runId}`);
    const vars: Record<string, string> = {};
    for (const line of staging(s, "up", head).split("\n")) { const m = /^(PIXIE_ENV_E2E_[A-Z_]+)=(.*)$/.exec(line); if (m) vars[m[1]!] = m[2]!; }
    const runState = readFileSync(join(homedir(), ".pixie-e2e", "staging", `${s.runId}.env`), "utf8");
    const ip = /^IP=(\S+)$/m.exec(runState)?.[1];
    if (!ip || !/^\d+\.\d+\.\d+\.\d+$/.test(ip)) throw new Error("staging.sh recorded no address for the run");
    // The staging domain's zone, as staging.sh looked it up (or PIXIE_ENV_E2E_STAGING_ZONE_ID named it).
    const zoneId = /^ZONE_ID=(\S+)$/m.exec(runState)?.[1];
    if (!zoneId) throw new Error("staging.sh recorded no hosted zone for the run");
    const names = [new URL(vars.PIXIE_ENV_E2E_CONTROL_URL!).hostname];
    // Pinned only once the zone's own nameservers answer with exactly that address.
    for (const name of names) {
      const a = awsJson(STAGING, "route53", "test-dns-answer", "--hosted-zone-id", zoneId, "--record-name", name, "--record-type", "A") as { ResponseCode: string; RecordData: string[] };
      if (a.ResponseCode !== "NOERROR" || JSON.stringify(a.RecordData) !== JSON.stringify([ip])) throw new Error(`${name}: Route 53 answers ${a.ResponseCode} ${JSON.stringify(a.RecordData)}, not ${ip}`);
    }
    update(s, { controlUrl: vars.PIXIE_ENV_E2E_CONTROL_URL!, ip, pins: names.map((n) => `${n}=${ip}`).join(",") });
  }
  process.env.PIXIE_E2E_PIN_HOSTS = s.pins;
  await import(PIN);

  // 2. The release under test, built by build:executor and signed.
  if (!s.releaseUrl) {
    const version = `0.2.0-${s.runId.slice(8)}`;
    const rel = join(s.work, "release");
    log("build:executor");
    try { sh("node", [join(PKG, "scripts/build-executor.mjs"), "--version", version, "--out", rel]); } catch (e) {
      log(`build:executor failed (${(e as Error).message.slice(0, 200)}); again`);
      sh("node", [join(PKG, "scripts/build-executor.mjs"), "--version", version, "--out", rel]);
    }
    const tar = join(rel, version, `pixie-executor-${version}-linux-x64.tar.gz`);
    if (process.env.PIXIE_ENV_E2E_RELEASE_SANDBOX !== "1") {
      const identity = /PIXIE_ENV_E2E_RELEASE_IDENTITY=(\S+)/.exec(staging(s, "sign", tar))![1]!;
      update(s, { version, identity, releaseUrl: /ReleaseUrl=(\S+)/.exec(staging(s, "publish", rel))![1]! });
    } else {
      // The organization's policy blocks the cross-account release fetch (S17): a key made for the run, a bucket in the customer account.
      const key = join(s.work, "release-key.pem"), pub = join(s.work, "release-key.pub");
      sh("openssl", ["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", key]);
      sh("openssl", ["ec", "-in", key, "-pubout", "-out", pub]);
      sh("openssl", ["dgst", "-sha256", "-sign", key, "-out", `${tar}.sig`, tar]);
      rmSync(key);
      const bucket = `pixie-e2e-rel-${s.runId.slice(8)}-${s.account}`;
      update(s, { releaseBucket: bucket });
      aws(SANDBOX, "s3api", "create-bucket", "--bucket", bucket, "--create-bucket-configuration", `LocationConstraint=${REGION}`);
      aws(SANDBOX, "s3api", "put-public-access-block", "--bucket", bucket, "--public-access-block-configuration", "BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true");
      aws(SANDBOX, "s3api", "put-bucket-tagging", "--bucket", bucket, "--tagging", `TagSet=[{Key=pixie:managed,Value=true},{Key=pixie:run,Value=${s.runId}}]`);
      aws(SANDBOX, "s3", "cp", "--recursive", "--only-show-errors", rel, `s3://${bucket}/${s.runId}/`);
      update(s, { version, identity: `key:${readFileSync(pub).toString("base64")}`, releaseUrl: `https://${bucket}.s3.${REGION}.amazonaws.com/${s.runId}` });
    }
  }

  // 3. The test account: its user in the test project, signed in on the website (its first call makes the account), and
  // put on the Enterprise plan with staging.sh plan, a shortcut for the tests alone: buying a plan is the service's own
  // acceptance.
  if (!s.user) update(s, { user: await createTestUser(s) });
  if (s.plan !== "enterprise") {
    await accountCall(s, "GET", "/v1/account");
    staging(s, "plan", s.user!.email, "enterprise");
    update(s, { plan: "enterprise" });
  }

  // 4. The account's own AWS account: the link the account page asks for, its stack created in the customer account
  // with that account's own credentials. The suite installs the run's release: the link's template and release are
  // the public bucket's, so the run's own replace them (the stack's ReleaseUrl, ReleaseVersion and ReleaseIdentity).
  if (!s.stackCreated) {
    const stack = `pixie-${s.runId}`;
    const asked = await accountCall(s, "POST", "/v1/account/aws", { region: REGION }) as { url: string };
    const link = new URLSearchParams(asked.url.split("#/stacks/quickcreate?")[1]);
    const run: Record<string, string> = { ReleaseUrl: s.releaseUrl!, ReleaseVersion: s.version!, ReleaseIdentity: s.identity! };
    const params = [...link].filter(([k]) => k.startsWith("param_") && !(k.slice(6) in run)).map(([k, v]) => ({ ParameterKey: k.slice(6), ParameterValue: v }));
    params.push(...Object.entries(run).map(([k, v]) => ({ ParameterKey: k, ParameterValue: v })),
      { ParameterKey: "BuilderInstanceType", ParameterValue: "m7i.xlarge" }, { ParameterKey: "BuilderDataGb", ParameterValue: "50" },
      // A test stack deletes itself after this long, should this machine die mid-run (the stack's own schedule).
      { ParameterKey: "TestSelfDeleteMinutes", ParameterValue: process.env.PIXIE_ENV_E2E_SELF_DELETE_MINUTES ?? String(SELF_DELETE_MINUTES) });
    // The parameters hold the one-time token: a 0600 file, never the command line, removed at once.
    const paramFile = join(s.work, "params.json");
    writeFileSync(paramFile, JSON.stringify(params), { mode: 0o600 });
    log(`create-stack ${stack}`);
    update(s, { stack, stackCreated: true, templateUrl: `${s.releaseUrl}/${s.version}/account-stack-${s.version}.yaml` });
    try {
      aws(SANDBOX, "cloudformation", "create-stack", "--stack-name", stack, "--template-url", s.templateUrl!, "--parameters", `file://${paramFile}`,
        "--capabilities", "CAPABILITY_IAM", "CAPABILITY_NAMED_IAM", "--tags", `Key=pixie:run,Value=${s.runId}`);
    } finally { rmSync(paramFile, { force: true }); }
    sh("aws", ["cloudformation", "wait", "stack-create-complete", "--stack-name", stack, "--profile", SANDBOX, "--region", REGION]);
    const out = stackOutputs(s);
    update(s, { executorId: out.ExecutorId!, fingerprint: out.ExecutorKeyFingerprint!, bucket: out.ProfileBucket!, asg: stackResource(s, "ExecutorGroup"),
      stackParameters: awsJson(SANDBOX, "cloudformation", "describe-stacks", "--stack-name", stack).Stacks[0].Parameters });
    log(`stack up: executor ${s.executorId}, key ${s.fingerprint}`);
  }
  // The executor enrolled, and the account moves onto it: nothing is started for it until it has.
  for (let i = 0; ; i++) {
    const own = (await accountCall(s, "GET", "/v1/account")).ownAccount as { state?: string } | undefined;
    if (own?.state === "connected") break;
    if (i >= 120) throw new Error(`the account didn't move onto its own AWS account in 20 minutes: ${JSON.stringify(own)}`);
    await sleep(10_000);
  }

  // 5. The developer: connected to the service and signed in with the test user, envd in the client role on this machine.
  if (!s.wt) {
    const { wt, marker } = hostedWorktree(s);
    update(s, { wt, marker });
  }
  if (!s.clientPid) {
    rmSync(join(s.home, "config.yaml"), { force: true });
    const connected = await cli(s, s.home, "connect", s.controlUrl!);
    if (connected.code !== 0) throw new Error(`pixie-env connect: ${connected.err}`);
    // Beside another envd on this machine, the client takes the ports PIXIE_ACC_CLIENT_PORTS names ("<gateway>,<mcp>"),
    // as checks 22 and 23 may; checks 7 and 8 expect the default 7480.
    const ports = process.env.PIXIE_ACC_CLIENT_PORTS?.split(",").map(Number);
    if (ports?.length === 2 && ports.every((n) => n > 0)) {
      const file = join(s.home, "config.yaml");
      const cfg = parse(readFileSync(file, "utf8")) as Record<string, any>;
      writeFileSync(file, stringify({ ...cfg, gateway: { ...(cfg.gateway ?? {}), port: ports[0] }, mcp: { port: ports[1] } }), { mode: 0o600 });
    }
    const login = await loginWithCode(s);
    update(s, { logins: [...(s.logins ?? []), { code: login.code, err: login.err.slice(-500) }] });
    if (login.code !== 0) throw new Error(`pixie-env login: ${login.err}`);
    await startClient(s);
  }
  // 6. The marker as the project's secret, set from the worktree through the relay into the account's own Secrets
  // Manager.
  if (!s.secretSet) {
    const set = await cliIn(s, s.wt!, s.marker!, "secret", "set", "SESSION_SIGNING_KEY");
    if (set.code !== 0) throw new Error(`pixie-env secret set: ${set.err}`);
    update(s, { secretSet: true });
  }
  return s;
}

/** `pixie-env up` from the worktree, then `pixie-env wait` should the up's own wait (at most 10 minutes) end first. */
export async function bringUp(s: Session): Promise<Session> {
  // Once per session: a cold up that failed is check 7's failure, not something each later check tries again.
  if (s.up) return s;
  const t0 = Date.now();
  log("pixie-env up (cold)");
  const up = await cli(s, s.wt!, "up", "--wait", "3000");
  let out = up.out, code = up.code, err = up.err;
  const slug = /^(\S+)\s+\S+/.exec(out.split("\n")[0] ?? "")?.[1];
  if (code !== 0 && slug && !/ready/.test(out.split("\n")[0] ?? "")) {
    const w = await cli(s, s.wt!, "wait", slug, "--until", "ready", "--timeout", "3000");
    code = w.code; err = `${err}\n${w.err}`; out = `${out}\n--- wait\n${w.out}`;
  }
  const st = await (await api(s)).call("env.status", { worktree: s.wt! }).catch(() => null);
  update(s, { up: { code, out, err: err.slice(-4000), seconds: Math.round((Date.now() - t0) / 1000), startedAt: t0 }, ...(st ? { envId: st.id, slug: st.slug } : {}) });
  log(`up: ${code} in ${s.up!.seconds} s: ${out.split("\n")[0]}`);
  return s;
}

/** The session for a check: connected and up, as check 7 leaves it. */
export async function ready(): Promise<Session> {
  const s = loadSession();
  await connect(s);
  await bringUp(s);
  if (s.up?.code !== 0 || !s.envId) throw new Error(`the large stack isn't up through the hosted mode: ${s.up?.err ?? "never brought up"}`);
  return s;
}

/** Records a tool result for check 8's key comparison. */
export function keep(s: Session, tool: string, result: unknown): void {
  const fresh = loadSession(s.work);
  update(s, { results: { ...(fresh.results ?? {}), ...(s.results ?? {}), [tool]: result } });
}

// ---- the teardown: everything the session made, in both accounts, whatever happened ----

/** Removes what the session made and lists what is left in both accounts; never throws. */
export async function teardown(work: string): Promise<{ errors: string[]; left: Record<string, unknown> }> {
  const errors: string[] = [];
  const tryIt = async (what: string, fn: () => unknown) => { try { await fn(); } catch (e) { errors.push(`${what}: ${(e as Error).message}`); } };
  if (!existsSync(sessionFile(work))) return { errors, left: {} };
  const s = loadSession(work);
  await tryIt("client role", () => stopClient(s));
  // PIXIE_ACC_AWAIT_SELF_DELETE=1: a short live proof of TestSelfDeleteMinutes. Instead of deleting the stack, wait for
  // it to delete itself, up to its minutes plus 30 from its creation; should it not, that is an error, and it is deleted.
  if (process.env.PIXIE_ACC_AWAIT_SELF_DELETE === "1" && s.stackCreated && !s.stackDeleted) {
    await tryIt("self-delete", async () => {
      const minutes = Number(process.env.PIXIE_ENV_E2E_SELF_DELETE_MINUTES ?? SELF_DELETE_MINUTES);
      const created = Date.parse(awsJson(SANDBOX, "cloudformation", "describe-stacks", "--stack-name", s.stack!).Stacks[0].CreationTime as string);
      const deadline = created + (minutes + 30) * 60_000;
      let status = "";
      while (Date.now() < deadline) {
        try { status = awsJson(SANDBOX, "cloudformation", "describe-stacks", "--stack-name", s.stack!).Stacks[0].StackStatus as string; } catch (e) {
          if (/does not exist/.test(String(e))) { status = "DELETE_COMPLETE"; break; } else throw e;
        }
        if (status === "DELETE_COMPLETE" || status === "DELETE_FAILED") break;
        await sleep(30_000);
      }
      const at = Date.now();
      update(s, { selfDelete: { minutes, status, createdAt: created, observedAt: at, afterMinutes: Math.round((at - created) / 60_000) } });
      console.log(`[hosted] self-delete: ${status} ${Math.round((at - created) / 60_000)} min after the stack's creation (TestSelfDeleteMinutes ${minutes})`);
      if (status !== "DELETE_COMPLETE") throw new Error(`the stack didn't delete itself: ${status || "still there"}`);
      update(s, { stackDeleted: true });
    });
  }
  if (s.stackCreated && !s.stackDeleted) {
    await tryIt("delete stack", () => {
      aws(SANDBOX, "cloudformation", "delete-stack", "--stack-name", s.stack!);
      sh("aws", ["cloudformation", "wait", "stack-delete-complete", "--stack-name", s.stack!, "--profile", SANDBOX, "--region", REGION]);
      update(s, { stackDeleted: true });
    });
  }
  if (s.executorId) {
    // Should the stack's own cleanup not have finished: whatever is tagged with the executor, terminated, and its volumes deleted.
    await tryIt("tagged instances", () => {
      const ids = [...taggedInstances("pixie:machine", s.executorId!), ...taggedInstances("pixie:executor", s.executorId!)].map((i) => i.InstanceId);
      if (!ids.length) return;
      aws(SANDBOX, "ec2", "terminate-instances", "--instance-ids", ...ids);
      sh("aws", ["ec2", "wait", "instance-terminated", "--instance-ids", ...ids, "--profile", SANDBOX, "--region", REGION]);
    });
    await tryIt("tagged volumes", () => {
      for (const v of awsJson(SANDBOX, "ec2", "describe-volumes", "--filters", `Name=tag:pixie:machine,Values=${s.executorId}`).Volumes as { VolumeId: string; State: string }[]) {
        if (v.State === "available") aws(SANDBOX, "ec2", "delete-volume", "--volume-id", v.VolumeId);
      }
    });
    await tryIt("secrets", () => {
      for (const x of awsJson(SANDBOX, "secretsmanager", "list-secrets", "--filters", `Key=name,Values=pixie-env/${s.executorId}/`).SecretList as { Name: string }[]) {
        aws(SANDBOX, "secretsmanager", "delete-secret", "--secret-id", x.Name, "--force-delete-without-recovery");
      }
    });
  }
  if (s.stack) await tryIt("self-delete role", () => { const removed = removeSelfDeleteRole(SANDBOX, s.stack!); update(s, { selfDeleteRolesRemoved: removed }); });
  if (s.user) await tryIt("test user", () => supabase("DELETE", `/admin/users/${s.user!.id}`, { admin: true }));
  if (s.releaseBucket) await tryIt("release bucket", () => { try { aws(SANDBOX, "s3", "rb", `s3://${s.releaseBucket}`, "--force"); } catch (e) { if (!/NoSuchBucket/.test(String(e))) throw e; } });
  if (s.stagingUp) await tryIt("staging down", () => { staging(s, "down"); update(s, { stagingUp: false }); });
  // What is left: every instance not terminated, in any state, and every volume, in both accounts.
  const left: Record<string, unknown> = {};
  for (const [name, profile] of [["customer", SANDBOX], ["staging", STAGING]] as const) {
    await tryIt(`list ${name}`, () => {
      const instances = (awsJson(profile, "ec2", "describe-instances", "--filters", "Name=instance-state-name,Values=pending,running,shutting-down,stopping,stopped").Reservations as { Instances: { InstanceId: string; State: { Name: string } }[] }[])
        .flatMap((r) => r.Instances.map((i) => `${i.InstanceId} ${i.State.Name}`));
      const volumes = (awsJson(profile, "ec2", "describe-volumes").Volumes as { VolumeId: string; State: string }[]).map((v) => `${v.VolumeId} ${v.State}`);
      left[name] = { instances, volumes };
    });
  }
  writeFileSync(join(work, "cleanup.json"), JSON.stringify({ errors, left }, null, 2));
  return { errors, left };
}

export const newMarker = (): string => randomUUID();
