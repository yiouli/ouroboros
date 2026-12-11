Command center: one private Slack channel per session, mirrored catch-up, two-way archive and rename

The command center shows each Claude Code session in Slack as a thread in the bot's direct messages. The owner wants each session to be its own place in Slack, so working with sessions feels natural.

## What should change

1. **One channel per session.** Each session maps to a private channel with just the owner and the bot, named `ob-<username>-<slugified session name>`, instead of a thread in the bot's direct messages.
2. **Catch-up mirrors the conversation.** A session's channel is caught up with the agent's responses and the owner's input (echoed), instead of a generated summary.
   - On startup, only the sessions shown on the dashboard are caught up.
   - Sessions under "More" are caught up when the owner starts chatting in them.
   - Archived sessions are never synced.
3. **Archive works both ways.** Archiving the Slack channel archives the session, and archiving the session archives its channel.
4. **Rename renames the channel.** Renaming a session from Slack renames its channel to `ob-<username>-<slugified session name>`. When that name is taken, a `-<number>` suffix is added. When the owner renames the channel by hand, nothing else changes, and the next rename from Slack overwrites it.

Design: docs/command-center/design.md (revision to come in this build).

