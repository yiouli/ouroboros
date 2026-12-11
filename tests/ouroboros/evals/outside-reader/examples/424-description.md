#### Title: feat(command-center): each session in its own private Slack channel

Until now a session lived in a thread in the bot's direct messages, one among many. With this PR each session on the dashboard gets its own private Slack channel, with only you and the bot, named `ob-<your handle>-<session name>`, so you can find it by name in Slack.

Part of GH-413, built against its design in #417 (§10.2, §11.1, §11.10, §12). PR 5 of 9, stacked on #423; #426 to #430 follow.

#### What changes

##### What you'll see

- Chat on a dashboard row used to open the session's thread. It now opens the session's channel, made before the row is shown so the first click works.
- New session used to open a spare thread. It now opens a spare channel kept empty for each project. Your first message there starts the session and names the channel, and a new spare channel replaces it.
- The session's replies, catch-up, approval requests, status line (the message kept last, showing whether the session is working or waiting, and its model and mode) and cut-off notices (a notice that a turn was cut off by a restart or crash, and that work in progress may be lost) used to go into its thread. They now go into the channel as ordinary messages.
- A message in an old thread used to reach the session. It now gets ✗ and the channel's link.

##### Inside the command center

- Channels are created and renamed one at a time, so a dashboard update and a browser click can't make two channels for one session (`ThreadOpener`).
- The posting parts are unchanged except for where they post: an adapter gives them the channel instead of the thread (`ChannelConversations`).
- Slack's notices, such as "has joined the channel", no longer count as your messages when a channel's history is reread (`SlackMessenger`).
- After a crash, the launcher marks channel status lines disconnected, as it did in threads (`markStopped.ts`).

##### Removed

- The code that opened direct-message threads, and its tests.

#### Decision for your approval

This PR renames a spare channel after your first message before the session starts; the design (§11.1) waits for the session's title. Renaming first frees the spare name for the next spare channel, which otherwise came out as `-2` in the live run. The final name is the same, since a new session's title is its first message cut to 80 characters.

Approving accepts this, and I correct §11.1 in #417 before merging. If you disagree, comment or reject and I switch to the alternative: wait for the title, and free the name with a placeholder rename.

#### How to read it

Review commit by commit:

1. [`2867d4ab`](https://github.com/yiouli/pixie-swe/pull/424/commits/2867d4ab1ccffaa0892459f4142163125f9ca9e9) tests only, which fail without the change.
2. [`5d8a22b3`](https://github.com/yiouli/pixie-swe/pull/424/commits/5d8a22b3f38118752633ef55dfa525d35fb234a8) the change. In `Approvals`, `CatchUp`, `Interruptions`, `Mirror`, `StatusLine` and `DashboardPublisher` it only swaps thread for channel.
3. [`9da8ddc5`](https://github.com/yiouli/pixie-swe/pull/424/commits/9da8ddc5ae1eed4621e5d672add77dd255b90a27) the live run's three fixes.

Read with care:

- [`ThreadOpener.message()`](https://github.com/yiouli/pixie-swe/pull/424/files#diff-976235bbe4719147f3727371c9bdc20611a8e732b9419149809348b153f269efR252): the rename must finish before the session counts as started, or the next spare channel finds the name taken; your message must be recorded before the start, or it is echoed back; a failed start must make the channel spare again.
- [The one-at-a-time queue](https://github.com/yiouli/pixie-swe/pull/424/files#diff-976235bbe4719147f3727371c9bdc20611a8e732b9419149809348b153f269efR83) (`serial`): any create or rename outside it can make a second channel.
- [The bridge's routing](https://github.com/yiouli/pixie-swe/pull/424/files#diff-545cbf68994c7fea3ab96c725c107e626e858dc22431d1c430979b9f66b7b8a8R443): a message caught by the wrong step starts a session or is dropped.

#### Test plan

- `npx vitest --run src/server/core/chat` in `command-center/`: 138 passed.
- `pnpm --filter @pixie/command-center-relay test markStopped launch`: 17 passed.
- Typecheck of both packages and the build pass.
- Live run on your service and Slack, 2026-11-02 (Proof below). It found three bugs, fixed in `9da8ddc5`: your first message was echoed back, the next spare channel got `-2`, and Slack's join notices were read as your messages. Those reached 11 sessions and started 2 that did nothing; their channels are archived.
- **Not tested:** the crash path's Slack update; approvals and cut-off notices in a channel; a direct message with no old threads.

#### Proof

| Claim | Evidence |
|---|---|
| A private channel per dashboard session, caught up | [10 channels on the first update](https://github.com/yiouli/pixie-swe/pull/424#issuecomment-6568701034) |
| Status line below the latest post, with settings | ["Waiting for input · Model default … [Settings]"](https://github.com/yiouli/pixie-swe/pull/424#issuecomment-6568701198) |
| First message starts a session, no echo, channel renamed | [Renamed; reply "second proof ok"](https://github.com/yiouli/pixie-swe/pull/424#issuecomment-6568701349) |
| Next spare channel has no number | [`ob-yiouli-new-pixie-swe` made at 03:57:24](https://github.com/yiouli/pixie-swe/pull/424#issuecomment-6568701510) |
| Old thread answered with the link | [✗ and "…in its own channel now: <link>"](https://github.com/yiouli/pixie-swe/pull/424#issuecomment-6568701705) |
| After a crash, channel status lines are found | [15 of 27 status lines in channels](https://github.com/yiouli/pixie-swe/pull/424#issuecomment-6568725017); the update isn't shown |

#### Risks and limitations

##### Risks

- Before this PR you talked to sessions in threads in your direct messages with the bot. After it, that talking moves to channels, and the bot answers whatever you still send in direct messages: a reply in an old thread gets ✗ and the session's channel link, and a new message gets "Talk to a session in its channel. Open one with Chat on a dashboard." That answer is how you find where conversations went. It goes wrong when the command center has no old thread records: it recognizes your direct messages only by them. On an install that never had threads, which is anyone setting up after this release, a message to the bot gets no answer at all. You'd meet it the first time you message the bot directly on a new machine. Existing installs keep the answer: the stack, #430 included, keeps the old records. Untested. I'm fixing it in this PR before approval, by passing Slack's own channel type through to this check.
- Before this PR, a new session's opening message stayed inside your direct messages with the bot. After it, its first 80 characters name the session's private channel. Private channels are hidden from other members, but their names can reach more people than their messages: workspace admins on some Slack plans see private channel names, and exports can include them. So a customer's name or a secret typed as an opening message can be seen there. I haven't checked what your plan shows admins. It can be avoided by giving new channels a neutral name, such as the session's id, until you rename the session. As built, the design's naming is kept; say if you want neutral names.

##### Limitations

With only this PR, three features are part-way:

- Archiving a session from the dashboard takes it off the dashboard but leaves its Slack channel open in your sidebar. #428 archives the channel with the session, and the session when you archive the channel.
- Renaming a session from the dashboard renames the session but not its channel, which keeps its old name. #429 renames the channel too.
- Every session channel that exists is kept up to date: each new reply posts there, each reconnect catches it up, and once a minute the command center reads its recent history for missed messages, one Slack call per channel. As channels pile up over weeks, channels of sessions you no longer look at keep getting posts, and the minute check grows with them. #426 keeps up to date only the sessions on a dashboard and the ones you open with Chat or write in.

The stack merges as a whole, so these gaps reach a running install only if the stack is split. That is why they are limitations of this PR, not of the release.

##### Effects of upgrading

- First start makes a channel per dashboard session (10 for pixie-swe), each with a join notice and a catch-up.
- Old threads stop reaching sessions.

