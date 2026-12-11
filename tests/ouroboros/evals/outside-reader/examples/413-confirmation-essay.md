## A private Slack channel for each session: how I read your request

Request GH-413 · received 2 Nov 2026, 02:19 UTC · current system: main at bb265b87

Before I design anything, here is how I read your request. I'm going ahead on this reading and won't wait for an answer. Please look first at **Questions about your request**. It has seven places where your request didn't say what you want: how much a catch-up shows, whether thread replies reach the session, what leaving or deleting a channel does, where New session leads, what happens to an archived session that comes back, whose name goes in the channel name, and whether a terminal rename renames the channel.

If a reading is wrong, tell me. A correction now changes nothing built.

## What you have today

Each project's Slack channel holds one dashboard message per machine, listing up to 10 recent sessions with Chat, Rename and Archive buttons, and New session and Browse sessions at the bottom.
- **Chat** opens a thread in the bot's direct messages with you, titled like `[yol-desktop][pixie-swe] Fix login bug`. Every session has one, so the direct messages hold one thread per session.
- **The first time you open a thread**, it gets a summary of the session so far, written by a short `claude -p` call on a small model. After that, replies post live, and a burst of more than 20 messages becomes another summary.
- **New session** opens a ready thread in the direct messages. Your first message there starts a session.
- **Archive** deletes the first message of each of the session's threads.
- **Rename** runs Claude Code's `/rename` in the session. The thread's title follows the next time it opens.

## The problem and who it's for

You can't find a session's conversation by name: it is one thread among many in the bot's direct messages. And when you open one late, you read a summary someone else wrote, not what the session and you actually said. You want each session to be its own place in Slack that reads like the session itself.

It is for you as the machine's one owner, the only person who acts on its sessions from Slack, usually away from the machine. Other members of a project channel still see only the dashboard.

## Goals
- Each session you work with is a private channel of its own, named after the session, found in your sidebar and in Slack's search.
- The channel shows the session's real conversation, never a summary.
- Only the sessions you work with are kept up to date, so Slack doesn't fill with posts for sessions you don't look at.
- A session and its channel stay in step: archive and rename from either side.
- Everything that works in a thread today still works in a channel: replies, your messages reaching the session wherever it runs, approvals, the status line and Settings.

## Your request, as I read it

| You asked | My reading | How you'll see it done |
|---|---|---|
| Each session maps to a private, named 1:1 channel instead of a direct-message thread | A private channel with only you and the bot in it. It exists before the session's dashboard row appears, so Chat is still one click. It does everything a thread does today | A session started in a terminal shows on the dashboard, and a private channel for it is in your sidebar with only you and the bot. Chat on its row opens that channel |
| Agent replies and your typed messages are caught up in the channel, instead of summaries | The channel shows the session's own messages: each reply as a bot message, each message typed in a terminal or the web app as a quoted line. No summaries anywhere | A channel that was behind shows the session's latest messages, never a summary. A reply posts within 10 seconds of the session writing it, as in threads today |
| At start, only the sessions on the dashboard are caught up | When the command center starts, only the channels of the sessions the dashboards show are caught up and kept live | After a restart with 12 session channels, 3 of them on the dashboard, a reply typed in each session's terminal appears in those 3 channels only |
| The sessions in "more" are caught up when you start chatting there | "More" means the sessions not on the dashboard, which you reach from Browse sessions. "Start chatting" means clicking Chat on one or writing in its channel. Either one catches the channel up and keeps it live | A message in one of the other 9 channels gets the replies it missed, then its own reply, in that order |
| Archived sessions are excluded from sync | An archived session's channel posts nothing | A reply typed in an archived session's terminal doesn't appear in its channel |
| Archiving the Slack channel archives the session | When you archive a session's channel in Slack, the session is archived by you, as if you'd clicked Archive | Within 10 seconds the session leaves the dashboard and shows under Archived in Browse sessions and the web app |
| Archiving a session archives the channel | Archive from the dashboard, Browse sessions or the web app archives the channel, also when the command center was down at the time | Within 10 seconds the channel shows as archived in Slack, or within 10 seconds of the command center reconnecting |
| A rename from Slack renames the channel to `ob-<username>-<slugified session name>`, with `-<number>` when the name is taken | The number goes on the channel name only, since Slack's channel names are unique and session names aren't. A name taken by an archived channel counts as taken | Renaming a session to "Fix login" names its channel `ob-yol-fix-login`; a second session renamed "Fix login" gets `ob-yol-fix-login-2` (example names) |
| Renaming the channel by hand has no other effect, and the next rename from Slack overwrites it | As you wrote it | A channel renamed by hand to `my-notes` changes nothing else, and the next Rename names it again |

