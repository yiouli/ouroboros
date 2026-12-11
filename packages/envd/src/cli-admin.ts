/**
 * The account commands of a hosted service (docs/hosted-envd-service):
 *
 *   account status --stack NAME --region R [--aws-profile P]
 *
 * `account status --stack` reads the stack in the owner's own AWS account with their AWS credentials, never through
 * Pixie: the executor's key fingerprint it published, to check against the one this machine pinned.
 */

export interface AdminIo { out(s: string): void; err(s: string): void }

/** What the commands reach; stand-ins in tests. */
export interface AdminDeps {
  /** The stack's outputs, read with the owner's AWS credentials. */
  stackOutputs(stack: string, region: string, profile?: string): Promise<Record<string, string>>;
  /** An SSM parameter's value, with the owner's AWS credentials; null when it's missing. */
  parameter(name: string, region: string, profile?: string): Promise<string | null>;
}

type Flags = Record<string, string>;

function parse(argv: string[]): { args: string[]; flags: Flags } {
  const args: string[] = [], flags: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) flags[a.slice(2)] = "true";
      else { flags[a.slice(2)] = next; i++; }
    } else args.push(a);
  }
  return { args, flags };
}

const need = (v: string | undefined, what: string): string => {
  if (!v) throw new UsageError(`needs ${what}`);
  return v;
};
class UsageError extends Error {}

/** Runs one account command; the exit code. */
export async function adminCommand(argv: string[], io: AdminIo, d: AdminDeps): Promise<number> {
  const [group, sub] = argv;
  const { args, flags } = parse(argv.slice(2));
  try {
    switch (`${group} ${sub}`) {
      case "account status": {
        const stack = need(flags.stack, "--stack NAME");
        const region = need(flags.region, "--region R");
        const out = await d.stackOutputs(stack, region, flags["aws-profile"]);
        const fp = out.ExecutorId ? await d.parameter(`/pixie-env/${out.ExecutorId}/relay-key`, region, flags["aws-profile"]) : null;
        io.out(`stack ${stack}: executor ${out.ExecutorId ?? "?"}, key ${fp ?? "not published yet"}`);
        return 0;
      }
      default:
        throw new UsageError(`unknown command ${argv.slice(0, 2).join(" ")}`);
    }
  } catch (e) {
    const err = e as Error & { code?: string; needsHuman?: string };
    io.err(e instanceof UsageError ? `${argv.slice(0, 2).join(" ")}: ${err.message}` : `${err.code ?? "error"}: ${err.message}${err.needsHuman ? `\nneeds a person: ${err.needsHuman}` : ""}`);
    return e instanceof UsageError ? 2 : 1;
  }
}

/** The production stand-ins: the owner's AWS credentials for the stack. */
export async function adminDeps(): Promise<AdminDeps> {
  return {
    stackOutputs: async (stack, region, profile) => {
      const { CloudFormationClient, DescribeStacksCommand } = await import("@aws-sdk/client-cloudformation");
      const r = await new CloudFormationClient({ region, ...(profile ? { profile } : {}) }).send(new DescribeStacksCommand({ StackName: stack }));
      return Object.fromEntries((r.Stacks?.[0]?.Outputs ?? []).map((o) => [o.OutputKey ?? "", o.OutputValue ?? ""]));
    },
    parameter: async (name, region, profile) => {
      const { SSMClient, GetParameterCommand } = await import("@aws-sdk/client-ssm");
      try {
        return (await new SSMClient({ region, ...(profile ? { profile } : {}) }).send(new GetParameterCommand({ Name: name }))).Parameter?.Value ?? null;
      } catch (e) {
        if ((e as { name?: string }).name === "ParameterNotFound") return null;
        throw e;
      }
    },
  };
}
