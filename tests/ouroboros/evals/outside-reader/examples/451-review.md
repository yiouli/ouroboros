## New session opens a dialog: review of the redesign

PR #455 · request GH-451 · compared with the design on main at `9bb034ae`

### Background

Each project's Slack channel holds a dashboard message from the command center, listing that project's recent sessions. Every session gets its own private channel, where its replies appear and you talk to it.

**Today**, the dashboard's **New session** button links to a spare channel the command center keeps empty for each project, named like `ob-yol-new-pixie-swe`, which says "Your first message starts a session". Your first message there starts the session, and the command center immediately makes the next spare channel. So every project always has an empty channel in your sidebar before any session exists.

**GH-451 asked** that New session open a dialog asking for the opening message. Sending it should create the session's channel and start the session with that message, then show a second screen whose **Go to conversation** button opens the channel. No spare channels should be made any more, the existing ones should be cleaned up, and a failed start should say so in the dialog instead of leaving a dead channel.

- Everything GH-451 asked for is designed.
- **One difference:** after you press Start, the dialog shows a "Starting" screen before Go to conversation appears. Slack forces this.
- **One decision for you:** whether closing the dialog after Start cancels the session.

### What you'll see

The screen text is from the design. The message, the session and the machine name are examples.

| Before | 1. Dashboard in #pixie-swe | 2. #ob-yol-new-pixie-swe | 3. #ob-yol-new-pixie-swe |
|---|---|---|---|
| Screen | **New session** (a link) | "Your first message starts a session in ~/repo/pixie-swe." | you: fix the flaky login test. The session starts here, and a new spare channel is made |

| After | 1. Dialog | 2. Dialog: not in your request | 3. Dialog | 4. #ob-yol-fix-the-flaky-login-test |
|---|---|---|---|---|
| Screen | pixie-swe · yol-desktop. Opening message: [fix the flaky login test]. **Start** | "Starting a session in pixie-swe… This waits while the machine runs as many sessions as its settings allow." **Close** | "The session started in pixie-swe." **Go to conversation** | Command center: Opening message, then the quoted text. Claude: reply… Renamed when the session gets its name |

If the start fails: "The session didn't start: &lt;reason&gt;. Your message: …", and the channel is archived.

### Different from your request

**A "Starting" screen comes before Go to conversation.** You asked for the dialog to go straight to a screen with Go to conversation. Slack closes a dialog if the answer to Start takes more than 3 seconds. Making the channel takes three Slack calls, and starting Claude Code took 2.5 seconds on this machine, so the button can't be ready in time. The dialog switches to "Starting" at once and adds the button when the session has started.

What you'll notice: usually a second or two of "Starting". When the machine already runs as many sessions as its settings allow, the dialog stays on "Starting" until one finishes. The channel exists by then, but only your sidebar leads to it.

Two other designs were dropped:

- Make the channel before answering Start, and start the session after. The button would show a moment sooner, but one slow Slack call would close the dialog with an error while the channel got made anyway.
- Post the link as a message in the project channel. That works however long the start takes, but everyone in the project channel would see a post caused by one person's click.

### Your decision

**If you close the dialog while it says "Starting", should the session still start?**

After you press Start, the dialog shows "Starting" with a Close button. By then your channel is being made and Claude Code is starting with your message.

- **Keep starting (as designed, recommended).** Close only dismisses the dialog. The session starts, appears on the dashboard, and its channel is in your sidebar. Good when you close it to get on with something else. A message sent by mistake is undone with Archive on the dashboard.
- **Cancel.** Close calls off the start and archives the channel. Good when you sent the wrong message. But if Claude Code has already started, cancelling means stopping a session mid-turn, and a dismissed dialog would sometimes throw away work you meant to keep.

My reason for recommending "Keep starting": closing a dialog doesn't clearly mean "cancel", and a mistaken start is undone with Archive, while a mistaken cancel loses the session.

### How the system changes

These are the parts of the command center involved in New session. The labels on the connections are the interface calls between parts.

Before:

```mermaid
flowchart TD
  pub["Dashboard publisher"]
  opener["Channel opener"]
  namer["Channel namer"]
  msg["Slack messenger"]
  router["Delivery router"]
  runner["Session runner"]
  pub -->|"1 readyNewSession: link of the spare channel"| opener
  opener -->|"2 create spare channel"| namer
  msg -->|"3 your first message there"| router
  router -->|"4 opener.message"| opener
  opener -->|"5 start session"| runner
  opener -->|"6 make the next spare channel"| namer
```

After:

