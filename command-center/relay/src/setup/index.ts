import { installFrom, offer } from "./offers.js";
import { readFileSync } from "node:fs";
import { check } from "./check.js";
import { setupContext, type SetupContext } from "./context.js";
import { doctor } from "./doctor.js";
import { init } from "./init.js";
import { projectCommand, slugCommand } from "./project.js";
import { interactiveSetup } from "./interactive.js";
import { login } from "./login.js";
import { emit, SetupFailure, type Output } from "./result.js";
import { installService, removeService } from "./service.js";
import { supervisorSettings } from "./supervisor.js";
import { tokens } from "./tokens.js";
import { verify } from "./verify.js";
import { update } from "./update.js";
import { version } from "./version.js";

export const SETUP_USAGE = `usage: command-center setup [<step>] [--json] [--state-dir <path>]

  (no step)                 run every step at a terminal, with prompts
  check                     Node.js, a logged-in Claude Code, and the Slack CLI
  login                     start the Slack CLI's login: prints the slash command to send in Slack
  login --ticket <t> --challenge <code>
                            finish the login with the code Slack showed
  init --owner <U…> [--machine <name>] [--port <n>] [--name <app name>] [--team <T…>] [--manual] [--force]
  init --discord --owner <user id> --guild <server id> [--channel <name>] [--machine <name>] [--port <n>] [--force]
                            write the machine's settings (no projects) and the Slack app project
  service install|remove    run the command center as a user service (systemd or launchd)
  verify [--wait <seconds>] wait until the command center is connected to Slack
  tokens                    manual setup only: read both tokens from standard input into the env file
  tokens --discord          read the Discord bot's token from standard input into the env file
  slug [--dir <path>]       the folder's slug, and its project when it is one already
  project --dir <path> [--remove]
                            make the folder a project, or remove it, through the running service
  supervisor [--morning-summary <HH:MM|off>] [--enabled <true|false>] [--ob <path>]
                            write the supervisor's settings into supervisor.yaml, keeping the others, and print it;
                            --ob sets another ob than the one beside the command center
  offer --from <plugin folder>
                            copy a plugin folder's command center into the install folder and record it offered
  install --from <plugin folder>
                            the first install: offer the folder and point current at its copy
  version                   whether the service runs the command center of the newest offered plugin copy
  update [--auto]           move the service onto the newest offered copy, or put the service back
                            (--auto: the updater's mode, which waits while a turn is open)`;

/** Parses `--flag value`, `--flag=value` and boolean flags. Repeatable flags collect into arrays. */
export function parseFlags(args: string[], spec: { values: string[]; multi?: string[]; bools?: string[] }) {
  const values: Record<string, string> = {};
  const multi: Record<string, string[]> = {};
  const bools = new Set<string>();
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = a.slice(2, eq < 0 ? undefined : eq);
    if (spec.bools?.includes(name)) {
      bools.add(name);
      continue;
    }
    const isMulti = spec.multi?.includes(name);
    if (!isMulti && !spec.values.includes(name)) throw new SetupFailure("invalid_input", `unknown flag --${name}`);
    const v = eq >= 0 ? a.slice(eq + 1) : args[++i];
    if (v === undefined) throw new SetupFailure("invalid_input", `--${name} needs a value`);
    if (isMulti) (multi[name] ??= []).push(v);
    else values[name] = v;
  }
  return { values, multi, bools, positional };
}

const COMMON = ["state-dir"];

