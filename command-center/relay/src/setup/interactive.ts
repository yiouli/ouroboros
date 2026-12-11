import { createInterface } from "node:readline/promises";
import { check } from "./check.js";
import type { SetupContext } from "./context.js";
import { init } from "./init.js";
import { login } from "./login.js";
import { SetupFailure } from "./result.js";
import { installService } from "./service.js";
import { verify } from "./verify.js";

/**
 * `command-center setup` with no step: the same steps the skill runs (the command center design, §7), with prompts at a terminal
 * for the challenge code.
 */
export async function interactiveSetup(ctx: SetupContext, io: { input: NodeJS.ReadableStream; output: NodeJS.WritableStream; port?: number }): Promise<number> {
  const rl = createInterface({ input: io.input, output: io.output, terminal: false });
  const lines = rl[Symbol.asyncIterator]();
  const ask = async (q: string) => {
    io.output.write(q);
    const next = await lines.next();
    if (next.done) throw new SetupFailure("invalid_input", "setup was cancelled");
    return String(next.value).trim();
  };
  const say = (s: string) => io.output.write(s + "\n");
  try {
    const c = await check(ctx);
    if (!c.node.ok) say(`Node.js ${c.node.version} is too old: install 24 or later.`);
    if (!c.claude_logged_in) say("Claude Code is not logged in: run `claude` once and log in.");
    if (!c.slack_cli) say(`The Slack CLI is missing. Install it with:\n  ${c.slack_cli_install}`);
    for (const w of c.warnings) say(`warning: ${w}`);
    if (!c.ready) return 1;

    let team = await login(ctx, {});
    for (let attempt = 0; !("team_id" in team); attempt++) {
      const ticket = team as { ticket: string; slash_command: string };
      say(`\nSend this in any Slack channel or DM of your workspace, and approve the dialog:\n\n  ${ticket.slash_command}\n`);
      const code = await ask("Code Slack showed you: ");
      try {
        team = await login(ctx, { ticket: ticket.ticket, challenge: code });
      } catch (err) {
        if (!(err instanceof SetupFailure) || err.code !== "ticket_invalid" || attempt >= 2) throw err;
        say(`${err.message}.`);
        team = await login(ctx, { fresh: true });
      }
    }
    const t = team as { team_id: string; team_name: string; user_id: string };
    say(`Slack CLI logged in to ${t.team_name} (${t.team_id}). You (${t.user_id}) are the first owner.`);

    const written = await init(ctx, { owners: [t.user_id], team: t.team_id, port: io.port });
    say(`Settings: ${written.config_path}${written.changed ? "" : " (unchanged)"}`);
    say(`Defaults: you are the only owner, the app is named after this machine, and the web app listens on port ${written.port}. Change them in the settings.`);

    const svc = await installService(ctx);
    for (const w of svc.warnings) say(`warning: ${w}`);
    say("Service installed. Waiting for the command center to connect to Slack…");
    const v = await verify(ctx, { wait: 90 });
    if (v.state !== "connected") {
      say(`Not connected yet. Check again with \`command-center setup verify --wait 60\`, or run \`command-center doctor\`.`);
      return 1;
    }
    const handle = "bot_handle" in v ? v.bot_handle : "the bot";
    say(`Connected as @${handle}.`);
    say("Next, in each project's folder, run `command-center setup project --dir . --create ob-<name>` (or ask Claude Code to set the command center up there).");
    return 0;
  } catch (err) {
    say(`setup stopped: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    rl.close();
  }
}
