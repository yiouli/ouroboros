/* App settings that wait on the Slack CLI's login (the command center design, §12): the running command center pushes
   them itself, and when the CLI's login lapsed it asks the owner for one in its direct messages, once per manifest,
   and finishes the login from the code the owner replies with. */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SetupContext } from "../setup/context.js";
import { login } from "../setup/login.js";
import { SetupFailure } from "../setup/result.js";
import { requireSlackCli, slack } from "../setup/slack-cli.js";
import { appProjectDir, readAppId } from "./app-project.js";
import { keepAppliedManifest, manifestHash } from "./keptTokens.js";
import { appSettingsApplied } from "./launchMode.js";
import { LOGIN_LAPSED } from "./launchFailure.js";
import { manifestText, statusCommand } from "./manifest.js";

/** `app-settings-login.json`: the direct message the owner got for this manifest; `ticket` while a login waits on their code. */
export interface AppSettingsAsk {
  manifest_sha256: string;
  thread: string;
  ticket: string | null;
}

export interface AppSettingsLoginDeps {
  ctx: SetupContext;
  teamId: string;
  appName?: string;
  machine: string;
  /** Posts Slack mrkdwn in the owner's direct messages, in `thread` when given, and returns the message's id. */
  post(text: string, thread?: string): Promise<string>;
  log(message: string): void;
}

type Push = { ok: true } | { ok: false; lapsed: boolean; error: string };

export class AppSettingsLogin {
  private busy: Promise<void> = Promise.resolve();

  constructor(private readonly deps: AppSettingsLoginDeps) {}

  /**
   * At each connection to Slack: pushes this build's app settings when they wait, and tells the owner once per manifest
   * when that fails. A retry for a manifest the owner already heard of says something only when it works.
   */
  check(): Promise<void> {
    return this.serial(async () => {
      const appId = this.waitingApp();
      if (appId === undefined) {
        rmSync(this.file, { force: true });
        return;
      }
      const asked = this.asked();
      const push = await this.push(appId);
      if (push.ok) {
        if (asked) await this.deps.post(this.pushed(""), asked.thread);
        return;
      }
      if (asked) return;
      if (!push.lapsed) {
        const thread = await this.deps.post(`This machine's Slack app settings couldn't be pushed, so \`${this.command}\` may be missing or out of date in Slack. The Slack CLI said: ${quote(push.error)}`);
        this.save({ manifest_sha256: this.hash, thread, ticket: null });
        return;
      }
      const ticket = await this.ticket();
      const thread = await this.deps.post(
        `This machine's Slack app settings couldn't be updated: the Slack CLI's login on ${this.deps.machine} has lapsed, so \`${this.command}\` isn't in Slack yet. ` +
          `Send \`/slackauthticket ${ticket}\` in any Slack message box and confirm it, then reply in this thread with the code Slack shows you.`,
      );
      this.save({ manifest_sha256: this.hash, thread, ticket });
    });
  }

  /** Whether a direct message in `thread` answers the login this command center asked for. */
  takes(thread: string | undefined): boolean {
    const asked = this.asked();
    return thread !== undefined && asked?.thread === thread && asked.ticket !== null;
  }

  /** The owner's reply in the login thread: the code Slack gave for the ticket. */
  reply(text: string): Promise<void> {
    return this.serial(async () => {
      const asked = this.asked();
      if (!asked?.ticket) return;
      const code = text.replace(/[`*_~]/g, "").trim();
      try {
        await login(this.deps.ctx, { ticket: asked.ticket, challenge: code });
      } catch (err) {
        const ticket = await this.ticket();
        this.save({ ...asked, ticket });
        const why = err instanceof SetupFailure && err.code === "ticket_invalid" ? "That code wasn't accepted, or its ticket expired." : `The login failed: ${quote(errorText(err))}`;
        await this.deps.post(`${why} Send \`/slackauthticket ${ticket}\` in any Slack message box and confirm it, then reply here with the new code.`, asked.thread);
        return;
      }
      const appId = this.waitingApp();
      const push = appId === undefined ? ({ ok: true } as const) : await this.push(appId);
      if (push.ok) {
        await this.deps.post(this.pushed("Signed in. "), asked.thread);
        return;
      }
      this.save({ ...asked, ticket: null });
      await this.deps.post(`Signed in, but the app settings push failed, so \`${this.command}\` isn't in Slack yet. The Slack CLI said: ${quote(push.error)}`, asked.thread);
    });
  }

  private get manifest(): string {
    return manifestText(this.deps.appName);
  }

  private get hash(): string {
    return manifestHash(this.manifest);
  }

  private get command(): string {
    return statusCommand(this.deps.appName ?? "");
  }

  private get file(): string {
    return join(this.deps.ctx.stateDir, "app-settings-login.json");
  }

  private pushed(prefix: string): string {
    return `${prefix}Pushed the app settings: \`${this.command}\` works in Slack now.`;
  }

  /** The app the Slack CLI created, when this build's settings aren't the ones it last applied; a manual setup has none. */
  private waitingApp(): string | undefined {
    if (appSettingsApplied(this.deps.ctx.stateDir, this.manifest) !== false) return undefined;
    return readAppId(this.deps.ctx.stateDir, this.deps.teamId);
  }

  private async push(appId: string): Promise<Push> {
    const cli = await requireSlackCli(this.deps.ctx);
    const r = await slack(this.deps.ctx, cli, ["manifest", "sync", "--manifest-source", "local", "--app", appId], { cwd: appProjectDir(this.deps.ctx.stateDir) });
    const text = `${r.stdout}\n${r.stderr}`;
    if (r.code === 0) {
      keepAppliedManifest(this.deps.ctx.stateDir, this.manifest);
      rmSync(this.file, { force: true });
      this.deps.log(`[AppSettings] pushed the app settings for ${this.command}`);
      return { ok: true };
    }
    const error = lastLines(text);
    this.deps.log(`[AppSettings] the app settings push failed: ${error}`);
    return { ok: false, lapsed: LOGIN_LAPSED.test(text), error };
  }

  private async ticket(): Promise<string> {
    const r = await login(this.deps.ctx, { fresh: true });
    if (!("ticket" in r) || !r.ticket) throw new SetupFailure("command_failed", "slack login --no-prompt gave no ticket");
    return r.ticket;
  }

  private asked(): AppSettingsAsk | null {
    if (!existsSync(this.file)) return null;
    try {
      const a = JSON.parse(readFileSync(this.file, "utf8")) as AppSettingsAsk;
      return a.manifest_sha256 === this.hash ? a : null;
    } catch {
      return null;
    }
  }

  private save(a: AppSettingsAsk): void {
    writeFileSync(this.file, JSON.stringify(a) + "\n", { mode: 0o600 });
  }

  /** One step at a time: a reply that lands while a check runs waits for it. */
  private serial(step: () => Promise<void>): Promise<void> {
    const next = this.busy.then(step);
    this.busy = next.catch((err: unknown) => this.deps.log(`[AppSettings] ${errorText(err)}`));
    return next;
  }
}

/** The Slack CLI's last lines that say something, without its pointer to its debug log. */
function lastLines(text: string): string {
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => l !== "" && !/slack-debug-.*\.log|^Suggestion$/.test(l));
  return lines.slice(-3).join(" ").slice(0, 400);
}

function quote(s: string): string {
  return `\`${s.replace(/`/g, "'")}\``;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
