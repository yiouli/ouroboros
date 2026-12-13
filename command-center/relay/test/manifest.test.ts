import { describe, expect, it } from "vitest";
import { BOT_EVENTS, BOT_SCOPES, renderManifest, SUGGESTED_PROMPTS } from "../src/launch/manifest.js";

// The supervisor talks to the owner in the bot's direct messages, with Slack's agent experience (supervisor design, "Messenger").
describe("the manifest's assistant experience (GH-717)", () => {
  it("asks for assistant:write and app_home_opened, the event the agent view uses, and not assistant_thread_started", () => {
    const m = renderManifest();
    expect(BOT_SCOPES).toContain("assistant:write");
    expect(m.oauth_config.scopes.bot).toContain("assistant:write");
    expect(BOT_EVENTS).toContain("app_home_opened");
    expect(m.settings.event_subscriptions.bot_events).toContain("app_home_opened");
    // Slack's manifest check: "Agent View should not use `assistant_thread_started`".
    expect(m.settings.event_subscriptions.bot_events).not.toContain("assistant_thread_started");
    // The direct messages themselves still need these.
    for (const scope of ["chat:write", "im:history"]) expect(m.oauth_config.scopes.bot).toContain(scope);
    expect(m.settings.event_subscriptions.bot_events).toContain("message.im");
  });

  it("turns on the agent view, with a description and the three suggested prompts", () => {
    const m = renderManifest();
    const view = m.features.agent_view;
    expect(view.agent_description.length).toBeGreaterThan(0);
    expect(view.agent_description.length).toBeLessThanOrEqual(300);
    expect(view.suggested_prompts.map((p) => p.title)).toEqual(["What needs me?", "What moved today?", "What's stuck?"]);
    for (const p of view.suggested_prompts) expect(p.message).toBe(p.title);
    expect(view.suggested_prompts).toEqual(SUGGESTED_PROMPTS);
    // The direct messages stay open to typing: the Messages tab is the conversation.
    expect(m.features.app_home).toMatchObject({ messages_tab_enabled: true, messages_tab_read_only_enabled: false });
  });
});

// The /ob command is retired; /ob-status stays, named after the machine, since Slack gives a command name to one app.
describe("the manifest's slash commands", () => {
  it("registers /ob-status alone for the plain app name, with the commands scope", () => {
    const m = renderManifest();
    expect(m.oauth_config.scopes.bot).toContain("commands");
    expect(m.features.slash_commands.map((c) => c.command)).toEqual(["/ob-status"]);
    for (const c of m.features.slash_commands) {
      expect(c.should_escape).toBe(false);
      expect(c.description.length).toBeGreaterThan(0);
    }
  });

  it("names each machine's command after it, so each bot answers its own", () => {
    const command = (appName: string) => renderManifest({ appName }).features.slash_commands.map((c) => c.command);
    expect(command("Ouroboros magicbox")).toEqual(["/ob-status-magicbox"]);
    expect(command("Ouroboros alienware")).toEqual(["/ob-status-alienware"]);
    expect(command("My Work Laptop")).toEqual(["/ob-status-my-work-laptop"]);
    // Slack's limit on a command's length.
    expect(command("Ouroboros a-very-long-machine-name-01")[0]).toBe("/ob-status-a-very-long-machine-n");
  });
});