```mermaid
flowchart TD
  msg["Slack messenger"]
  opener["Channel opener"]
  namer["Channel namer"]
  runner["Session runner"]
  mirror["Mirror"]
  msg -->|"1 onNewSessionClicked"| opener
  opener -->|"2 openNewSession: ask"| msg
  msg -->|"3 onNewSessionSent: text"| opener
  opener -->|"4 create, named after the message"| namer
  opener -->|"5 post the opening message"| msg
  opener -->|"6 skip this echo"| mirror
  opener -->|"7 start session with the message"| runner
  opener -->|"8 updateNewSession: ready or failed"| msg
```

The dashboard publisher and the delivery router drop out of New session entirely. The messenger and the channel opener now hold the whole flow.

| Part | Before | After | Needed for |
|---|---|---|---|
| Slack messenger | New session was a link to the spare channel | New session opens the dialog. The messenger draws its four screens (ask, starting, ready, failed) and answers Slack within 3 seconds | The dialog and its second screen. Slack's limits stay inside the messenger, where every other Slack rule already lives |
| Channel opener | Kept one spare channel per project, and started a session on its first message | On Start: makes the channel, posts your message, starts the session, updates the dialog. On failure: archives the channel and shows the reason | Creating the channel and starting the session from the dialog. No spare channels. Failure shown in the dialog |
| Dashboard publisher | Asked for the spare channel's link on every refresh | No longer asks | No spare channels |
| Delivery router | Checked whether a message was the first one in a spare channel | That check is gone | No spare channels |
| Mirror | Posted everything from the session's transcript | Skips the opening message, since the opener already posted it | Keeps your opening message from appearing twice |
| Channel archive | Never archived a spare channel | Archives spare channels left by the old build, each time the command center connects | Cleaning up the existing spare channels |
| Chat database | A flag marked the spare channel | Same flag, no schema change. It now only marks leftovers to archive | Cleanup, with no migration |
| Messenger interface | Three lines corrected to match code that already existed: the bot handle returned at start, the `Trigger` type on Settings, optional channel-event handlers | | **Not needed for GH-451.** It can move to its own PR |

Interface changes, keyed to the diagram:

```diff
  Slack messenger → Channel opener (events)
  onNewSessionClicked(person, channel, projectId, + trigger)   step 1, now carries Slack's trigger
+ onNewSessionSent(person, channel, projectId, text, at)       step 3, raised when you press Start

  Channel opener → Slack messenger (calls)
+ openNewSession(trigger, view)          step 2, within 3 s of the click
+ updateNewSession(at, view)             step 8, a closed dialog is a "gone" error
+ NewSessionView = ask | starting | ready(link) | failed(reason)
- DashboardView.newSessionLink           before step 1, the spare channel's link

  Inside the command center (channel opener)
+ newSessionSent(...)                    steps 4 to 8
- readyNewSession(project)               before steps 1 and 2
- message(m)                             before step 4
```

### Effects beyond the request

| Where | What you'd notice |
|---|---|
| Existing installs | Each project's spare channel is archived the next time the command center connects to Slack. If one fails, it's retried at the following connect |
| Channel name | Named after the first 80 characters of your message, then renamed when Claude Code names the session. The spare channel was renamed the same way |
| Your opening message | It appears as the command center's post, headed "Opening message", because you typed it in the dialog. It can be at most 3,000 characters, Slack's limit for a dialog text box. The spare channel took longer messages |
| A busy machine | The dialog waits on "Starting". A message typed in the new channel during the wait gets an error reply saying the session hasn't started |
| A failed post | If posting your message into the channel fails, the session still starts, and the failure is only logged. The channel then lacks your opening message |
| Clicks | One more click than before: Start, then Go to conversation. That follows from the dialog you asked for |
| Rollback | An older build makes the spare channels again. Nothing else breaks |
| Unchanged | No new Slack permissions. Chat, Rename, Archive, Browse sessions and session status work as before |

### Your request, checked

| GH-451 asked | Result |
|---|---|
| New session opens a dialog asking for the opening message | Done |
| Sending creates the session's channel and starts the session with that message | Done |
| The dialog then shows a second screen whose Go to conversation button opens the channel | Done, after a "Starting" screen |
| The channel holds the opening message and the session's replies | Done |
| No spare channels are made any more | Done |
| The existing spare channels are cleaned up | Done (archived) |
| A failed start says so in the dialog and leaves no dead channel | Done |

### After you approve

It's built in three steps. First the dialog goes into the Slack messenger, used by nothing yet. Then the command center starts sessions from it and retires the spare channels. Last, the old link is removed from the interface.