/** `command-center setup …` and `command-center doctor`. */
export async function runSetup(argv: string[], deps: { ctx?: (stateDir?: string) => SetupContext; out?: Output; stdin?: () => string } = {}): Promise<number> {
  const [step, ...rest] = argv;
  const json = rest.includes("--json") || step === "--json";
  const args = rest.filter((a) => a !== "--json");
  const makeCtx = deps.ctx ?? ((stateDir?: string) => setupContext({ stateDir }));
  const label = step === "doctor" ? "doctor" : `setup ${step ?? ""}`.trim();
  if (step === "help" || step === "--help" || step === "-h") {
    (deps.out?.stdout ?? ((s: string) => process.stdout.write(s)))(SETUP_USAGE + "\n");
    return 0;
  }
  return emit(
    label,
    json,
    async () => {
      switch (step) {
        case "check": {
          const f = parseFlags(args, { values: COMMON });
          return check(makeCtx(f.values["state-dir"]));
        }
        case "login": {
          const f = parseFlags(args, { values: [...COMMON, "ticket", "challenge"], bools: ["new"] });
          return login(makeCtx(f.values["state-dir"]), { ticket: f.values.ticket, challenge: f.values.challenge, fresh: f.bools.has("new") });
        }
        case "init": {
          // --viewer and --viewer-port are the earlier flags: the command center always runs, on --port.
          const f = parseFlags(args, { values: [...COMMON, "name", "team", "machine", "port", "viewer-port", "guild", "channel"], multi: ["owner"], bools: ["manual", "force", "viewer", "discord"] });
          if (f.bools.has("discord") && f.values.guild === undefined) throw new SetupFailure("invalid_input", "--discord needs --guild <server id>");
          const port = f.values.port ?? f.values["viewer-port"];
          return init(makeCtx(f.values["state-dir"]), {
            owners: f.multi.owner ?? [],
            ...(port !== undefined ? { port: Number(port) } : {}),
            ...(f.values.machine !== undefined ? { machine: f.values.machine } : {}),
            name: f.values.name,
            team: f.values.team,
            manual: f.bools.has("manual"),
            force: f.bools.has("force"),
            ...(f.bools.has("discord") && f.values.guild !== undefined ? { discord: { guild: f.values.guild, ...(f.values.channel === undefined ? {} : { channel: f.values.channel }) } } : {}),
          });
        }
        case "service": {
          const f = parseFlags(args, { values: COMMON });
          const ctx = makeCtx(f.values["state-dir"]);
          if (f.positional[0] === "install") return installService(ctx);
          if (f.positional[0] === "remove") return removeService(ctx);
          throw new SetupFailure("invalid_input", "usage: command-center setup service install|remove");
        }
        case "verify": {
          const f = parseFlags(args, { values: [...COMMON, "wait"] });
          const wait = f.values.wait === undefined ? 0 : Number(f.values.wait);
          if (!Number.isFinite(wait) || wait < 0) throw new SetupFailure("invalid_input", "--wait: expected a number of seconds");
          return verify(makeCtx(f.values["state-dir"]), { wait });
        }
        case "tokens": {
          const f = parseFlags(args, { values: COMMON, bools: ["discord"] });
          return tokens(makeCtx(f.values["state-dir"]), (deps.stdin ?? (() => readFileSync(0, "utf8")))(), f.bools.has("discord") ? "discord" : "slack");
        }
        case "slug": {
          const f = parseFlags(args, { values: [...COMMON, "dir"] });
          return slugCommand(makeCtx(f.values["state-dir"]), f.values.dir ?? process.cwd());
        }
        case "project": {
          const f = parseFlags(args, { values: [...COMMON, "dir"], bools: ["remove"] });
          const dir = f.values.dir ?? process.cwd();
          return projectCommand(makeCtx(f.values["state-dir"]), f.bools.has("remove") ? { dir, remove: true } : { dir });
        }
        case "supervisor": {
          const f = parseFlags(args, { values: [...COMMON, "morning-summary", "enabled", "ob"] });
          return supervisorSettings(makeCtx(f.values["state-dir"]), {
            morningSummary: f.values["morning-summary"],
            enabled: f.values.enabled,
            ob: f.values.ob,
          });
        }
        case "offer":
        case "install": {
          const f = parseFlags(args, { values: [...COMMON, "from"] });
          const from = f.values.from;
          if (!from) throw new SetupFailure("invalid_input", `usage: setup ${step} --from <plugin folder>`);
          const ctx = makeCtx(f.values["state-dir"]);
          if (step === "offer") return { ...(await offer(ctx, from)) };
          const r = await installFrom(ctx, from);
          if (!r.ok) throw new SetupFailure("command_failed", r.message, { error: r.error });
          return { ...r };
        }
        case "version": {
          // --no-fetch is accepted for skills written for an earlier build; the check asks nothing remote.
          const f = parseFlags(args, { values: COMMON, bools: ["no-fetch"] });
          return { ...(await version(makeCtx(f.values["state-dir"]))) };
        }
        case "update": {
          const f = parseFlags(args, { values: COMMON, bools: ["auto"] });
          return { ...(await update(makeCtx(f.values["state-dir"]), {}, { auto: f.bools.has("auto") })) };
        }
        case "doctor": {
          const f = parseFlags(args, { values: COMMON });
          return doctor(makeCtx(f.values["state-dir"]));
        }
        default:
          throw new SetupFailure("invalid_input", `unknown setup step ${step}\n${SETUP_USAGE}`);
      }
    },
    deps.out,
  );
}

/** `command-center setup` with no step, or only `--state-dir`. */
export async function runInteractiveSetup(argv: string[]): Promise<number> {
  const f = parseFlags(argv, { values: [...COMMON, "port"] });
  const port = f.values.port === undefined ? undefined : Number(f.values.port);
  return interactiveSetup(setupContext({ stateDir: f.values["state-dir"] }), { input: process.stdin, output: process.stdout, port });
}
