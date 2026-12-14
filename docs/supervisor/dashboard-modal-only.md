# The work overview only in a modal

The supervisor no longer posts the work overview inline in the owner's direct messages. Where it used to, it
posts an "Open status dashboard" button, and a click opens the live overview in a modal, the one `/ob-status`
opens. An inline overview went stale, so the supervisor had to keep editing it; the modal is built at each click
from the latest snapshot, so nothing posted ever needs an edit. This replaces GH-36-D2, which gave the button only
to the morning summary.

## How it works

- The relay's `ChatMessage` kind `overview` (an overview plus an optional button) becomes kind `dashboard`, with
  no payload. The Slack messenger draws it as one `actions` block holding the button (action id `cc_dashboard`),
  with "Open status dashboard" as the notification text.
- The morning summary (`Reports.sendSummaries`) posts the summary, then the `dashboard` message below it.
- The supervisor agent's `show_overview` tool keeps its name. It posts the `dashboard` message in the thread it
  answers, and its description says so. `OwnerThreads.postOverview` becomes `postDashboard`: it needs no snapshot
  to post, so it no longer refuses before the first snapshot; a click then gets the "isn't ready yet" note
  `/ob-status` gives.
- The click path is unchanged: `onStatusAsked` checks the owner and returns the overview or the note, and
  `openOverview` opens the modal.
- Removed, since no posted overview is left to edit: `Reports.refreshOverview` (the edit after each snapshot),
  `shownOverview`, the `overview` sent kind and its delete-the-previous-overview step. An open `overview` row an
  earlier release stored is closed at start with the other retired kinds. The overview message that release
  posted stays in Slack, no longer edited.
- `overviewMessage` in the Slack messenger stays, without its button option, as the modal's body.

## Verification hooks

The run-command-center Slack driver and the relay's e2e verifier prompt waited for a "Work overview" header in
the direct messages. Both now wait for the "Open status dashboard" button, and the driver clicks it and waits
for the modal.
