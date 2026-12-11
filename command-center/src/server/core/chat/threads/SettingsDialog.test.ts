import { FakeMessenger } from "@pixie/command-center-relay/testing";
import { describe, expect, it, vi } from "vitest";
import { SettingsDialog, statusSettings } from "./SettingsDialog.ts";
import { OWNER } from "./testWorld.ts";

const S1 = "11111111-1111-4111-8111-111111111111";
const CHANNEL = { id: `D${OWNER.id}` };
const TRIGGER = { id: "T1" };

const setup = (o: { inTerminal?: boolean; mode?: string } = {}) => {
  const messenger = new FakeMessenger();
  const current = { model: "sonnet", effort: null, permissionMode: o.mode ?? "default" };
  const setSettings = vi.fn();
  const dialog = new SettingsDialog({
    messenger,
    owners: [OWNER.id],
    settingsOf: () => current,
    inTerminal: () => o.inTerminal === true,
    setSettings,
  });
  return { messenger, dialog, setSettings };
};

describe("statusSettings", () => {
  it("shows the runner's settings, editable, for a session no terminal holds", () => {
    expect(
      statusSettings(S1, {
        inTerminal: false,
        settings: { model: "opus", effort: "high", permissionMode: "auto" },
        transcript: () => ({ model: "claude-sonnet-5-5", permissionMode: "plan" }),
      }),
    ).toEqual({
      model: "opus",
      effort: "high",
      permissionMode: "auto",
      editable: true,
      sessionId: S1,
    });
  });

  it("shows a terminal session's transcript model and mode, with no effort, not editable", () => {
    expect(
      statusSettings(S1, {
        inTerminal: true,
        settings: { model: "opus", effort: "high", permissionMode: "auto" },
        transcript: () => ({ model: "claude-sonnet-5-5", permissionMode: "plan" }),
      }),
    ).toEqual({
      model: "claude-sonnet-5-5",
      effort: null,
      permissionMode: "plan",
      editable: false,
      sessionId: S1,
    });
  });
});

describe("SettingsDialog", () => {
  it("opens the dialog for an owner with the session's settings and the model aliases", async () => {
    const { dialog, messenger } = setup();
    await dialog.clicked({ person: OWNER, channel: CHANNEL, sessionId: S1, trigger: TRIGGER });
    expect(messenger.calls.find((c) => c.method === "openSettings")?.args).toEqual([
      TRIGGER,
      {
        sessionId: S1,
        current: { model: "sonnet", effort: null, permissionMode: "default" },
        models: ["opus", "sonnet", "haiku"],
      },
    ]);
  });

  it("tells a non-owner, and anyone clicking for a session a terminal holds, instead of opening it", async () => {
    const { dialog, messenger } = setup();
    await dialog.clicked({
      person: { id: "U0OTHER" },
      channel: CHANNEL,
      sessionId: S1,
      trigger: TRIGGER,
    });
    const held = setup({ inTerminal: true });
    await held.dialog.clicked({ person: OWNER, channel: CHANNEL, sessionId: S1, trigger: TRIGGER });
    for (const m of [messenger, held.messenger]) {
      expect(m.calls.some((c) => c.method === "openSettings")).toBe(false);
      expect(m.calls.some((c) => c.method === "tellOnly")).toBe(true);
    }
  });

  it("saves only the fields that changed", () => {
    const { dialog, setSettings } = setup();
    dialog.saved({
      person: OWNER,
      sessionId: S1,
      settings: { model: "sonnet", effort: "low", permissionMode: "auto" },
    });
    expect(setSettings).toHaveBeenCalledWith(S1, { effort: "low", permissionMode: "auto" });
  });

  it("refuses a save that bypasses permissions, unless the session already does, and any save from a non-owner", () => {
    const { dialog, setSettings } = setup();
    dialog.saved({
      person: OWNER,
      sessionId: S1,
      settings: { model: "sonnet", effort: null, permissionMode: "bypassPermissions" },
    });
    dialog.saved({
      person: { id: "U0OTHER" },
      sessionId: S1,
      settings: { model: "opus", effort: null, permissionMode: "default" },
    });
    expect(setSettings).not.toHaveBeenCalled();
    const bypassing = setup({ mode: "bypassPermissions" });
    bypassing.dialog.saved({
      person: OWNER,
      sessionId: S1,
      settings: { model: "opus", effort: null, permissionMode: "bypassPermissions" },
    });
    expect(bypassing.setSettings).toHaveBeenCalledWith(S1, { model: "opus" });
  });
});
