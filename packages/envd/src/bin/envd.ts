#!/usr/bin/env node
/**
 * envd. On a developer's machine it is one daemon, which serves the config's local projects here and, with a `hosted`
 * block (or an older `mode: client` file), every other repo through the hosted service. The account executor's role
 * comes from its command line (design §4.2): `envd --role executor --executor-id <id> --control <url> --enroll-token <token>
 * [--profile-dir <dir>]`, which pixie-executor.service runs with the same values from /etc/pixie-executor.env.
 */
import { startDaemon, startExecutorRole } from "../daemon.js";
import { stackFromEnv, type StackSettings } from "../profile/stack.js";

export interface ExecutorArgs {
  executorId: string; control: string; enrollToken?: string; profileDir?: string; i4Url?: string; region?: string; accountId?: string;
  /** PIXIE_BUCKET and the stack's other outputs, from /etc/pixie-executor.env (ACX-1). */
  stack?: StackSettings;
}

/** The executor role's arguments from argv, falling back to the service's environment. Null for another role. */
export function executorArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): ExecutorArgs | null {
  const flag = (name: string) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
  if (flag("role") !== "executor") return null;
  const executorId = flag("executor-id") ?? env.PIXIE_EXECUTOR_ID;
  const control = flag("control") ?? env.PIXIE_CONTROL_URL;
  if (!executorId || !/^ex-[0-9a-f]{8}$/.test(executorId)) throw new Error("--role executor needs --executor-id ex-<8 hex>");
  if (!control) throw new Error("--role executor needs --control <url>");
  const enrollToken = flag("enroll-token") ?? env.PIXIE_ENROLL_TOKEN;
  const profileDir = flag("profile-dir");
  const i4Url = flag("i4-url");
  const region = env.PIXIE_REGION;
  const accountId = env.PIXIE_ACCOUNT_ID;
  const stack = stackFromEnv({ ...env, PIXIE_EXECUTOR_ID: executorId, PIXIE_CONTROL_URL: control });
  return { executorId, control, ...(enrollToken ? { enrollToken } : {}), ...(profileDir ? { profileDir } : {}), ...(i4Url ? { i4Url } : {}),
    ...(region ? { region } : {}), ...(accountId ? { accountId } : {}), ...(stack ? { stack } : {}) };
}

/** Writes the relay key's fingerprint to /pixie-env/<id>/relay-key, where the stack's output and staging.sh read it. */
async function publisher(executorId: string, region?: string) {
  const { SSMClient, PutParameterCommand } = await import("@aws-sdk/client-ssm");
  const ssm = new SSMClient(region ? { region } : {});
  return async (fp: string) => {
    await ssm.send(new PutParameterCommand({ Name: `/pixie-env/${executorId}/relay-key`, Value: fp, Type: "String", Overwrite: true }));
  };
}

async function main(): Promise<() => Promise<void>> {
  const ex = executorArgs(process.argv.slice(2));
  if (ex) {
    const role = await startExecutorRole({ ...ex, publish: await publisher(ex.executorId, ex.region) });
    return () => role.stop();
  }
  const d = await startDaemon();
  return () => d.stop();
}

if (process.argv[1] && /envd(\.js)?$/.test(process.argv[1])) {
  main().then((stop) => {
    const end = () => void stop().then(() => process.exit(0));
    process.on("SIGTERM", end);
    process.on("SIGINT", end);
  }).catch((err) => {
    process.stderr.write(`envd: ${err instanceof Error ? err.stack : String(err)}\n`);
    process.exit(1);
  });
}
