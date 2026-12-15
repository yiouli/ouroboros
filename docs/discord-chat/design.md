# Discord for the command center (GH-91)

The command center talks to its owner through a chat app. Today that is Slack only. This design adds
Discord with the same features (DC-R1), and makes the rest of the command center work through one
shared messaging interface, with Slack and Discord as the only tool-specific code behind it (DC-R4).

## What the owner gets in Discord

Slack today has three places, and Discord gets each:

| In Slack | In Discord |
| --- | --- |
| The bot's direct messages with the owner: the supervisor's messages, each build's status message, and replies in threads under them | A private text channel in the owner's server, named after the machine (such as `#cc-laptop`), that only the owner and the bot can see. Each Slack thread is a Discord thread on the message it hangs under |
| A session's live conversation (Dive in), a pop-up the owner types into, which ends when closed or after 30 idle minutes | A private thread in that channel, holding the session's recent messages and its status line, that the owner types into. It is deleted when the dive ends, so it leaves nothing behind, as the pop-up does |
| Pop-ups for `/ob-status`, a session's Settings, a build's Details and one action of a build | A reply only the clicking person sees (an ephemeral message), with the same content, menus and buttons |

**Why a private channel and not Discord's direct messages.** Discord's direct messages have no threads,
and the command center hangs every reply under the message it answers: a build's blockers under its status
message, the supervisor's answer under the owner's question. A channel only the owner and the bot see keeps
that, and reads the same as Slack's direct messages. A direct message the owner sends the bot gets one reply
that points to the channel.

**Why a private thread for Dive in, not a message only the owner sees.** The confirmation's default 2 put
Settings, Details and the live conversation in messages only the owner sees. Discord lets a bot edit such a
message for 15 minutes only, and the owner can't type into it, while a dive lasts up to 30 idle minutes and
takes the owner's messages. A private thread does both and is still seen by the owner alone. Settings,
Details, the action view and the overview stay messages only the owner sees.

Everything else maps one to one: buttons are Discord buttons, Slack's checkboxes and menus are Discord
select menus, reactions are reactions (✅ received, ❌ not delivered), and `/ob-status` is a slash command the
bot registers in the server. A question's typed answer (an action's reply box) opens a Discord pop-up with
one text field, which is the one pop-up Discord allows.

## The shared interface

`Messenger` in `command-center/relay/src/messenger.ts` is already the boundary the core calls. It still
carries Slack in five places, which move behind it:

1. **Message text is Markdown.** The `mrkdwn` message kind becomes `markdown`: the supervisor and its writer
   prompt write ordinary Markdown (`**bold**`, `[text](url)`), and each messenger renders it (Slack converts
   to mrkdwn with the existing `markdownToMrkdwn`; Discord posts Markdown as written). `escapeMrkdwn`
   leaves the core: names are escaped as Markdown by one shared helper. A mention of the owner is a field of
   the message (`mention: PersonRef`), not `<@U…>` text.
2. **Message ids are opaque.** Core code never compares or parses ids. `compareTs` and the "since a Slack ts"
   arguments go: `dmHistory(since)` takes a time in milliseconds, the send time of the last message the core
   handled, and the messenger returns the owner's messages after it in order. Times come from
   `IncomingMessage.sentAt`, which the supervisor's `handled` table now keeps in a `sent_at` column; a database
   from an earlier release fills it from its Slack ids, which are times. The stored `ts` and `thread_ts` columns
   keep their names, but hold an opaque id. `compareTs` and `tsOf` move into the Slack messenger.
3. **The live view is the messenger's.** `LIVE` stays the marker the core uses for a live conversation, and
   each messenger decides what it is (Slack: a pop-up; Discord: a private thread).
4. **The clean-up of earlier releases stays in the core, renamed.** `LegacySlack` becomes `LegacyChat`: it clears
   the session channels and pins that rows of the chat database name, through the interface's `unpin` and
   `archiveChannel`. Moving it into the Slack messenger would have moved those rows' table with it, for a one-time
   job. A Discord command center has no such rows, so the clean-up does nothing there.
