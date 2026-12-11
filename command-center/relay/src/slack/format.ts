/**
 * Turns Slack mrkdwn into plain text for Claude: the bot's mention is stripped, other mentions keep
 * their label (or the user id), links are unwrapped and HTML entities decoded.
 */
export function slackToPlain(text: string, botUserId: string): string {
  let out = text.replace(new RegExp(`<@${botUserId}(?:\\|[^>]*)?>`, "g"), "");
  out = out.replace(/<@([UW][A-Z0-9]+)(?:\|([^>]*))?>/g, (_m, id: string, label?: string) => `@${label || id}`);

  out = out
    .replace(/<#[CG][A-Z0-9]+\|([^>]*)>/g, "#$1")
    .replace(/<#([CG][A-Z0-9]+)>/g, "#$1")
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, "@$1")
    .replace(/<!subteam\^[A-Z0-9]+\|([^>]*)>/g, "$1")
    .replace(/<!date\^[0-9]+\^[^|>]*\|([^>]*)>/g, "$1")
    .replace(/<mailto:([^|>]+)(?:\|[^>]*)?>/g, "$1")
    .replace(/<((?:https?|ftp):[^|>]+)\|([^>]+)>/g, (_m, url: string, label: string) => (label === url ? url : `${label} (${url})`))
    .replace(/<((?:https?|ftp):[^>]+)>/g, "$1");

  out = out.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  return out.replace(/^[ \t]+/, "").trim();
}

/** Slack mrkdwn escaping for text we post. */
export function escapeMrkdwn(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Converts the Markdown Claude writes into Slack mrkdwn: bold, headings, links, and strike.
 * Code blocks and inline code pass through unchanged (Slack uses the same backticks).
 */
export function markdownToMrkdwn(md: string): string {
  // Bold or italic wrapped around inline code (**`x`**) would otherwise be split from its closing marker.
  md = md.replace(/\*\*(`[^`\n]+`)\*\*/g, "*$1*").replace(/__(`[^`\n]+`)__/g, "*$1*");
  const parts = md.split(/(```[\s\S]*?```|`[^`\n]*`)/g);
  return parts
    .map((part, i) => {
      if (i % 2 === 1) return part; // code
      return escapeMrkdwn(part)
        .replace(/^#{1,6}\s+(.+)$/gm, "*$1*")
        .replace(/\*\*(.+?)\*\*/g, "*$1*")
        .replace(/__(.+?)__/g, "*$1*")
        .replace(/~~(.+?)~~/g, "~$1~")
        .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, "<$2|$1>")
        .replace(/^(\s*)[-*]\s+/gm, "$1• ");
    })
    .join("");
}
