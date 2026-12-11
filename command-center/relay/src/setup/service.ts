import { accessSync, constants, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { appProjectDir, RELAY_JS, renderAppProject } from "../launch/app-project.js";
import { resolveClaude } from "../claude.js";
import { LEGACY_UPDATER_UNITS } from "./autoUpdate.js";

import type { SetupContext } from "./context.js";
import { SetupFailure } from "./result.js";
import { requireSlackCli } from "./slack-cli.js";

export const SYSTEMD_UNIT = "pixie-relay.service";
export const LAUNCHD_LABEL = "com.pixie.relay";


/**
 * Setup's environment the service keeps: a state dir other than ~/.pixie-relay, and a Slack CLI
 * config dir other than ~/.slack (where its login lives). Both are unset in a normal setup.
 */
const PASSTHROUGH_ENV = ["PIXIE_RELAY_STATE_DIR", "SLACK_CONFIG_DIR"];

/** Where the service's files go, and what it runs. */
export interface ServicePlan {
  /** The unit file or launchd plist. */
  unitPath: string;
  unit: string;
  /** The launcher script, or undefined after a manual setup (the service runs the start hook directly). */
  launchScript?: { path: string; content: string };
  log: string;
  /** The service's environment, which the updater starts from. */
  env: Record<string, string>;
}

/** Whether the state dir was set up by hand: no app project, so no launcher (relay README, Manual setup). */
export function isManualSetup(stateDir: string): boolean {
  return !existsSync(join(appProjectDir(stateDir), ".slack", "hooks.json"));
}

/**
 * Renders the service (the command center design, §12). With an app project it runs the launcher: `launch.sh` asks
 * `command-center hook mode` how to start, then runs the start hook directly or `slack run` on the app `hook target`
 * names, and records a failed launch with `command-center hook failed`. After a manual setup it runs the start hook, and so the command center, directly.
 */
export async function planService(ctx: SetupContext, node = process.execPath): Promise<ServicePlan> {
  const manual = isManualSetup(ctx.stateDir);
  const log = join(ctx.stateDir, "launcher.log");
  const dirs = [dirname(node)];
  let launchScript: ServicePlan["launchScript"];
  let program: string[];
  let workDir = ctx.stateDir;
  if (!manual) {
    const cli = await requireSlackCli(ctx);
    dirs.push(dirname(cli.path));
    workDir = appProjectDir(ctx.stateDir);
    const path = join(ctx.stateDir, "launch.sh");
    launchScript = {
      path,
      content: [
        "#!/bin/sh",
        "# Written by `command-center setup service install`: the launcher (the command center design, §12). `hook mode`",
        "# says how to start: directly with the tokens the last start through the Slack CLI kept, or through `slack run`",
        "# on the app this state dir created. When either fails, `hook failed` records why from the lines this launch",
        "# logged, and marks the status lines.",
        `cd ${sh(workDir)} || exit 1`,
        `from=$(wc -c < ${sh(log)} 2>/dev/null || echo 0)`,
        `launch=$(${sh(node)} ${sh(RELAY_JS)} hook mode) || exit 1`,
        'mode=${launch%% *}',
        'reason=${launch#* }',
        'if [ "$mode" = direct ]; then',
        `  ${sh(node)} ${sh(RELAY_JS)} hook start --direct </dev/null`,
        "else",
        `  target=$(${sh(node)} ${sh(RELAY_JS)} hook target) || exit 1`,
        `  ${sh(cli.path)} run $target --manifest-source local --hide-triggers --skip-update </dev/null`,
        "fi",
        "code=$?",
        `[ "$code" -eq 0 ] || ${sh(node)} ${sh(RELAY_JS)} hook failed --log-from "$from" --reason "$reason"`,
        "exit $code",
        "",
      ].join("\n"),
    };
    program = ["/bin/sh", path];
  } else {
    program = [node, RELAY_JS, "hook", "start"];
  }
  try {
    dirs.push(dirname(resolveClaude(undefined, ctx.env, ctx.platform).command));
  } catch {
    // Not on PATH: the command center says so at boot, and sessions.claude_path fixes it.
  }
  const path = [...new Set([...dirs, "/usr/local/bin", "/usr/bin", "/bin"])].join(":");
  const env: Record<string, string> = { PATH: path };
  if (ctx.configPathIsCustom) env.PIXIE_RELAY_CONFIG = ctx.configPath;
  // The launcher must use the state dir and the Slack CLI login that setup used.
  for (const k of PASSTHROUGH_ENV) if (ctx.env[k]) env[k] = ctx.env[k]!;

  if (ctx.platform === "linux") {
    return { unitPath: join(ctx.home, ".config", "systemd", "user", SYSTEMD_UNIT), unit: systemdUnit(program, workDir, env, log), launchScript, log, env };
  }
  if (ctx.platform === "darwin") {
    return { unitPath: join(ctx.home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`), unit: launchdPlist(program, workDir, env, log), launchScript, log, env };
  }
  throw new SetupFailure("service_failed", `command-center setup service supports Linux and macOS; on ${ctx.platform}, run \`command-center hook start\` at logon yourself (README)`);
}

/** `command-center setup service install`: writes the unit and starts it. Unchanged content leaves a running service alone. */
export async function installService(ctx: SetupContext) {
  const plan = await planService(ctx);
  mkdirSync(dirname(plan.unitPath), { recursive: true });
  let changed = writeIfChanged(plan.unitPath, plan.unit);
  if (plan.launchScript) {
    changed = writeIfChanged(plan.launchScript.path, plan.launchScript.content, 0o700) || changed;
    // The start hook decides which build runs, so the hooks name this build's command, as the launcher does:
    // an update installs the service through the new build, and a checkout's old hooks must not outlive it (GH-406).
    const hooks = join(appProjectDir(ctx.stateDir), ".slack", "hooks.json");
    const before = existsSync(hooks) ? readFileSync(hooks, "utf8") : null;
    renderAppProject(ctx.stateDir);
    changed = readFileSync(hooks, "utf8") !== before || changed;
  }
  const warnings: string[] = [];
  if (ctx.platform === "linux") {
    await must(ctx, "systemctl", ["--user", "daemon-reload"]);
    await must(ctx, "systemctl", ["--user", "enable", SYSTEMD_UNIT]);
    const active = await serviceActive(ctx);
    if (changed || !active) await must(ctx, "systemctl", ["--user", changed && active ? "restart" : "start", SYSTEMD_UNIT]);
    const linger = await ctx.exec("loginctl", ["enable-linger", ctx.env.USER ?? ""]);
    if (linger.code !== 0) warnings.push("could not enable linger: the command center stops when you log out");
  } else {
    const domain = `gui/${process.getuid?.() ?? 0}`;
    const active = await serviceActive(ctx);
    if (changed || !active) {
      await ctx.exec("launchctl", ["bootout", `${domain}/${LAUNCHD_LABEL}`]);
      await must(ctx, "launchctl", ["bootstrap", domain, plan.unitPath]);
    }
  }
  // ob's service updater runs the updates now (GH-972): the command center's own is removed wherever it is.
  await removeUpdater(ctx);
  return { unit: plan.unitPath, launcher: plan.launchScript?.path ?? null, log: plan.log, active: await serviceActive(ctx), changed, warnings };
}

/** The first executable `name` on `env.PATH`, as `resolveClaude` finds `claude`. */
export function findOnPath(name: string, env: NodeJS.ProcessEnv): string | null {
  for (const dir of (env.PATH ?? "").split(":")) {
    if (!dir) continue;
    const file = join(dir, name);
    try {
      if (!statSync(file).isFile()) continue;
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      // not here
    }
  }
  return null;
}

const updaterPaths = (ctx: SetupContext) => ({
  service: join(ctx.home, ".config", "systemd", "user", LEGACY_UPDATER_UNITS.service),
  timer: join(ctx.home, ".config", "systemd", "user", LEGACY_UPDATER_UNITS.timer),
  plist: join(ctx.home, "Library", "LaunchAgents", `${LEGACY_UPDATER_UNITS.label}.plist`),
});

/**
 * Removes the command center's own updater, from before ob's service updater took over (GH-972), and says whether
 * there was one. Under `PIXIE_CC_UPDATING`, a loaded macOS agent is never booted out: it may be the process running
 * the update.
 */
export async function removeUpdater(ctx: SetupContext): Promise<{ removed: boolean }> {
  const paths = updaterPaths(ctx);
  if (ctx.platform === "darwin") {
    if (!existsSync(paths.plist)) return { removed: false };
    if (ctx.env.PIXIE_CC_UPDATING !== "1") await ctx.exec("launchctl", ["bootout", `gui/${process.getuid?.() ?? 0}/${LEGACY_UPDATER_UNITS.label}`]);
    rmSync(paths.plist, { force: true });
    return { removed: true };
  }
  if (!existsSync(paths.timer) && !existsSync(paths.service)) return { removed: false };
  // Stopping the timer never stops its service, so this is safe while that service runs an update.
  await ctx.exec("systemctl", ["--user", "disable", "--now", LEGACY_UPDATER_UNITS.timer]);
  rmSync(paths.timer, { force: true });
  rmSync(paths.service, { force: true });
  await ctx.exec("systemctl", ["--user", "daemon-reload"]);
  return { removed: true };
}

/** `command-center setup service remove`: stops the service and deletes its files. */
export async function removeService(ctx: SetupContext) {
  const plan = await planService(ctx).catch(() => undefined);
  const unitPath =
    plan?.unitPath ??
    (ctx.platform === "darwin" ? join(ctx.home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`) : join(ctx.home, ".config", "systemd", "user", SYSTEMD_UNIT));
  if (ctx.platform === "darwin") {
    await ctx.exec("launchctl", ["bootout", `gui/${process.getuid?.() ?? 0}/${LAUNCHD_LABEL}`]);
    rmSync(unitPath, { force: true });
  } else {
    await ctx.exec("systemctl", ["--user", "disable", "--now", SYSTEMD_UNIT]);
    rmSync(unitPath, { force: true });
    await ctx.exec("systemctl", ["--user", "daemon-reload"]);
  }
  rmSync(join(ctx.stateDir, "launch.sh"), { force: true });
  // The updater is ob's (GH-972): an update and a removal both leave it.
  return { unit: unitPath, active: false };
}

/** Whether the service manager reports the command center's service as running. */
export async function serviceActive(ctx: SetupContext): Promise<boolean> {
  if (ctx.platform === "linux") {
    const r = await ctx.exec("systemctl", ["--user", "is-active", SYSTEMD_UNIT]);
    return r.stdout.trim() === "active" || r.stdout.trim() === "activating";
  }
  if (ctx.platform === "darwin") {
    const r = await ctx.exec("launchctl", ["print", `gui/${process.getuid?.() ?? 0}/${LAUNCHD_LABEL}`]);
    return r.code === 0 && /state = running/.test(r.stdout);
  }
  return false;
}

function systemdUnit(program: string[], workDir: string, env: Record<string, string>, log: string): string {
  return [
    "# Written by `command-center setup service install` (the command center design, §12). Rerun it instead of editing this file.",
    "[Unit]",
    "Description=Pixie command center (launcher and service)",
    "After=network-online.target",
    "Wants=network-online.target",
    "StartLimitIntervalSec=0",
    "",
    "[Service]",
    `WorkingDirectory=${workDir}`,
    `ExecStart=${program.map(systemdQuote).join(" ")}`,
    ...Object.entries(env).map(([k, v]) => `Environment=${systemdQuote(`${k}=${v}`)}`),
    "# The launcher exits after a long idle period and on auth errors; each exit is a normal restart.",
    "Restart=always",
    "RestartSec=10",
    "RestartSteps=5",
    "RestartMaxDelaySec=300",
    `StandardOutput=append:${log}`,
    `StandardError=append:${log}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

function launchdPlist(program: string[], workDir: string, env: Record<string, string>, log: string): string {
  const x = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!-- Written by \`command-center setup service install\` (the command center design, §12). Rerun it instead of editing this file. -->
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${program.map((a) => `    <string>${x(a)}</string>`).join("\n")}
  </array>
  <key>WorkingDirectory</key><string>${x(workDir)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env)
  .map(([k, v]) => `    <key>${x(k)}</key><string>${x(v)}</string>`)
  .join("\n")}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${x(log)}</string>
  <key>StandardErrorPath</key><string>${x(log)}</string>
</dict>
</plist>
`;
}

async function must(ctx: SetupContext, cmd: string, args: string[]): Promise<void> {
  const r = await ctx.exec(cmd, args);
  if (r.code !== 0) throw new SetupFailure("service_failed", `${cmd} ${args.join(" ")} failed: ${(r.stderr || r.stdout).trim().slice(0, 400)}`);
}

function writeIfChanged(file: string, content: string, mode = 0o644): boolean {
  if (existsSync(file) && readFileSync(file, "utf8") === content) return false;
  writeFileSync(file, content, { mode });
  return true;
}

/** Quotes for /bin/sh. */
function sh(s: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Quotes a word for a systemd unit, and doubles `$` and `%`, which systemd would expand. */
function systemdQuote(s: string): string {
  const escaped = s.replace(/\$/g, "$$$$").replace(/%/g, "%%");
  return /^[A-Za-z0-9_./:@+=,-]+$/.test(escaped) ? escaped : `"${escaped.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
