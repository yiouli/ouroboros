import { stringify } from "yaml";
import { DEFAULT_APP_NAME } from "../config.js";

/** The parts of a Slack app manifest the command center sets. */
export interface SlackAppManifest {
  display_information: { name: string; description: string };
  features: {
    bot_user: { display_name: string; always_online: boolean };
    app_home: { messages_tab_enabled: boolean; messages_tab_read_only_enabled: boolean };
    /** Slack's agent messaging experience in the bot's direct messages (supervisor design, "Messenger"). */
    agent_view: { agent_description: string; suggested_prompts: { title: string; message: string }[] };
    /** The commands the owner types in a message box, such as `/ob-status`. */
    slash_commands: { command: string; description: string; should_escape: boolean }[];
  };
  oauth_config: { scopes: { bot: string[] } };
  settings: {
    event_subscriptions: { bot_events: string[] };
    interactivity: { is_enabled: boolean };
    org_deploy_enabled: boolean;
    socket_mode_enabled: boolean;
    token_rotation_enabled: boolean;
  };
}

/**
 * Bot scopes: what the messenger calls. The channel and pin scopes remain so the first start after the
 * quiet-slack change can delete the old dashboards and archive the old session channels, and so an app
 * made before it needs no reinstall.
 */
export const BOT_SCOPES = [
  "channels:history",
  "groups:history",
  // The bot's direct messages: build status, blockers, dives and the supervisor's answers.
  "im:history",
  "im:write",
  "chat:write",
  "channels:manage",
  "groups:write",
  "channels:read",
  "groups:read",
  "channels:join",
  "pins:read",
  "pins:write",
  // Mark a message that wasn't delivered.
  "reactions:write",
  "users:read",
  // The supervisor's status line and suggested prompts in the owner's direct messages (supervisor design, "Messenger").
  "assistant:write",
  // The `/ob-status` command, which opens the work overview.
  "commands",
];

/**
 * Events the messenger handles: an owner's message in a direct message or a session's private channel, a
 * private channel's archive, a person leaving it, and its deletion (design §8.2, §11.9), and the owner opening the
 * direct messages, the event Slack's agent view asks for in place of `assistant_thread_started` (supervisor design,
 * "Messenger"). Button clicks come through interactivity.
 */
export const BOT_EVENTS = ["message.im", "message.groups", "group_archive", "member_left_channel", "group_deleted", "app_home_opened"];

/** The prompts the agent view shows at the top of the bot's direct messages (supervisor design, "Owner's direct messages"). */
export const SUGGESTED_PROMPTS = ["What needs me?", "What moved today?", "What's stuck?"].map((p) => ({ title: p, message: p }));

/** The command that opens the work overview in a modal, anywhere in Slack. */
export const STATUS_COMMAND = "/ob-status";

/** Slack's limit on a command's length, slash included. */
const MAX_COMMAND = 32;

/**
 * The app's status command, named after its machine ("Ouroboros magicbox" gets `/ob-status-magicbox`): Slack hands a
 * command name to one app in a workspace, so with one name every machine's bot would show the same machine's overview.
 */
export function statusCommand(appName: string): string {
  const machine = appName.replace(new RegExp(`^${DEFAULT_APP_NAME}\\b`, "i"), "").toLowerCase().replace(/[^a-z0-9_]+/g, "-").replace(/^-+|-+$/g, "");
  return machine === "" ? STATUS_COMMAND : `${STATUS_COMMAND}-${machine}`.slice(0, MAX_COMMAND).replace(/-+$/, "");
}

const AGENT_DESCRIPTION = "This machine's command center supervisor: it reports on the work of your Claude Code sessions and answers your questions about it.";

/**
 * The app manifest, owned by the installed command center. The launcher's get-manifest hook prints it as
 * JSON on every launch; `command-center manifest` prints it as YAML for the manual setup (relay README, Manual setup).
 */
export function renderManifest(opts: { appName?: string } = {}): SlackAppManifest {
  const name = opts.appName ?? DEFAULT_APP_NAME;
  return {
    display_information: { name, description: "This machine's Claude Code sessions: each build's status in your direct messages, and a live thread of any session you dive into." },
    features: {
      bot_user: { display_name: name, always_online: true },
      app_home: { messages_tab_enabled: true, messages_tab_read_only_enabled: false },
      // Slack's agent view (`agent_view`): new apps can no longer turn on the older `assistant_view`.
      agent_view: { agent_description: AGENT_DESCRIPTION, suggested_prompts: SUGGESTED_PROMPTS.map((p) => ({ ...p })) },
      // Socket Mode delivers the command, so it needs no request URL.
      slash_commands: [
        { command: statusCommand(name), description: "Show the overview of all work", should_escape: false },
      ],
    },
    oauth_config: { scopes: { bot: [...BOT_SCOPES] } },
    settings: {
      event_subscriptions: { bot_events: [...BOT_EVENTS] },
      interactivity: { is_enabled: true },
      org_deploy_enabled: false,
      socket_mode_enabled: true,
      token_rotation_enabled: false,
    },
  };
}

/**
 * The exact text the get-manifest hook prints, trailing newline included. The kept hash of the applied manifest is taken
 * over this text, so the launcher can tell when a release changes the app's settings (the command center design, §12).
 */
export function manifestText(appName?: string): string {
  return JSON.stringify(renderManifest({ appName })) + "\n";
}

/** The manifest as YAML, for pasting into Slack's app settings (manual setup). */
export function manifestYaml(opts: { appName?: string } = {}): string {
  return (
    "# Slack app manifest for the command center. Create the app from this at https://api.slack.com/apps,\n" +
    "# then generate an app-level token (connections:write) and install it to get the bot token.\n" +
    stringify(renderManifest(opts))
  );
}
