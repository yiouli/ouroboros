#!/usr/bin/env node
// `pnpm --filter @pixie/envd sweep:aws -- --region <r> [--profile <p>] [--older-than <minutes>] [--executors] [--yes]`
// removes what live test and audit runs left in AWS: instances, data volumes and ECR repositories whose
// machine id, or repository name, carries a test prefix. Their daemons are gone, so no reaper ever comes
// back for them. It never touches this machine's own machine id, nor anything newer than --older-than
// (60 minutes by default), which a run in progress may still use. Without --yes it only prints the plan.
// --executors also takes what account executors (machine ids ex-<8 hex>) left, the /pixie-env/<executor id>/relay-key
// parameters of executors that no longer exist (no stack of that id and nothing tagged with it is left), and the
// /pixie-self-delete/ roles test stacks keep when they delete themselves (TestSelfDeleteMinutes), once the stack named
// in their pixie:stack tag no longer exists: for a sandbox account the relay and BYOC suites enroll throwaway
// executors in, never an account with a real one.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";

/** The machine ids the test suites and audits give their throwaway daemons. */
const TEST_MACHINE = /^(e2e-|img-e2e-|acceptance-|audit-)/;

const args = process.argv.slice(2).filter((a) => a !== "--");
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const region = opt("--region");
const profile = opt("--profile") ?? process.env.PIXIE_ENV_E2E_EC2_AUDIT_PROFILE ?? "pixie-login";
const olderThan = Number(opt("--older-than") ?? 60);
const yes = args.includes("--yes");
const executors = args.includes("--executors");
if (!region || !Number.isFinite(olderThan) || olderThan < 0) {
  console.error("usage: sweep:aws -- --region <r> [--profile <p>] [--older-than <minutes>] [--yes]");
  process.exit(64);
}
const cutoff = Date.now() - olderThan * 60_000;

/** This machine's own id, as envd reads it, which the sweep never touches whatever its prefix. */
function ownMachine() {
  try {
    const cfg = parse(readFileSync(join(process.env.PIXIE_ENV_HOME ?? join(homedir(), ".pixie-env"), "config.yaml"), "utf8"));
    return cfg?.machine_id ?? hostname();
  } catch {
    return hostname();
  }
}
const own = ownMachine();
const swept = (machine) => typeof machine === "string" && (TEST_MACHINE.test(machine) || (executors && /^ex-[0-9a-f]{8}$/.test(machine))) && machine !== own;
const old = (when) => Date.parse(when) < cutoff;

function aws(...a) {
  const r = spawnSync("aws", [...a, "--region", region, "--profile", profile, "--output", "json"], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`aws ${a.slice(0, 2).join(" ")}: ${r.stderr.trim()}`);
  return r.stdout.trim() ? JSON.parse(r.stdout) : {};
}
const tag = (tags, key) => (tags ?? []).find((t) => t.Key === key)?.Value;

const instances = aws("ec2", "describe-instances", "--filters", "Name=tag:pixie:managed,Values=true", "Name=instance-state-name,Values=pending,running,stopping,stopped")
  .Reservations.flatMap((r) => r.Instances)
  .filter((i) => swept(tag(i.Tags, "pixie:machine")) && old(i.LaunchTime))
  .map((i) => ({ id: i.InstanceId, machine: tag(i.Tags, "pixie:machine"), state: i.State.Name }));
// A root volume goes with its instance; the rest, such as a builder's data volume, outlive it.
const volumes = aws("ec2", "describe-volumes", "--filters", "Name=tag:pixie:managed,Values=true").Volumes
  .filter((v) => swept(tag(v.Tags, "pixie:machine")) && old(v.CreateTime) && !(v.Attachments ?? []).some((a) => a.DeleteOnTermination))
  .map((v) => ({ id: v.VolumeId, machine: tag(v.Tags, "pixie:machine"), sizeGb: v.Size }));
