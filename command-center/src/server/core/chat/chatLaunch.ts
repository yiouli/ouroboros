import {
  defaultStateDir,
  loadEnvFile,
  loadSettings,
  resolveSecret,
  SLACK_TOKEN_VARS,
  statePaths,
} from "@pixie/command-center-relay";

/** What the chat side starts from: the settings, the state folder and both Slack tokens, read at startup. */
export type ChatLaunch = {
  stateDir: string;
  /** The machine's name in Slack and the people who own it, from the settings. */
  machine: string;
  owners: string[];
  tokens: { app: string; bot: string };
  /** The workspace and the app's name, which the app settings it pushes are made from. */
  slack: { teamId: string; appName: string };
};

/**
 * Loads the settings, the state folder's env file and both tokens, then deletes every token name
 * from `process.env`, before the server starts anything that could inherit them. The names are gone
 * even when reading fails.
 */
export const loadChatLaunch = (configPath?: string): ChatLaunch => {
  try {
    const { config } = loadSettings(configPath);
    const stateDir = defaultStateDir();
    loadEnvFile(statePaths(stateDir).envFile);
    return {
      stateDir,
      machine: config.machine,
      owners: config.owners,
      tokens: {
        app: resolveSecret(config.slack.app_token),
        bot: resolveSecret(config.slack.bot_token),
      },
      slack: { teamId: config.slack.team_id, appName: config.slack.app_name },
    };
  } finally {
    // oxlint-disable-next-line node/no-process-env -- tokens leave the environment at this boundary
    for (const name of SLACK_TOKEN_VARS) delete process.env[name];
  }
};
