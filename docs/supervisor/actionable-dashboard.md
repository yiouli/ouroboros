# The status dashboard shows each build's status message

The owner asked on 2026-12-14 for a dashboard they can act from: "the combination of the status message content
for all the active sessions", with a dialog a button opens rendered on top, so they "can resolve everything and be
back to the dashboard".

## What the owner sees

`/ob-status` and "Open status dashboard" open the "Work overview" modal as before. Under the time and the counts,
each project's name is followed by its builds in progress, in the same order as today (Waiting on You and Error
first, then In Progress, each newest first). Each build shows its status message's content: state and name, what
waits on the owner with an Open button each, the progress bar and stage, pull requests, the latest milestone, and a
row of Dive in, Details and Open thread. A divider separates builds. A build whose status message isn't posted yet
keeps today's one-line row. Builds that don't fit Slack's 100 blocks are counted in "and N more".

"Active sessions" is read as builds in progress: only builds have a status message. Sessions no build lists stay
off the dashboard, as today.

## Clicks from the dashboard

Slack keeps a stack of up to three modals. A dialog pushed on the dashboard (`views.push`) closes back to it.

| Button | Opens | Close returns to |
| --- | --- | --- |
| Open, on a blocker | Action needed, pushed | the dashboard |
| Details | the build's Details, pushed | the dashboard |
| Dive in | the live conversation, pushed (already so for any click from a modal) | the dashboard |

Open needs the status message it belongs to, since its dialog is read from that message's card
(`Reports.actionView`). On a status message Slack says which message was clicked; in a modal it doesn't. So each
build's blocks on the dashboard carry its status message in their `block_id` (`<channel>/<ts>~<n>`), and the
messenger reads it back from the clicked block when the click comes from the dashboard (callback id
`cc_overview`).

## Keeping the dashboard current

An answer given in a pushed dialog changes the build's status message: `Reports.refreshCards` edits it through
`messenger.update`. The Slack messenger remembers each open dashboard (its view id and what it shows). When
`update` edits a status message an open dashboard shows, it swaps that build's card and redraws the dashboard with
`views.update`, which works on a view under a pushed one. The dashboard is forgotten when Slack sends
`view_closed` (it sets `notify_on_close`) or says the view is gone.

## Data

`Overview.groups[].rows` becomes `Overview.groups[].builds`: `{ row: OverviewRow; card: WorkCard | null }`.
`Reports.overview()` reads each card from the status message's stored card, the same JSON `actionView` reads, so
the dashboard shows exactly what the status message shows and stays a synchronous read (Slack opens a modal only
within 3 seconds). The web app's project overview keeps `OverviewRow` and doesn't change.