## Questions about your request

The first four are the readings I'm least sure of. The green row is the one I'm going ahead with.

### 1. When a channel catches up, how much of the session should it show?

This happens the first time a session's channel is filled, and whenever it's behind, for example after the machine was offline. Slack lets a bot post about one message a second in a channel (my estimate from Slack's limits), so a 600-message session posted one by one would take about ten minutes.

| Reading | What it means for you |
|---|---|
| The last 50 messages, each as its own post, after a line saying how many older ones are left out going ahead | The latest exchanges, which is what you need to carry on, filled in about a minute. The start of a long piece of work can be cut off |
| Everything | Nothing lost, but minutes of posting per long session, and the channel opens on its oldest messages |
| The last 20 | Fills in about 20 seconds, but more likely to cut off the start of the current work |

A channel after a catch-up, with the reading I'm going ahead with (example content):

```
🔒 ob-yol-fix-login-bug
  Pixie yol-desktop   212 older messages not shown
  Pixie yol-desktop   > you, in the terminal: why does the login test fail on CI?
  Pixie yol-desktop   The test reads the clock before the fixture sets it…
  … 48 more posts, about a second apart …
```

### 2. Should a reply in a thread inside a session's channel reach the session?

Your request covers messages in the channel. Slack also lets you reply in a thread under any message there.

| Reading | What it means for you |
|---|---|
| It reaches the session like any message going ahead | Nothing you type is ignored. But the session's answer posts at the channel's top level, so your question sits in a thread and its answer outside it |
| It doesn't reach the session; it gets an ✗ and a reply saying to write in the channel itself | The conversation reads in one line, as in a terminal. One more rule to know, said each time you break it |

### 3. What should leaving or deleting a session's channel do?

Your request names archiving the channel. Leaving it and deleting it are the other ways to make it go away.

| Reading | What it means for you |
|---|---|
| Nothing; only archiving the channel archives the session going ahead | Exactly what you asked. But a channel you left stays on the dashboard as an active session, and a deleted channel leaves its session pointing at nothing |
| Leaving or deleting counts as archiving | Every way of getting rid of the channel puts the session away |

### 4. Should New session still be one click, if that means an empty channel always waiting in your sidebar?

Your request doesn't mention New session. Today it opens a ready thread in the direct messages. A Slack button can only lead somewhere that already exists, so a one-click New session needs a channel made in advance.

| Reading | What it means for you |
|---|---|
| Yes: each project keeps one empty ready channel, such as `ob-yol-new-pixie-swe`. Your first message there starts the session and the channel takes its name going ahead | One click, as today. Every project has one empty channel in your sidebar at all times, before any session exists |
| No: the channel is made when you click | No empty channels. You wait a moment, then click a link the bot posts |

### 5 to 7. Three more, where I'm surer

| Question | Going ahead with | Other reading |
|---|---|---|
| An archived session comes back, by Restore or by new activity. Slack doesn't let a bot unarchive a channel. Where does it continue? | In a new channel, which takes the next number, such as `-2`, since the archived one keeps its name | You unarchive the old channel by hand, and the session is unreachable from Slack until you do |
| Whose name goes in `ob-<username>-…`? | Your Slack handle | The login name on the machine, or the machine's name (`ob-yol-desktop-fix-login`) |
| A session renamed with `/rename` in its terminal: should its channel follow? | No. Your request says a rename from Slack, and a channel you're reading shouldn't change name because of a terminal you aren't looking at | Every rename renames the channel |

Also taken as given, tell me if not: your old direct-message threads stay readable, and a message typed in one points you to the session's new channel.

## Out of scope
- The web app, the dashboard's layout and buttons, and who can chat (only you).
- More than one owner per machine.
- Deleting sessions. Archiving puts a session away and keeps its transcript.
- Renaming a session from the web app, or renaming one that a terminal holds.

## What I need from you

Nothing to unblock me. If a reading above is wrong, reply with the correction and I'll change course. Next I plan the work and design it on this reading.

---

*The message ends here.*

