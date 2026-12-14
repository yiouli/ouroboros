/**
 * The words for Claude Code being signed out on a machine (SV-R78 to SV-R80): the direct message, a
 * session's or the supervisor's failure reply, and the web app all say the same thing, so the owner
 * reads one problem and one action wherever it shows. The words are Markdown: Slack's side converts
 * them with `markdownToMrkdwn`.
 */

/** What is wrong and what the owner does, for the machine as Slack names it. */
export const signedOutHeadline = (machine: string): string =>
  `**Claude Code is signed out on ${machine}**, so the command center can't run Claude there. ` +
  `Run \`claude auth login\` on ${machine} to sign it in again.`;

/** What happens once it works again. */
export const SIGNED_OUT_NEXT =
  "Until then sessions can't answer and the morning summary waits. " +
  "Once it works again, what waited goes out and the sessions get the messages they missed.";

/** The words, as the web app shows them above a failed turn. */
export const signedOutMessage = (machine: string): string =>
  `${signedOutHeadline(machine)}\n${SIGNED_OUT_NEXT}`;

/** The direct message the owner gets on the first failure of a lapse, as Slack shows it. */
export const signedOutDm = (machine: string): string => `:warning: ${signedOutMessage(machine)}`;

/** A failure reply in Slack: the direct message's words, with Claude Code's own quoted under them. */
export const signedOutReply = (machine: string, claudeText: string): string => {
  const quoted = claudeText
    .trim()
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  return `${signedOutDm(machine)}\n\n${quoted}`;
};

/** The direct message once it works again, naming only what applies. */
export const worksAgainMessage = (
  machine: string,
  late: { summary: boolean; sessions: number },
): string => {
  const parts = [
    ...(late.summary ? ["The morning summary that waited goes out now"] : []),
    ...(late.sessions > 0
      ? [
          `${late.sessions === 1 ? "1 session gets" : `${late.sessions} sessions get`} the messages they missed`,
        ]
      : []),
  ];
  const rest = parts.length === 0 ? "" : ` ${parts.join(", and ")}.`;
  return `:white_check_mark: **Claude Code works again on ${machine}.**${rest}`;
};

/** A session's assistant message (stream-json, or a transcript entry) that failed on the sign-in. */
export const isSignedOutMessage = (message: Record<string, unknown>): boolean =>
  message["error"] === "authentication_failed";

/**
 * What a one-shot `claude -p --output-format json` call printed, when it failed on the sign-in: a
 * refused token answers 401, while a sign-in that expired and couldn't be refreshed fails before
 * any API call, with no status and only Claude Code's text to tell.
 */
export const isSignedOutResult = (printed: Record<string, unknown>): boolean =>
  printed["is_error"] === true &&
  (printed["api_error_status"] === 401 ||
    String(printed["result"]).startsWith("Failed to authenticate"));
