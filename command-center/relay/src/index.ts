/**
 * @pixie/command-center-relay: the command center's settings, its setup commands and launcher, and
 * its chat side behind the Messenger interface, with Slack and Discord as its messengers (docs/discord-chat/design.md).
 */
export {
  resolveSecret,
  loadEnvFile,
  parseSettings,
  loadSettings,
  migrateSettings,
  defaultConfigPath,
  defaultStateDir,
  statePaths,
  watchConfig,
  writeProject,
  removeProject,
  PERMISSION_MODES,
  type PermissionMode,
  type Settings,
  type ProjectEntry,
  type ParsedSettings,
} from "./config.js";
export { resolveClaude, CHAT_TOKEN_VARS, CHAT_VAR_PREFIXES, type ClaudeCommand } from "./claude.js";
export type { Logger } from "./log.js";
export { LIVE, MessengerError } from "./messenger.js";
export type {
  Answerer,
  ChatLogin,
  Messenger,
  MessengerHandlers,
  ChannelRef,
  PersonRef,
  MessageRef,
  ThreadRef,
  ConversationRef,
  CatchUpMessage,
  ElsewhereFrom,
  Trigger,
  IncomingMessage,
  SessionStatus,
  StatusLine,
  SessionSettings,
  StatusReply,
  SettingsView,
  ChatMessage,
  DmButton,
  RequestAnswer,
  Question,
  TakeOverOutcome,
  TakeOverWhere,
  WorkState,
  WorkCard,
  ActivityView,
  ActionView,
  CardAction,
  DiveTarget,
  BlockerItem,
  Overview,
  OverviewRow,
} from "./messenger.js";
export { escapeMarkdown } from "./chat/markdown.js";
export { chatConnectionOf, createMessenger, type ChatConnection, type MessengerOptions } from "./chat/start.js";
export { setupProject, slug, type ProjectRequest, type ProjectAnswer } from "./setup/project.js";
export { addRunnerPid, removeRunnerPid, killRunnerPids } from "./launch/runnerPids.js";