// An executor exists while a stack whose id gives its id (ex- and the stack UUID's first 8 hex) is not deleted, or while
// anything is tagged with it; only then is its relay-key parameter still read.
const exOfStack = (stackId) => `ex-${stackId.split("/")[2]?.split("-")[0]}`;
const stacks = executors ? (aws("cloudformation", "describe-stacks").Stacks ?? []) : [];
const params = !executors ? [] : (() => {
  const live = new Set([
    ...stacks.map((st) => exOfStack(st.StackId)),
    ...aws("ec2", "describe-instances", "--filters", "Name=tag-key,Values=pixie:machine", "Name=instance-state-name,Values=pending,running,stopping,stopped")
      .Reservations.flatMap((r) => r.Instances).map((i) => tag(i.Tags, "pixie:machine")),
  ]);
  const when = (d) => (typeof d === "number" ? new Date(d * 1000).toISOString() : d);
  return (aws("ssm", "describe-parameters", "--parameter-filters", "Key=Name,Option=BeginsWith,Values=/pixie-env/").Parameters ?? [])
    .map((p) => ({ name: p.Name, executor: /^\/pixie-env\/(ex-[0-9a-f]{8})\/relay-key$/.exec(p.Name)?.[1], at: when(p.LastModifiedDate) }))
    .filter((p) => p.executor && !live.has(p.executor) && p.executor !== own && old(p.at));
})();
// A test stack's self-delete role outlives the stack by design (its deletion runs on the role's credentials); one whose
// stack is gone, tagged with that stack's name and older than the cutoff, is a stray. Untagged roles are left alone.
const roles = !executors ? [] : (() => {
  const live = new Set(stacks.map((st) => st.StackName));
  return (aws("iam", "list-roles", "--path-prefix", "/pixie-self-delete/").Roles ?? [])
    .filter((r) => old(r.CreateDate))
    .map((r) => ({ name: r.RoleName, stack: tag(aws("iam", "list-role-tags", "--role-name", r.RoleName).Tags, "pixie:stack") }))
    .filter((r) => r.stack && !live.has(r.stack));
})();
const repos = aws("ecr", "describe-repositories").repositories
  .filter((r) => TEST_MACHINE.test(r.repositoryName.split("/").slice(1).join("/")) && old(r.createdAt))
  .map((r) => r.repositoryName);

console.log(`sweep in ${region} (profile ${profile}), leaving machine ${own} and anything newer than ${olderThan} minutes:`);
for (const i of instances) console.log(`  instance ${i.id} (${i.machine}, ${i.state})`);
for (const v of volumes) console.log(`  volume ${v.id} (${v.machine}, ${v.sizeGb} GB)`);
for (const r of repos) console.log(`  repository ${r}`);
for (const p of params) console.log(`  parameter ${p.name} (executor ${p.executor} is gone)`);
for (const r of roles) console.log(`  role ${r.name} (stack ${r.stack} is gone)`);
const any = instances.length || volumes.length || repos.length || params.length || roles.length;
if (!any) console.log("  nothing to remove");
if (!yes) {
  if (any) console.log("dry run: pass --yes to remove these");
  process.exit(0);
}

const left = [];
const attempt = (what, fn) => {
  try {
    fn();
  } catch (e) {
    left.push(`${what}: ${e.message}`);
  }
};
if (instances.length) {
  attempt("instances", () => {
    aws("ec2", "terminate-instances", "--instance-ids", ...instances.map((i) => i.id));
    aws("ec2", "wait", "instance-terminated", "--instance-ids", ...instances.map((i) => i.id));
  });
}
for (const v of volumes) {
  attempt(`volume ${v.id}`, () => {
    aws("ec2", "wait", "volume-available", "--volume-ids", v.id);
    aws("ec2", "delete-volume", "--volume-id", v.id);
  });
}
for (const r of repos) attempt(`repository ${r}`, () => aws("ecr", "delete-repository", "--repository-name", r, "--force"));
for (const p of params) attempt(`parameter ${p.name}`, () => aws("ssm", "delete-parameter", "--name", p.name));
for (const r of roles) {
  attempt(`role ${r.name}`, () => {
    for (const n of aws("iam", "list-role-policies", "--role-name", r.name).PolicyNames ?? []) aws("iam", "delete-role-policy", "--role-name", r.name, "--policy-name", n);
    for (const a of aws("iam", "list-attached-role-policies", "--role-name", r.name).AttachedPolicies ?? []) aws("iam", "detach-role-policy", "--role-name", r.name, "--policy-arn", a.PolicyArn);
    aws("iam", "delete-role", "--role-name", r.name);
  });
}

// A sweep that couldn't remove something names it, so nothing bills unnoticed.
if (left.length) {
  console.error(`left in ${region}:\n  ${left.join("\n  ")}`);
  process.exit(1);
}
console.log("removed");
