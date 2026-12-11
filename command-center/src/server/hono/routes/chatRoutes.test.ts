import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { describe, expect, it, vi } from "vitest";
import { ChatBridge, type ChatStatus } from "../../core/chat/ChatBridge.ts";
import { type Activity, SessionRunner } from "../../core/runner/SessionRunner.ts";
import { SessionRunnerService } from "../../core/runner/SessionRunnerService.ts";
import { InitializeService } from "../initialize.ts";
import { chatRoutes } from "./chatRoutes.ts";

const noStamp = () => mkdtempSync(join(tmpdir(), "chat-routes-"));

const quiet: Activity = { open_turns: 0, last_turn_ended_at: null };

/** A runner that starts nothing, answering `activity` with the case's own. */
const runnerWith = (activity: Activity) => {
  const runner = new SessionRunner({
    claudeCommand: "claude",
    pluginDir: "/plugin",
    apiUrl: () => "http://127.0.0.1:3400",
    maxRunning: 4,
    idleEndHours: 4,
    env: {},
    spawn: () => {
      throw new Error("no session starts here");
    },
    listAgents: () => Promise.resolve([]),
    folderExists: () => true,
    cwdOf: () => "/work/app",
    modeOf: () => null,
  });
  vi.spyOn(runner, "activity").mockReturnValue(activity);
  return runner;
};

const routes = (status: ChatStatus, buildDir = noStamp(), activity: Activity = quiet) =>
  Effect.runPromise(
    chatRoutes({ buildDir }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(ChatBridge, {
            start: () => Effect.void,
            stop: () => Effect.void,
            settingsChanged: () => Effect.void,
            adminStateDir: () => null,
            agentTools: () => null,
            projectOverview: () => null,
            status: () => status,
          }),
          Layer.mock(InitializeService, {}),
          SessionRunnerService.layerOf(runnerWith(activity)),
        ),
      ),
    ),
  );

describe("GET /api/chat/status", () => {
  it("says the bot's id and handle once the chat side is connected to Slack", async () => {
    const app = await routes({ connected: true, botUserId: "UBOT", botHandle: "pixie" });
    const res = await app.request("/status");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      connected: true,
      bot_user_id: "UBOT",
      bot_handle: "pixie",
      build: null,
      activity: quiet,
    });
  });

  it("says not connected while Slack is unreachable or the chat side isn't running", async () => {
    const app = await routes({ connected: false });
    expect(await (await app.request("/status")).json()).toEqual({
      connected: false,
      build: null,
      activity: quiet,
    });
  });

  it("says which build the service loaded, from the stamp beside its bundle", async () => {
    const dir = noStamp();
    writeFileSync(
      join(dir, "build-info.json"),
      JSON.stringify({ commit: "abc123", dirty: false, built_at: "2026-10-31T00:00:00Z" }),
    );
    const app = await routes({ connected: false }, dir);
    expect(await (await app.request("/status")).json()).toEqual({
      connected: false,
      build: { commit: "abc123", built_at: "2026-10-31T00:00:00Z" },
      activity: quiet,
    });
  });

  it("says how many turns the session runner has open and when the last one ended (GH-462)", async () => {
    const busy: Activity = { open_turns: 2, last_turn_ended_at: "2026-11-02T09:00:00.000Z" };
    const off = await routes({ connected: false }, noStamp(), busy);
    expect(await (await off.request("/status")).json()).toMatchObject({ activity: busy });
    const on = await routes({ connected: true, botUserId: "UBOT" }, noStamp(), busy);
    expect(await (await on.request("/status")).json()).toMatchObject({ activity: busy });
  });
});
