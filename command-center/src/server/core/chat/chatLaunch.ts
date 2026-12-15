import {
  CHAT_TOKEN_VARS,
  type ChatConnection,
  chatConnectionOf,
  defaultStateDir,
  loadEnvFile,
  loadSettings,
  statePaths,
} from "@pixie/command-center-relay";

/** What the chat side starts from: the settings, the state folder and the chat tool's connection, read at startup. */
export type ChatLaunch = {
  stateDir: string;
  /** The machine's name in the chat and the people who own it, from the settings. */
  machine: string;
  owners: string[];
  chat: ChatConnection;
};

/**
 * Loads the settings, the state folder's env file and the chat tool's tokens, then deletes every
 * token name from `process.env`, before the server starts anything that could inherit them. The
 * names are gone even when reading fails.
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
      chat: chatConnectionOf(config),
    };
  } finally {
    // oxlint-disable-next-line node/no-process-env -- tokens leave the environment at this boundary
    for (const name of CHAT_TOKEN_VARS) delete process.env[name];
  }
};
