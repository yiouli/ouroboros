import type {
  ChannelRef,
  Messenger,
  PersonRef,
  SessionSettings,
  StatusLine,
  Trigger,
} from "@pixie/command-center-relay";

/** The model aliases the dialog's menu offers (design §11.8). */
const MODELS = ["opus", "sonnet", "haiku"];
/** Runs every tool call with no check; the chat never sets it (design B.17). */
const BYPASS = "bypassPermissions";

/**
 * The settings a status line shows (design §11.6): the runner's for a session no terminal holds,
 * which the chat may change; for one a terminal holds, the model and mode its transcript last
 * recorded, with no effort level, since nothing outside the terminal can read or change those.
 */
export const statusSettings = (
  sessionId: string,
  o: {
    inTerminal: boolean;
    settings: SessionSettings;
    transcript: () => { model: string | null; permissionMode: string | null };
  },
): NonNullable<StatusLine["settings"]> => {
  if (!o.inTerminal) return { ...o.settings, editable: true, sessionId };
  const { model, permissionMode } = o.transcript();
  return { model, effort: null, permissionMode, editable: false, sessionId };
};

/**
 * The Settings button and dialog of a thread's status line (design §11.8): an owner sees and
 * changes a session's model, effort level and permission mode, never bypassing permissions.
 */
export class SettingsDialog {
  private readonly messenger: Messenger;
  private readonly owners: readonly string[];
  private readonly settingsOf: (sessionId: string) => SessionSettings;
  private readonly inTerminal: (sessionId: string) => boolean;
  private readonly setSettings: (sessionId: string, change: Partial<SessionSettings>) => void;

  constructor(deps: {
    messenger: Messenger;
    owners: readonly string[];
    settingsOf: (sessionId: string) => SessionSettings;
    inTerminal: (sessionId: string) => boolean;
    setSettings: (sessionId: string, change: Partial<SessionSettings>) => void;
  }) {
    this.messenger = deps.messenger;
    this.owners = deps.owners;
    this.settingsOf = deps.settingsOf;
    this.inTerminal = deps.inTerminal;
    this.setSettings = deps.setSettings;
  }

  async clicked(e: {
    person: PersonRef;
    channel: ChannelRef;
    sessionId: string;
    trigger: Trigger;
  }): Promise<void> {
    if (!this.owners.includes(e.person.id)) {
      await this.messenger.tellOnly(
        e.person,
        e.channel,
        "Only owners can change a session's settings.",
      );
      return;
    }
    if (this.inTerminal(e.sessionId)) {
      await this.messenger.tellOnly(
        e.person,
        e.channel,
        "This session is open in a terminal; change its settings there.",
      );
      return;
    }
    await this.messenger.openSettings(e.trigger, {
      sessionId: e.sessionId,
      current: this.settingsOf(e.sessionId),
      models: MODELS,
    });
  }

  /** An owner's save: only the fields that differ, and never a switch into bypassing permissions. */
  saved(e: { person: PersonRef; sessionId: string; settings: SessionSettings }): void {
    if (!this.owners.includes(e.person.id)) return;
    const current = this.settingsOf(e.sessionId);
    const { model, effort, permissionMode } = e.settings;
    const refused = permissionMode === BYPASS && current.permissionMode !== BYPASS;
    if (refused) return;
    const change: Partial<SessionSettings> = {
      ...(model === current.model ? {} : { model }),
      ...(effort === current.effort ? {} : { effort }),
      ...(permissionMode === current.permissionMode ? {} : { permissionMode }),
    };
    if (Object.keys(change).length > 0) this.setSettings(e.sessionId, change);
  }
}
