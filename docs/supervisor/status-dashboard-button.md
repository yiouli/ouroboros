# Open status dashboard on the morning summary (GH-36)

The morning summary's work overview is posted once and never edited, so it goes stale. It now ends with an
"Open status dashboard" button. A click opens the live dashboard that `/ob-status` opens. Requirements: SV-R69 and SV-R70.

## How it works

- The overview chat message (`ChatMessage` kind `overview` in `relay/src/messenger.ts`) takes an optional
  `dashboard: true`. Only `Reports.sendSummaries` sets it, so the overview the supervisor posts on request gets no button.
- The Slack messenger draws the button as an `actions` block at the bottom of the overview, with action id
  `cc_dashboard`. It saves one block for the button, so the message stays within Slack's 50 blocks. When the
  overview has too many rows to fit, one more row moves into the "and N more" line.
- A click calls the existing `onStatusAsked` handler, so the owner check and the "isn't ready yet" note stay in
  one place, in `ChatBridge`. With an overview, the messenger opens the same modal `/ob-status` opens, through
  one shared function, `openOverview`. With a note, it sends the note to the clicker alone, as an ephemeral
  message in the conversation they clicked in.
- The button carries no value. The modal is always built from the latest snapshot, never from the message
  the button sits on.

## Failure

When Slack refuses to open the modal (for example, after its 3-second limit), the messenger logs it. The
click then does nothing, and the owner can click again.
