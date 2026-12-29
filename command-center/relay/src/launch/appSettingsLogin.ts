/* App settings that wait on the Slack CLI's login (the command center design, §12): the running command center pushes
   them itself, and when the CLI's login lapsed it asks the owner for one in its direct messages, once per manifest,
   and finishes the login from the code the owner replies with. The owner can also ask the supervisor for a ticket at
   any time, and send it the code (GH-88). */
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

/**
 * `app-settings-login.json`: the ticket of the login that waits on the owner's code, and the direct message the owner
 * got for this manifest (`manifest_sha256` and `thread`), when there is one.
 */
export interface AppSettingsAsk {
  manifest_sha256?: string;
  thread?: string;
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

/** How to use a ticket: Slack's tickets last about 10 minutes. */
const send = (ticket: string) => `Send \`/slackauthticket ${ticket}\` in any Slack message box within about 10 minutes and confirm it`;

export class AppSettingsLogin {
  private busy: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: AppSettingsLoginDeps) {}

  /**
   * At each connection to Slack: pushes this build's app settings when they wait, and tells the owner once per manifest
   * when that fails. A retry for a manifest the owner already heard of says something only when it works.
   */
  check(): Promise<void> {
    return this.serial(async () => {
      const appId = this.waitingApp();
      if (appId === undefined) {
        // Nothing waits: an ask for older settings ends, and a ticket the owner asked for stays.
        if (this.state().thread !== undefined) this.save({ ticket: this.state().ticket });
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
        this.save({ ...this.state(), manifest_sha256: this.hash, thread });
        return;
      }
      const ticket = await this.issue();
      const thread = await this.deps.post(
        `This machine's Slack app settings couldn't be updated: the Slack CLI's login on ${this.deps.machine} has lapsed, so \`${this.command}\` isn't in Slack yet. ` +
          `${send(ticket)}, then reply in this thread with the code Slack shows you. Any other reply here gets you a new ticket.`,
      );
      this.save({ manifest_sha256: this.hash, thread, ticket });
    });
  }

  /** Whether a direct message in `thread` answers the login this command center asked for. */
  takes(thread: string | undefined): boolean {
    const asked = this.asked();
    return asked !== null && asked.thread === thread && asked.ticket !== null;
  }

  /** The owner's reply in the login thread: the code Slack gave for the ticket, or anything else, which gets a new ticket. */
  reply(text: string): Promise<void> {
    return this.serial(async () => {
      const asked = this.asked();
      if (!asked?.ticket) return;
      await this.deps.post(await this.finish(asked.ticket, text, "here"), asked.thread);
    });
  }

  /** A new ticket, as the owner reads it: how to send it, and to reply with the code. For the supervisor's tool. */
  ticket(): Promise<string> {
    return this.serial(async () => `${send(await this.issue())}, then reply with the code Slack shows you.`);
  }

  /** The owner's code for the latest ticket: the login's outcome and the push's, as the owner reads them. For the supervisor's tool. */
  code(text: string): Promise<string> {
    return this.serial(async () => {
      const ticket = this.state().ticket;
      return ticket === null ? "No Slack CLI login waits for a code: ask for a new ticket first." : await this.finish(ticket, text, "");
    });
  }

  /** Completes the login with the latest ticket, then pushes waiting settings. A code Slack refuses gets a fresh ticket. */
  private async finish(ticket: string, text: string, where: string): Promise<string> {
    const code = text.replace(/[`*_~]/g, "").trim();
    try {
      await login(this.deps.ctx, { ticket, challenge: code });
    } catch (err) {
      const fresh = await this.issue();
      const why = err instanceof SetupFailure && err.code === "ticket_invalid" ? "That code wasn't accepted, or its ticket expired." : `The login failed: ${quote(errorText(err))}`;
      return `${why} ${send(fresh)}, then reply${where === "" ? "" : ` ${where}`} with the new code.`;
    }
    this.save({ ...this.state(), ticket: null });
    const appId = this.waitingApp();
    if (appId === undefined) return `Signed in. The Slack app's settings are up to date: \`${this.command}\` works in Slack.`;
    const push = await this.push(appId);
    if (push.ok) return this.pushed("Signed in. ");
    return `Signed in, but the app settings push failed, so \`${this.command}\` isn't in Slack yet. The Slack CLI said: ${quote(push.error)}`;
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

  /** Starts a ticket login and keeps its ticket, which replaces any earlier one. */
  private async issue(): Promise<string> {
    const r = await login(this.deps.ctx, { fresh: true });
    if (!("ticket" in r) || !r.ticket) throw new SetupFailure("command_failed", "slack login --no-prompt gave no ticket");
    this.save({ ...this.state(), ticket: r.ticket });
    return r.ticket;
  }

  /** The ask for this build's manifest, with the thread it was posted in. */
  private asked(): (AppSettingsAsk & { thread: string }) | null {
    const s = this.state();
    return s.manifest_sha256 === this.hash && s.thread !== undefined ? { ...s, thread: s.thread } : null;
  }

  private state(): AppSettingsAsk {
    if (!existsSync(this.file)) return { ticket: null };
    try {
      return JSON.parse(readFileSync(this.file, "utf8")) as AppSettingsAsk;
    } catch {
      return { ticket: null };
    }
  }

  private save(a: AppSettingsAsk): void {
    writeFileSync(this.file, JSON.stringify(a) + "\n", { mode: 0o600 });
  }

  /** One step at a time: a reply that lands while a check runs waits for it. */
  private serial<T>(step: () => Promise<T>): Promise<T> {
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