5. **Setup and launch are per tool.** The settings name one chat app: a `slack:` block or a `discord:` block.
   `chatLaunch` reads either, and one function, `createMessenger` in `relay/src/chat/start.ts`, is the only
   place that picks the implementation. Slack's launch through the Slack CLI stays as it is; Discord's launcher starts the command
   center directly with the bot token.

Two smaller leaks go too. `setThreadStatus` stays in the interface as "show that the bot is working in this
thread", which Slack shows as its thread status and Discord as typing. The chat tokens every session's
environment loses (`SLACK_TOKEN_VARS`) become one list of all chat tokens, Discord's included.

Code shared by both messengers (splitting long text, status-line words, the overview, Details and action
contents as data) lives once in `command-center/relay/src/chat/`, and each messenger only turns that into its
tool's layout. That keeps DC-R4's "no duplicated logic" true where the two would otherwise copy each other.

## Discord's side

- **Library.** `discord.js` handles the connection (Discord's gateway), reconnects and rate limits. It is a
  dependency of the relay package only.
- **Settings.** `discord: { bot_token, guild_id, channel_name? }` beside the existing `owners` (Discord user
  ids) and `machine`. The token is kept as `env:DISCORD_BOT_TOKEN` in the state folder's env file, as Slack's
  tokens are, and removed from the server's environment at start.
- **Intents.** Guilds, guild messages, message content and direct messages. The bot needs the Message Content
  and Server Members switches the owner turns on when making the bot.
- **The owner's channel.** At start the messenger finds the channel by name in the server, or makes it, with
  permissions so only the owner and the bot see it. Its id is what `ownerDm()` returns.
- **Threads.** A Discord thread started from a message has that message's id, so a `ThreadRef` keeps Slack's
  shape: `{ channel, root }`, where posting in it posts to the thread whose id is `root`.
- **Limits.** 2000 characters a message (split as Slack's 3000 are), 5 rows of 5 buttons, 25 options a menu.
  The status message's actions beyond what fits go into its Details.

## Setup

- `command-center setup tokens --discord` reads the bot's token from standard input, checks it with Discord and
  keeps it in the 0600 env file, as `setup tokens` does Slack's. It never prints the token.
- `command-center setup init --discord --owner <user id> --guild <server id> [--channel <name>]` writes the
  settings once the bot is in the server; the channel is `cc-<machine>` by default. A Discord machine has no
  Slack app, so the service runs `hook start` directly. `setup verify` waits until the bot is connected.
- `doctor` names a token Discord refuses and a bot missing from the server. It does not read the two bot
  switches: without them Discord refuses the connection, and `doctor` shows Discord as not answering.
- `/ob:hello` offers Slack and Discord in its project-wide menu. With Discord it gives the owner the developer
  portal steps, `setup tokens --discord` to run in their own terminal (the token never passes through chat),
  and the link's scopes and permissions. The owner turns on Developer Mode and replies with their user id and
  the server id, and `/ob:hello` runs `setup init --discord` with them.

## Testing

- Unit tests per messenger against a fake of its tool's API, the same way `SlackMessenger` is tested; the
  core's tests use `FakeMessenger` and need no change beyond the renamed message kind.
- The writer prompt's eval checks it writes Markdown, not Slack markup.
- The test copy in the repo's environment gets a Discord mode (`env/cc-discord on`) beside `env/cc-slack`, using
  the project secrets `DISCORD_BOT_TOKEN`, `DISCORD_TEST_GUILD_ID` and `DISCORD_TEST_USER_ID`, and
  `run-command-center`'s driver gets the Discord steps, driven in the test browser as the Discord test user.
  The test bot is one standing bot, so runs take it in turns (`pixie-env lock discord-test-bot`).

## Decisions

- One chat app per command center, picked at setup (confirmation default 1).
- The owner's conversation is a private channel in the server, not Discord's direct messages (threads).
- Dive in is a private thread; Settings, Details, the action view and the overview are messages only the owner
  sees (confirmation default 2, adapted for the live view).
- The owner makes the bot in the developer portal and pastes its token (confirmation default 3).
- A Slack command center's settings and behavior are unchanged (confirmation default 5).
